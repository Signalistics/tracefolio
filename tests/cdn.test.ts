import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { NotUtf8Error, createArtifact, getArtifact, getVersion, publishVersion } from "../src/domain/artifacts";
import { CdnError, localize, localizeCss } from "../src/domain/cdn";
import { hasBlob } from "../src/store/blobs";
import { openDb } from "../src/store/db";

let dir: string;
let db: Database;
let cfg: Config;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-cdn-"));
  cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const enc = (s: string) => new TextEncoder().encode(s);
const sha256 = (s: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const fixture = (name: string) => Bun.file(join(import.meta.dir, "fixtures/cdn", name)).text();

type Reply = string | (() => Response);
// A fake network: url -> reply. Unknown URLs are 404. `calls` records every request.
function fakeFetcher(replies: Record<string, Reply>) {
  const calls: string[] = [];
  const fetcher = async (url: string): Promise<Response> => {
    calls.push(url);
    const reply = replies[url];
    if (reply === undefined) return new Response("not found", { status: 404 });
    if (typeof reply === "function") return reply();
    return new Response(reply);
  };
  return { fetcher, calls };
}
const typed = (body: string, type: string): Reply => () => new Response(body, { headers: { "content-type": type } });

const D3 = "https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.0/d3.min.js";
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => e as CdnError);

describe("localize: rewriting", () => {
  test("rewrites script and link", async () => {
    const CSS = "https://cdn.jsdelivr.net/npm/water.css@2.1.1/out/water.css";
    const { fetcher, calls } = fakeFetcher({ [D3]: "d3 code", [CSS]: typed("body{}", "text/css; charset=utf-8") });
    const html = `<head><link rel="stylesheet" href="${CSS}"></head><body><script src="${D3}"></script></body>`;
    const out = await localize(db, cfg, html, fetcher);
    expect(out.html).toBe(
      `<head><link rel="stylesheet" href="/_cdn/${sha256("body{}")}"></head><body><script src="/_cdn/${sha256("d3 code")}"></script></body>`,
    );
    expect(out.fetched.sort()).toEqual([CSS, D3].sort());
    expect(calls.length).toBe(2);
    expect(hasBlob(dir, sha256("d3 code"))).toBe(true);
    expect(db.query("SELECT sha, content_type FROM cdn_cache WHERE url = ?").get(CSS)).toEqual({
      sha: sha256("body{}"), content_type: "text/css; charset=utf-8",
    });
  });

  test("cache hit no refetch", async () => {
    const { fetcher, calls } = fakeFetcher({ [D3]: "d3 code" });
    const html = `<script src="${D3}"></script>`;
    const first = await localize(db, cfg, html, fetcher);
    expect(first.fetched).toEqual([D3]);
    const second = await localize(db, cfg, html, fetcher);
    expect(second.html).toBe(first.html);
    expect(second.fetched).toEqual([]);
    expect(calls).toEqual([D3]);
  });

  test("the same URL twice in one page is fetched once", async () => {
    const { fetcher, calls } = fakeFetcher({ [D3]: "d3 code" });
    await localize(db, cfg, `<script src="${D3}"></script><script src="${D3}"></script>`, fetcher);
    expect(calls).toEqual([D3]);
  });

  test("a cached entry whose blob is gone is fetched again", async () => {
    const { fetcher, calls } = fakeFetcher({ [D3]: "d3 code" });
    await localize(db, cfg, `<script src="${D3}"></script>`, fetcher);
    await rm(join(dir, "blobs"), { recursive: true });
    await localize(db, cfg, `<script src="${D3}"></script>`, fetcher);
    expect(calls).toEqual([D3, D3]);
    expect(hasBlob(dir, sha256("d3 code"))).toBe(true);
  });

  test("relative and inline untouched", async () => {
    const html = [
      '<link rel="stylesheet" href="css/site.css">', '<script src="./app.js"></script>', '<script src="/abs.js"></script>',
      '<a href="https://example.org/x">out</a>', '<a href="#top">top</a>',
      '<link rel="icon" href="data:image/png;base64,AAAA">', '<script src="blob:https://x/1"></script>',
      '<link rel="canonical" href="https://example.org/page">', '<link rel="preconnect" href="https://elsewhere.example">',
      '<img src="https://example.org/pic.png">',
      '<script>const u = "https://evil.example/x.js"; import("https://evil.example/y.js");</script>',
      "<style>.a { background: url(img/a.png); } .b { background: url(data:image/gif;base64,R0lGOD) }</style>",
    ].join("\n");
    const { fetcher, calls } = fakeFetcher({});
    const out = await localize(db, cfg, html, fetcher);
    expect(out).toEqual({ html, fetched: [] });
    expect(calls).toEqual([]);
  });

  test("tab, CR and LF inside a URL are ignored the way browsers ignore them", async () => {
    const { fetcher, calls } = fakeFetcher({});
    for (const html of [
      '<script src="ht&#10;tps://evil.example/x.js"></script>',
      '<link rel="stylesheet" href="/&#9;/evil.example/a.css">',
      '<script src="\thttps:/\r\n/evil.example/x.js"></script>',
    ]) {
      expect(await refusal(localize(db, cfg, html, fetcher)), html).toMatchObject({ code: "not_allowed" });
    }
    expect(calls).toEqual([]);
    // and a disguised allowed URL is fetched as the plain one
    const ok = fakeFetcher({ [D3]: "d3 code" });
    await localize(db, cfg, `<script src="&#32;https://cdnjs.cloudflare.com/ajax/libs/d3/&#9;7.9.0/d3.min.js"></script>`, ok.fetcher);
    expect(ok.calls).toEqual([D3]);
  });

  test("http to an allowed host is fetched as https; protocol-relative is https", async () => {
    const A = "https://unpkg.com/vue@3.4.0/dist/vue.global.js";
    const { fetcher, calls } = fakeFetcher({ [A]: "vue", [D3]: "d3 code" });
    const out = await localize(db, cfg, `<script src="http://unpkg.com/vue@3.4.0/dist/vue.global.js"></script><script src="${D3.replace("https:", "")}"></script>`, fetcher);
    expect(calls).toEqual([A, D3]);
    expect(out.html).toBe(`<script src="/_cdn/${sha256("vue")}"></script><script src="/_cdn/${sha256("d3 code")}"></script>`);
  });

  test("every localized link rel, and its integrity attribute is dropped", async () => {
    const rels = ["stylesheet", "preload", "modulepreload", "icon", "shortcut icon"];
    const urls = rels.map((_, i) => `https://cdnjs.cloudflare.com/ajax/libs/x${i}/1.0.0/f${i}.js`);
    const { fetcher } = fakeFetcher(Object.fromEntries(urls.map((u, i) => [u, `body${i}`])));
    const html = rels.map((r, i) => `<link rel="${r}" href="${urls[i]}" integrity="sha384-abc" crossorigin>`).join("");
    const out = await localize(db, cfg, html, fetcher);
    expect(out.fetched.length).toBe(5);
    for (const [i] of rels.entries()) expect(out.html).toContain(`href="/_cdn/${sha256(`body${i}`)}"`);
    expect(out.html).not.toContain("integrity");
    expect(out.html).not.toContain("https://");
  });

  test("a URL with &amp; in the attribute is fetched with a plain &", async () => {
    const URL1 = "https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap";
    const { fetcher, calls } = fakeFetcher({ [URL1]: typed("/* none */", "text/css") });
    await localize(db, cfg, `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400&amp;display=swap">`, fetcher);
    expect(calls).toEqual([URL1]);
  });
});

describe("localize: policy", () => {
  test("unversioned url refused", async () => {
    const { fetcher, calls } = fakeFetcher({});
    for (const url of [
      "https://unpkg.com/react", "https://unpkg.com/react@18/umd/react.js", "https://unpkg.com/react@latest/umd/react.js",
      "https://cdn.tailwindcss.com", "https://cdn.tailwindcss.com/?plugins=forms",
      "https://cdn.jsdelivr.net/npm/d3/dist/d3.min.js", "https://cdnjs.cloudflare.com/ajax/libs/d3/d3.min.js",
    ]) {
      const err = await refusal(localize(db, cfg, `<script src="${url}"></script>`, fetcher));
      expect(err).toBeInstanceOf(CdnError);
      expect(err).toMatchObject({ code: "unversioned", url: new URL(url).href });
    }
    expect(calls).toEqual([]);
  });

  test("versioned urls: @semver, /semver/, tailwind /semver, jquery file name, prerelease", async () => {
    const urls = [
      "https://unpkg.com/react@18.2.0/umd/react.production.min.js",
      "https://cdn.jsdelivr.net/npm/@scope/pkg@1.2.3-beta.1/dist/a.js",
      D3, "https://cdn.tailwindcss.com/3.4.17", "https://code.jquery.com/jquery-3.7.1.min.js",
    ];
    const { fetcher, calls } = fakeFetcher(Object.fromEntries(urls.map((u) => [u, u])));
    await localize(db, cfg, urls.map((u) => `<script src="${u}"></script>`).join(""), fetcher);
    expect(calls).toEqual(urls);
  });

  test("not allowed host", async () => {
    const { fetcher, calls } = fakeFetcher({});
    for (const url of [
      "https://evil.example/x.js", "https://unpkg.com.evil.example/a@1.0.0/x.js", "https://unpkg.com@evil.example/a@1.0.0/x.js",
      "https://user:pw@unpkg.com/a@1.0.0/x.js", "https://unpkg.com:8443/a@1.0.0/x.js",
      "https://cdn.jsdelivr.net/gh/user/repo@1.0.0/x.js", // only /npm/ is allowed on jsdelivr
      "https://cdn.jsdelivr.net/npm/../gh/user/repo@1.0.0/x.js", // dot segments are resolved before matching
      "https://cdn.jsdelivr.net/npm/%2e%2e/gh/user/repo@1.0.0/x.js",
    ]) {
      const err = await refusal(localize(db, cfg, `<script src="${url}"></script>`, fetcher));
      expect(err, url).toBeInstanceOf(CdnError);
      expect(err!.code, url).toBe("not_allowed");
    }
    const err = await refusal(localize(db, cfg, '<link rel="stylesheet" href="https://evil.example/s.css">', fetcher));
    expect(err).toMatchObject({ code: "not_allowed", url: "https://evil.example/s.css" });
    expect(calls).toEqual([]);
  });

  test("fetch failure: 503, a thrown error, and a missing page are fetch_failed", async () => {
    const { fetcher } = fakeFetcher({ [D3]: () => new Response("down", { status: 503 }) });
    expect(await refusal(localize(db, cfg, `<script src="${D3}"></script>`, fetcher))).toMatchObject({ code: "fetch_failed", url: D3 });
    const boom = async () => { throw new Error("socket hang up"); };
    const err = await refusal(localize(db, cfg, `<script src="${D3}"></script>`, boom));
    expect(err).toMatchObject({ code: "fetch_failed", url: D3 });
    expect(err!.message).toContain("socket hang up");
    expect(db.query("SELECT count(*) AS n FROM cdn_cache").get()).toEqual({ n: 0 });
  });

  test("redirects stay on the allowlist", async () => {
    const A = "https://unpkg.com/vue@3.4.0";
    const B = "https://unpkg.com/vue@3.4.0/dist/vue.global.js";
    const redirect = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });
    const ok = fakeFetcher({ [A]: redirect("/vue@3.4.0/dist/vue.global.js"), [B]: "vue" });
    const out = await localize(db, cfg, `<script src="${A}"></script>`, ok.fetcher);
    expect(out.html).toBe(`<script src="/_cdn/${sha256("vue")}"></script>`);
    expect(ok.calls).toEqual([A, B]);
    expect(db.query("SELECT url FROM cdn_cache").all()).toEqual([{ url: A }]); // keyed by the URL the page named

    const away = fakeFetcher({ "https://unpkg.com/vue@3.4.1": redirect("https://evil.example/x.js") });
    expect(await refusal(localize(db, cfg, `<script src="https://unpkg.com/vue@3.4.1"></script>`, away.fetcher)))
      .toMatchObject({ code: "not_allowed", url: "https://evil.example/x.js" });
    expect(away.calls).toEqual(["https://unpkg.com/vue@3.4.1"]); // the evil URL is never requested

    const loop = fakeFetcher({ "https://unpkg.com/vue@3.4.2": redirect("https://unpkg.com/vue@3.4.2") });
    expect(await refusal(localize(db, cfg, `<script src="https://unpkg.com/vue@3.4.2"></script>`, loop.fetcher))).toMatchObject({ code: "fetch_failed" });
  });

  test("the response cap: a declared length and a streamed body both stop at 50 MiB", async () => {
    const MiB = 2 ** 20;
    const declared = fakeFetcher({ [D3]: () => new Response("x", { headers: { "content-length": String(51 * MiB) } }) });
    expect(await refusal(localize(db, cfg, `<script src="${D3}"></script>`, declared.fetcher))).toMatchObject({ code: "fetch_failed" });

    const chunk = new Uint8Array(MiB);
    const streamed = fakeFetcher({
      [D3]: () => {
        let sent = 0;
        return new Response(new ReadableStream<Uint8Array>({ pull(c) { if (sent++ < 51) c.enqueue(chunk); else c.close(); } }));
      },
    });
    const err = await refusal(localize(db, cfg, `<script src="${D3}"></script>`, streamed.fetcher));
    expect(err).toMatchObject({ code: "fetch_failed" });
    expect(err!.message).toContain("50 MiB");
  });

  test("content type: the response header, else the extension", async () => {
    const F = "https://cdnjs.cloudflare.com/ajax/libs/x/1.0.0/font.woff2";
    const { fetcher } = fakeFetcher({ [D3]: typed("a", "text/javascript"), [F]: () => new Response(enc("b")) }); // no content-type header
    await localize(db, cfg, `<script src="${D3}"></script><link rel="preload" href="${F}" as="font">`, fetcher);
    expect(db.query("SELECT content_type FROM cdn_cache WHERE url = ?").get(D3)).toEqual({ content_type: "text/javascript" });
    expect(db.query("SELECT content_type FROM cdn_cache WHERE url = ?").get(F)).toEqual({ content_type: "font/woff2" });
  });
});

describe("localize: css", () => {
  const FONTS = "https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap";
  const GSTATIC = [
    "https://fonts.gstatic.com/s/inter/v13/UcC73FwrK3iLTeHuS_fvQtMwCp50KnMa1ZL7.woff2",
    "https://fonts.gstatic.com/s/inter/v13/UcC73FwrK3iLTeHuS_fvQtMwCp50KnMa25L7SUc.woff2",
  ];

  test("google fonts css: the css url is allowed unversioned and both font files are rewritten", async () => {
    const css = await fixture("google-fonts.css");
    const { fetcher, calls } = fakeFetcher({
      [FONTS]: typed(css, "text/css; charset=utf-8"),
      [GSTATIC[0]!]: typed("font-400", "font/woff2"), [GSTATIC[1]!]: typed("font-700", "font/woff2"),
    });
    const out = await localize(db, cfg, `<link href="${FONTS.replaceAll("&", "&amp;")}" rel="stylesheet">`, fetcher);
    expect(calls).toEqual([FONTS, ...GSTATIC]);
    // The stored css is the localized text, under its own sha; cdn_cache maps the original URL to it.
    const row = db.query("SELECT sha FROM cdn_cache WHERE url = ?").get(FONTS) as { sha: string };
    expect(out.html).toContain(`href="/_cdn/${row.sha}"`);
    const stored = await Bun.file(join(dir, "blobs", row.sha.slice(0, 2), row.sha)).text();
    expect(sha256(stored)).toBe(row.sha);
    expect(stored).toContain(`/_cdn/${sha256("font-400")}`);
    expect(stored).toContain(`/_cdn/${sha256("font-700")}`);
    expect(stored).not.toContain("gstatic");
    expect(stored).toContain("font-family: 'Inter'"); // the rest of the css is untouched
    expect(out.fetched).toEqual([GSTATIC[0]!, GSTATIC[1]!, FONTS]);
  });

  test("css from a cdn resolves relative urls and imports against its own URL; data: and #fragment stay", async () => {
    const BASE = "https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css";
    const root = "https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0";
    const { fetcher, calls } = fakeFetcher({
      [BASE]: typed(await fixture("fontawesome.css"), "text/css"),
      [`${root}/css/brands.css`]: typed(`.fab{background:url(../webfonts/fa-brands-400.woff2)}`, "text/css"),
      [`${root}/webfonts/fa-solid-900.woff2`]: "solid-woff2",
      [`${root}/webfonts/fa-solid-900.ttf?v=6.5.0`]: "solid-ttf", // the #iefix fragment is not sent
      [`${root}/webfonts/fa-brands-400.woff2`]: "brands-woff2",
    });
    await localize(db, cfg, `<link rel="stylesheet" href="${BASE}">`, fetcher);
    expect(calls.sort()).toEqual([
      BASE, `${root}/css/brands.css`, `${root}/webfonts/fa-brands-400.woff2`,
      `${root}/webfonts/fa-solid-900.ttf?v=6.5.0`, `${root}/webfonts/fa-solid-900.woff2`,
    ].sort());
    const row = db.query("SELECT sha FROM cdn_cache WHERE url = ?").get(BASE) as { sha: string };
    const stored = await Bun.file(join(dir, "blobs", row.sha.slice(0, 2), row.sha)).text();
    expect(stored).toContain(`@import url("/_cdn/`);
    expect(stored).toContain(`url("/_cdn/${sha256("solid-woff2")}") format("woff2")`);
    expect(stored).toContain(`url("/_cdn/${sha256("solid-ttf")}") format("truetype")`);
    expect(stored).toContain("url(data:image/png;base64,iVBORw0KGgo=)");
    expect(stored).toContain("url(#gradient)");
    expect(stored).not.toContain("webfonts/");
  });

  test("inline <style> blocks are localized, including @import in both forms", async () => {
    const A = "https://fonts.googleapis.com/css?family=Roboto";
    const { fetcher } = fakeFetcher({
      [A]: typed("/* roboto */", "text/css"),
      [D3.replace("d3.min.js", "x.woff2")]: "w",
    });
    const html = `<style>@import url('${A}');\n@import "${A}";\n/* url(https://evil.example/c) */\nb{background:url( "${D3.replace("d3.min.js", "x.woff2")}" )}</style>`;
    const out = await localize(db, cfg, html, fetcher);
    const a = sha256("/* roboto */");
    expect(out.html).toBe(
      `<style>@import url("/_cdn/${a}");\n@import "/_cdn/${a}";\n/* url(https://evil.example/c) */\nb{background:url("/_cdn/${sha256("w")}")}</style>`,
    );
  });

  test("inline <style> with > and & characters comes back unescaped", async () => {
    const html = "<style>a > b { content: '&'; background: url(x.png) }</style>";
    expect((await localize(db, cfg, html, fakeFetcher({}).fetcher)).html).toBe(html);
  });

  test("a non-allowlisted url inside css is refused", async () => {
    const { fetcher } = fakeFetcher({});
    const err = await refusal(localize(db, cfg, "<style>@font-face{src:url(https://evil.example/f.woff2)}</style>", fetcher));
    expect(err).toMatchObject({ code: "not_allowed", url: "https://evil.example/f.woff2" });
  });

  test("an import chain is followed to depth 4, and no further", async () => {
    const chain = (n: number) => `https://unpkg.com/lib@1.0.0/c${n}.css`;
    const replies: Record<string, Reply> = {};
    for (let n = 1; n <= 6; n++) replies[chain(n)] = typed(`@import "${chain(n + 1)}";`, "text/css");
    replies[chain(4)] = typed("/* leaf */", "text/css"); // c1..c4 nest four deep, ending at a leaf c4
    const { fetcher } = fakeFetcher(replies);
    const out = await localize(db, cfg, `<link rel="stylesheet" href="${chain(1)}">`, fetcher);
    expect(out.fetched.length).toBe(4);

    const tooDeep = fakeFetcher({ ...replies, [chain(4)]: typed(`@import "${chain(5)}";`, "text/css"), [chain(5)]: typed("/* leaf */", "text/css") });
    db.run("DELETE FROM cdn_cache");
    const err = await refusal(localize(db, cfg, `<link rel="stylesheet" href="${chain(1)}">`, tooDeep.fetcher));
    expect(err).toMatchObject({ code: "fetch_failed" });
    expect(err!.message).toContain("deeper than 4");
  });

  test("an import cycle is refused, not followed forever", async () => {
    const A = "https://unpkg.com/lib@1.0.0/a.css";
    const B = "https://unpkg.com/lib@1.0.0/b.css";
    const { fetcher, calls } = fakeFetcher({ [A]: typed(`@import "${B}";`, "text/css"), [B]: typed(`@import "${A}";`, "text/css") });
    const err = await refusal(localize(db, cfg, `<link rel="stylesheet" href="${A}">`, fetcher));
    expect(err).toMatchObject({ code: "fetch_failed", url: A });
    expect(err!.message).toContain("circular");
    expect(calls).toEqual([A, B]);
  });

  test("a diamond (two sheets importing the same third) is not a cycle", async () => {
    const [A, B, C] = ["a", "b", "c"].map((n) => `https://unpkg.com/lib@1.0.0/${n}.css`) as [string, string, string];
    const D = "https://unpkg.com/lib@1.0.0/d.css";
    const { fetcher, calls } = fakeFetcher({
      [A]: typed(`@import "${B}"; @import "${C}";`, "text/css"),
      [B]: typed(`@import "${D}";`, "text/css"), [C]: typed(`@import "${D}";`, "text/css"), [D]: typed("/* d */", "text/css"),
    });
    await localize(db, cfg, `<link rel="stylesheet" href="${A}">`, fetcher);
    expect(calls.filter((u) => u === D).length).toBe(1);
  });

  test("localizeCss on its own: a file's css with no base leaves relative urls alone", async () => {
    const { fetcher } = fakeFetcher({ [D3.replace("d3.min.js", "x.woff2")]: "w" });
    const css = `@font-face{src:url(local.woff2)} b{background:url(${D3.replace("d3.min.js", "x.woff2")})}`;
    const out = await localizeCss(db, cfg, css, null, fetcher);
    expect(out.css).toBe(`@font-face{src:url(local.woff2)} b{background:url("/_cdn/${sha256("w")}")}`);
    expect(out.fetched).toEqual([D3.replace("d3.min.js", "x.woff2")]);
  });
});

describe("publishing localizes pages and stylesheets", () => {
  const sheet = (n: string) => `https://cdnjs.cloudflare.com/ajax/libs/${n}/1.0.0/${n}.woff2`;

  test("createArtifact localizes index.html, .css and .html files, and leaves other files alone", async () => {
    const { fetcher } = fakeFetcher({ [D3]: "d3 code", [sheet("a")]: "A", [sheet("b")]: "B" });
    const { id } = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", fetcher,
      page: enc(`<title>t</title><script src="${D3}"></script>`),
      files: [
        { path: "css/site.css", data: enc(`@font-face{src:url(${sheet("a")})}`) },
        { path: "other.HTML", data: enc(`<link rel="preload" href="${sheet("b")}">`) },
        { path: "app.js", data: enc(`const u = "${D3}";`) }, // scripts are not rewritten
        { path: "big.css", data: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc(`@font-face{src:url(${sheet("a")})}`)); c.close(); } }) },
      ],
    });
    const manifest = getVersion(db, id)!.manifest;
    const read = (path: string) => Bun.file(join(dir, "blobs", manifest[path]!.sha.slice(0, 2), manifest[path]!.sha)).text();
    expect(await read("index.html")).toContain(`<script src="/_cdn/${sha256("d3 code")}"></script>`);
    expect(await read("css/site.css")).toBe(`@font-face{src:url("/_cdn/${sha256("A")}")}`);
    expect(await read("big.css")).toBe(`@font-face{src:url("/_cdn/${sha256("A")}")}`);
    expect(await read("other.HTML")).toBe(`<link rel="preload" href="/_cdn/${sha256("B")}">`);
    expect(await read("app.js")).toBe(`const u = "${D3}";`);
    expect(manifest["css/site.css"]).toMatchObject({ size: (await read("css/site.css")).length, type: "text/css" });
  });

  test("fetch failure aborts publish: no artifact, no blob written", async () => {
    const { fetcher } = fakeFetcher({ [D3]: () => new Response("down", { status: 503 }) });
    const err = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", fetcher, page: enc(`<script src="${D3}"></script>`), files: [{ path: "a.txt", data: enc("a") }],
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CdnError);
    expect(err.code).toBe("fetch_failed");
    expect(db.query("SELECT count(*) AS n FROM artifacts").get()).toEqual({ n: 0 });
    expect(existsSync(join(dir, "blobs"))).toBe(false);
  });

  test("publishVersion: a bad reference in a css file stores nothing and leaves the version as it was", async () => {
    const { id } = await createArtifact(db, cfg, { owner: "bob", author: "bob", page: enc("<p>x</p>"), files: [] });
    const blobsBefore = Bun.spawnSync(["find", join(dir, "blobs"), "-type", "f"]).stdout.toString();
    const err = await publishVersion(db, cfg, id, {
      author: "bob", baseVersion: 1, fetcher: fakeFetcher({}).fetcher,
      files: [{ path: "a.css", data: enc("b{background:url(https://evil.example/x.png)}") }, { path: "z.txt", data: enc("new blob") }],
    }).catch((e) => e);
    expect(err).toMatchObject({ code: "not_allowed" });
    expect(getArtifact(db, id)!.currentVersion).toBe(1);
    expect(Bun.spawnSync(["find", join(dir, "blobs"), "-type", "f"]).stdout.toString()).toBe(blobsBefore);
  });

  test("publishVersion localizes a replacement page", async () => {
    const { id } = await createArtifact(db, cfg, { owner: "bob", author: "bob", page: enc("<p>x</p>"), files: [] });
    const { fetcher } = fakeFetcher({ [D3]: "d3 code" });
    const { version } = await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, page: enc(`<script src="${D3}"></script>`), files: [], fetcher });
    const entry = getVersion(db, id, version)!.manifest["index.html"]!;
    expect(await Bun.file(join(dir, "blobs", entry.sha.slice(0, 2), entry.sha)).text()).toContain(`/_cdn/${sha256("d3 code")}`);
  });

  test("a streamed .css or .html is read under the text limit, whatever type the caller claims", async () => {
    cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, FOLIO_LIMIT_TEXT_BYTES: "10" });
    const stream = () => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(11)); c.close(); } });
    for (const path of ["a.css", "a.html"]) {
      const err = await createArtifact(db, cfg, {
        owner: "bob", author: "bob", page: enc("<p>x</p>"), files: [{ path, data: stream(), contentType: "video/mp4" }],
      }).catch((e) => e);
      expect(err.code, path).toBe("file_too_large");
    }
    const bytes = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", page: enc("<p>x</p>"), files: [{ path: "b.css", data: new Uint8Array(11), contentType: "video/mp4" }],
    }).catch((e) => e);
    expect(bytes.code).toBe("file_too_large");
    expect(existsSync(join(dir, "blobs"))).toBe(false);
  });

  test("a non-UTF-8 file that needs rewriting is refused; one that does not keeps its bytes; a BOM survives", async () => {
    const latin1 = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
    const { fetcher } = fakeFetcher({ [D3]: "d3 code" });
    const rewritten = `@font-face{src:url(${D3})} /* caf\u00e9 */`;
    const err = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", fetcher, page: enc("<p>x</p>"), files: [{ path: "a.css", data: latin1(rewritten) }],
    }).catch((e) => e);
    expect(err).toBeInstanceOf(NotUtf8Error);
    expect(err.code).toBe("not_utf8");
    expect(err.message).toContain("a.css");
    expect(db.query("SELECT count(*) AS n FROM artifacts").get()).toEqual({ n: 0 });

    const plain = latin1("b{content:'caf\u00e9'}");
    const { id } = await createArtifact(db, cfg, { owner: "bob", author: "bob", fetcher, page: enc("<p>x</p>"), files: [{ path: "b.css", data: plain }] });
    expect(getVersion(db, id)!.manifest["b.css"]!.sha).toBe(sha256(plain));

    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc(`@font-face{src:url(${D3})}`)]);
    const made = await createArtifact(db, cfg, { owner: "bob", author: "bob", fetcher, page: enc("<p>x</p>"), files: [{ path: "c.css", data: bom }] });
    const entry = getVersion(db, made.id)!.manifest["c.css"]!;
    const stored = new Uint8Array(await Bun.file(join(dir, "blobs", entry.sha.slice(0, 2), entry.sha)).arrayBuffer());
    expect([...stored.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(stored.slice(3))).toBe(`@font-face{src:url("/_cdn/${sha256("d3 code")}")}`);
  });

  test("a page's size limit is checked on the page as sent, not on the localized result", async () => {
    const page = enc(`<script src="${D3}"></script>`);
    // The stored page is the wrapped, rewritten one, longer than the limit; only the page as sent counts.
    cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, FOLIO_LIMIT_PAGE_BYTES: String(page.length) });
    const { fetcher } = fakeFetcher({ [D3]: "d3 code" });
    await createArtifact(db, cfg, { owner: "bob", author: "bob", page, files: [], fetcher });
  });
});

describe("exact three.js releases on cdnjs", () => {
  const THREE_R128 = "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js";

  test("a /r<digits>/ segment on cdnjs is a version", async () => {
    const { fetcher } = fakeFetcher({ [THREE_R128]: "three" });
    const out = await localize(db, cfg, `<script src="${THREE_R128}"></script>`, fetcher);
    expect(out.html).toContain(`/_cdn/${sha256("three")}`);
  });

  test("nothing looser: another CDN, or a segment that only looks like one", async () => {
    for (const url of [
      "https://cdn.jsdelivr.net/npm/three/r128/three.min.js",
      "https://unpkg.com/three/r128/three.min.js",
      "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128x/three.min.js",
      "https://cdnjs.cloudflare.com/ajax/libs/three.js/rc1/three.min.js",
      "https://cdnjs.cloudflare.com/ajax/libs/three.js/r/three.min.js",
      "https://cdnjs.cloudflare.com/ajax/libs/three.js/r128",
    ]) {
      const { fetcher, calls } = fakeFetcher({ [url]: "x" });
      expect((await refusal(localize(db, cfg, `<script src="${url}"></script>`, fetcher)))?.code).toBe("unversioned");
      expect(calls).toEqual([]);
    }
  });
});

describe("references to Folio's own content origin", () => {
  const ASSET = `/_blob/${"a".repeat(32)}`;
  const CDN = `/_cdn/${"b".repeat(64)}`;

  test("absolute /_blob/ and /_cdn/ URLs are local, in every place they are checked", async () => {
    const origin = cfg.publicContentOrigin;
    const { fetcher, calls } = fakeFetcher({});
    const html = `<link rel="stylesheet" href="${origin}${CDN}"><script src="${origin}${ASSET}"></script>` +
      `<style>@font-face{src:url(${origin}${ASSET})}body{background:url("${origin}${ASSET}/poster")}</style>`;
    const out = await localize(db, cfg, html, fetcher);
    expect(calls).toEqual([]);
    expect(out.html).toContain(`href="${CDN}"`);
    expect(out.html).toContain(`src="${ASSET}"`);
    expect(out.html).toContain(`url("${ASSET}")`);
    expect(out.html).toContain(`url("${ASSET}/poster")`);
    expect(out.html).not.toContain(origin);
  });

  test("a full URL keeps its #fragment when shortened", async () => {
    const origin = cfg.publicContentOrigin;
    const { fetcher } = fakeFetcher({});
    const css = `.i{background:url("${origin}${ASSET}#icon")}`;
    expect((await localizeCss(db, cfg, css, null, fetcher)).css).toBe(`.i{background:url("${ASSET}#icon")}`);
    const out = await localize(db, cfg, `<script src="${origin}${ASSET}?v=1#x"></script>`, fetcher);
    expect(out.html).toContain(`src="${ASSET}?v=1#x"`);
  });

  test("root-relative references stay as written", async () => {
    const { fetcher, calls } = fakeFetcher({});
    const html = `<script src="${ASSET}"></script><style>a{background:url(${CDN})}</style>`;
    expect((await localize(db, cfg, html, fetcher)).html).toBe(html);
    expect(calls).toEqual([]);
  });

  test("any other path on that origin, or a look-alike, is still refused", async () => {
    const origin = cfg.publicContentOrigin;
    for (const url of [
      `${origin}/v/token/index.html`, `${origin}/_blob/../api/artifacts`, `${origin}/_blobby/x`,
      `https://user@${new URL(origin).host}${ASSET}`, `https://other.example${ASSET}`,
    ]) {
      const { fetcher } = fakeFetcher({});
      expect((await refusal(localize(db, cfg, `<script src="${url}"></script>`, fetcher)))?.code).toBe("not_allowed");
    }
  });

  test("a CDN stylesheet cannot claim Folio's origin as local", async () => {
    const SHEET = "https://cdn.jsdelivr.net/npm/x@1.0.0/a.css";
    const { fetcher } = fakeFetcher({ [SHEET]: typed(`a{background:url(${cfg.publicContentOrigin}${ASSET})}`, "text/css") });
    expect((await refusal(localize(db, cfg, `<link rel="stylesheet" href="${SHEET}">`, fetcher)))?.code).toBe("not_allowed");
  });
});

describe("@namespace", () => {
  test("its url() is a name, not a fetch", async () => {
    const css = '@namespace svg url(http://www.w3.org/2000/svg);\n@NAMESPACE url("http://www.w3.org/1999/xhtml");\na{color:red}';
    const { fetcher, calls } = fakeFetcher({});
    expect((await localizeCss(db, cfg, css, null, fetcher)).css).toBe(css);
    expect(calls).toEqual([]);
  });
});

describe("import maps", () => {
  const JS = "text/javascript; charset=utf-8";
  const CORE = "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js";
  const ADDONS = "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/";
  const ORBIT = `${ADDONS}controls/OrbitControls.js`;
  const mapTag = (map: unknown) => `<script type="importmap">${JSON.stringify(map)}</script>`;
  const readMap = (html: string) =>
    JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)![1]!) as { imports: Record<string, string>; scopes?: Record<string, Record<string, string>> };
  const cdn = (body: string) => `/_cdn/${sha256(body)}`;

  test("an exact entry becomes a local copy", async () => {
    const { fetcher } = fakeFetcher({ [CORE]: typed("export const R = 1;", JS) });
    const out = await localize(db, cfg, `${mapTag({ imports: { three: CORE } })}<script type="module">import "three";</script>`, fetcher);
    expect(readMap(out.html).imports).toEqual({ three: cdn("export const R = 1;") });
  });

  test("a prefix entry becomes exact entries for what the page imports, and its modules' bare imports use the same map", async () => {
    const orbit = "import { R } from 'three'; export const O = R;";
    const { fetcher, calls } = fakeFetcher({ [CORE]: typed("export const R = 1;", JS), [ORBIT]: typed(orbit, JS) });
    const html = mapTag({ imports: { three: CORE, "three/addons/": ADDONS } }) +
      `<script type="module">import * as T from 'three'; import { O } from 'three/addons/controls/OrbitControls.js';</script>`;
    const { imports, scopes } = readMap((await localize(db, cfg, html, fetcher)).html);
    expect(imports).toEqual({ three: cdn("export const R = 1;"), "three/addons/controls/OrbitControls.js": cdn(orbit) });
    expect(scopes).toBeUndefined();
    expect(calls.filter((u) => u === CORE).length).toBe(1);
  });

  test("relative imports between CDN modules are followed and scoped to the importer", async () => {
    const a = "import './b.js'; import '../shared/c.js';";
    const b = "export const b = 1; import './a.js';";
    const c = "export const c = 1;";
    const A = `${ADDONS}loaders/a.js`;
    const { fetcher } = fakeFetcher({ [A]: typed(a, JS), [`${ADDONS}loaders/b.js`]: typed(b, JS), [`${ADDONS}shared/c.js`]: typed(c, JS) });
    const out = await localize(db, cfg, `${mapTag({ imports: { a: A } })}<script type="module">import "a";</script>`, fetcher);
    const map = readMap(out.html);
    expect(map.imports).toEqual({ a: cdn(a) });
    expect(map.scopes).toEqual({
      [cdn(a)]: { [`/_cdn/b.js`]: cdn(b), "/shared/c.js": cdn(c) },
      [cdn(b)]: { [`/_cdn/a.js`]: cdn(a) },
    });
  });

  test("a prefix that nothing visibly imports is refused with the fix", async () => {
    const { fetcher } = fakeFetcher({});
    const err = await refusal(localize(db, cfg, mapTag({ imports: { "lib/": ADDONS } }), fetcher));
    expect(err?.code).toBe("not_allowed");
    expect(err?.message).toContain("lib/");
    expect(err?.message).toContain("exact");
  });

  test("a prefix is refused when the page has module code Folio cannot see", async () => {
    for (const script of [
      '<script type="module" src="app.js"></script>',
      `<script type="module">import './app.js'; import 'lib/x.js';</script>`,
      `<script type="module">import 'lib/x.js'; const n = 'y.js'; import('lib/' + n);</script>`,
    ]) {
      const { fetcher } = fakeFetcher({ [`${ADDONS}x.js`]: typed("export {}", JS) });
      const err = await refusal(localize(db, cfg, mapTag({ imports: { "lib/": ADDONS } }) + script, fetcher));
      expect(err?.code).toBe("not_allowed");
      expect(err?.message).toContain("lib/");
    }
  });

  test("the same allowlist and version rules apply", async () => {
    const cases: [string, string][] = [
      ["https://evil.example/x@1.0.0/a.js", "not_allowed"],
      ["https://cdn.jsdelivr.net/npm/three/build/three.module.js", "unversioned"],
    ];
    for (const [url, code] of cases) {
      const { fetcher, calls } = fakeFetcher({});
      expect((await refusal(localize(db, cfg, mapTag({ imports: { x: url } }), fetcher)))?.code as string).toBe(code);
      expect(calls).toEqual([]);
    }
  });

  test("a module importing something off the allowlist is refused; a dynamic import of it is left to fail at run time", async () => {
    const bad = "https://evil.example/x.js";
    const strict = fakeFetcher({ [CORE]: typed(`import '${bad}';`, JS) });
    expect((await refusal(localize(db, cfg, mapTag({ imports: { three: CORE } }), strict.fetcher)))?.code).toBe("not_allowed");
    const lazy = `export const load = () => import('${bad}');`;
    const LAZY = `${ADDONS}lazy.js`;
    const dynamic = fakeFetcher({ [LAZY]: typed(lazy, JS) });
    expect(readMap((await localize(db, cfg, mapTag({ imports: { three: LAZY } }), dynamic.fetcher)).html).imports.three).toBe(cdn(lazy));
  });

  test("two relative imports that would land on one key are refused, not mixed up", async () => {
    const a = "import '../x.js'; import '../../x.js';";
    const A = `${ADDONS}deep/er/a.js`;
    const { fetcher } = fakeFetcher({ [A]: typed(a, JS), [`${ADDONS}deep/x.js`]: typed("export const p = 1;", JS), [`${ADDONS}x.js`]: typed("export const q = 2;", JS) });
    expect((await refusal(localize(db, cfg, mapTag({ imports: { a: A } }), fetcher)))?.code).toBe("fetch_failed");
  });

  test("a page's own and Folio's own entries are kept; a map with nothing remote is untouched", async () => {
    const own = mapTag({ imports: { app: "./app.js", asset: `/_blob/${"a".repeat(32)}` } });
    const { fetcher, calls } = fakeFetcher({});
    expect((await localize(db, cfg, own, fetcher)).html).toBe(own);
    expect(calls).toEqual([]);
    const abs = mapTag({ imports: { asset: `${cfg.publicContentOrigin}/_blob/${"a".repeat(32)}` } });
    expect(readMap((await localize(db, cfg, abs, fetcher)).html).imports.asset).toBe(`/_blob/${"a".repeat(32)}`);
  });

  test("scopes holding CDN URLs and a second map with CDN URLs are refused", async () => {
    const { fetcher } = fakeFetcher({ [CORE]: typed("export {}", JS) });
    expect((await refusal(localize(db, cfg, mapTag({ imports: {}, scopes: { "./a/": { three: CORE } } }), fetcher)))?.code).toBe("not_allowed");
    const two = mapTag({ imports: { three: CORE } }) + mapTag({ imports: { other: CORE } });
    expect((await refusal(localize(db, cfg, two, fetcher)))?.code).toBe("not_allowed");
  });

  test("the rewritten map cannot close its own script tag", async () => {
    const body = "export const x = 1;";
    const { fetcher } = fakeFetcher({ [CORE]: typed(body, JS) });
    const page = mapTag({ imports: { "</script><img src=x onerror=alert(1)>": CORE } }).replace("</script><img", "\\u003c/script>\\u003cimg");
    const out = await localize(db, cfg, page, fetcher);
    expect(out.html).not.toContain("<img");
    expect(Object.keys(readMap(out.html).imports)).toEqual(["</script><img src=x onerror=alert(1)>"]);
  });
});
