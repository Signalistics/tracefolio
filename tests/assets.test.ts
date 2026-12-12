import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, utimesSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { purgeTrash } from "../src/domain/artifacts";
import { dispatch, serveList } from "../src/bridge/dispatch";
import type { Viewer } from "../src/domain/identity";
import { createAgentToken } from "../src/domain/tokens";
import { AssetError, assetUsage, filenameFromPage, sanitizeSvg, uploadAsset } from "../src/domain/assets";
import { moovFollowsMdat } from "../src/domain/video";
import type { RunningServer } from "../src/server";
import { blobPath, hasBlob } from "../src/store/blobs";
import { withoutFolioNames } from "./support/cli-env";
import { freePort, startQuietServer, startupOutput } from "./support/servers";

const MiB = 2 ** 20;
let fixtures: string; // generated once: tiny 320x240, 3 s clips
const fixture = (name: string) => join(fixtures, name);

async function ffmpeg(out: string, ...codecArgs: string[]): Promise<void> {
  const proc = Bun.spawn(
    ["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=3:s=320x240", "-f", "lavfi", "-i", "sine=d=3",
      "-pix_fmt", "yuv420p", ...codecArgs, join(fixtures, out)],
    { stderr: "pipe" },
  );
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`ffmpeg ${out} failed: ${err}`);
}

beforeAll(async () => {
  fixtures = await mkdtemp(join(tmpdir(), "folio-fixtures-"));
  await ffmpeg("indexed-last.mp4", "-c:v", "libx264", "-c:a", "aac"); // default muxer: moov after mdat
  await ffmpeg("faststart.mp4", "-c:v", "libx264", "-c:a", "aac", "-movflags", "+faststart");
  await ffmpeg("h264.mkv", "-c:v", "libx264", "-c:a", "aac"); // ffprobe calls it "matroska,webm" like a real WebM
  await ffmpeg("vp9.webm", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-c:a", "libopus");
  await ffmpeg("hevc.mp4", "-c:v", "libx265", "-x265-params", "log-level=error", "-c:a", "aac");
}, 60_000);
afterAll(async () => {
  await rm(fixtures, { recursive: true, force: true });
});

let dir: string;
let cfg: Config;
let srv: RunningServer;
let base: string;
let contentBase: string;
let artifactId: string;

const gateway = (user: string): Record<string, string> => ({ "Folio-Gateway-Key": "gw-key", "Remote-User": user });
const bob = gateway("bob");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-assets-"));
  cfg = loadConfig({
    FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir,
    FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0",
    FOLIO_LIMIT_VIDEO_BYTES: String(MiB), FOLIO_LIMIT_BINARY_BYTES: "1000", FOLIO_LIMIT_TEXT_BYTES: "2000",
  });
  srv = startQuietServer(cfg);
  base = `http://127.0.0.1:${srv.app.port}`;
  contentBase = `http://127.0.0.1:${srv.content.port}`;
  const form = new FormData();
  form.set("page", "<title>Host</title>");
  const res = await fetch(`${base}/api/artifacts`, { method: "POST", headers: bob, body: form });
  artifactId = ((await res.json()) as { id: string }).id;
});
afterEach(async () => {
  srv.stop();
  await rm(dir, { recursive: true, force: true });
});

const post = (body: BodyInit | null, type: string, filename: string, headers = bob, id = artifactId) =>
  fetch(`${base}/api/artifacts/${id}/assets`, { method: "POST", headers: { ...headers, "Content-Type": type, "X-Filename": encodeURIComponent(filename) }, body });

type AssetJson = {
  id: string; url: string; posterUrl: string | null; originalUrl: string | null; contentType: string; size: number; filename: string;
  playable: boolean | null; durationSec: number | null; vcodec: string | null; acodec: string | null; width: number | null; height: number | null;
  fps: number | null; transcodeStatus: string | null; transcodeError: string | null;
};
async function ok(res: Response): Promise<AssetJson> {
  expect(res.status).toBe(201);
  return (await res.json()) as AssetJson;
}
async function errorOf(res: Response, status: number) {
  expect(res.status).toBe(status);
  return ((await res.json()) as { error: { code: string; message: string } }).error;
}
const contentPath = (url: string) => url.replace(cfg.publicContentOrigin, contentBase);
const storedSha = (id: string) => (srv.db.query("SELECT sha FROM assets WHERE id = ?").get(id) as { sha: string }).sha;
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

describe("video", () => {
  test("mp4 gets poster and faststart", async () => {
    const original = await Bun.file(fixture("indexed-last.mp4")).bytes();
    expect(await moovFollowsMdat(fixture("indexed-last.mp4"))).toBe(true); // the fixture really is index-last

    const asset = await ok(await post(original, "video/mp4", "clip.mp4"));
    expect(asset).toMatchObject({
      contentType: "video/mp4", filename: "clip.mp4", playable: true, vcodec: "h264", acodec: "aac", width: 320, height: 240,
      url: `${cfg.publicContentOrigin}/_blob/${asset.id}`,
      posterUrl: `${cfg.publicContentOrigin}/_blob/${asset.id}/poster`,
    });
    expect(asset.durationSec).toBeGreaterThan(2.8);
    expect(asset.durationSec).toBeLessThan(3.3);

    const stored = await Bun.file(blobPath(dir, storedSha(asset.id))).bytes();
    expect(sha256(stored)).not.toBe(sha256(original)); // remuxed
    expect(asset.size).toBe(stored.length);
    const text = Buffer.from(stored);
    expect(text.indexOf("moov")).toBeGreaterThan(0);
    expect(text.indexOf("moov")).toBeLessThan(text.indexOf("mdat"));

    const served = await fetch(contentPath(asset.url));
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("video/mp4");
    expect(sha256(await served.bytes())).toBe(sha256(stored));

    const poster = await fetch(contentPath(asset.posterUrl!));
    expect(poster.status).toBe(200);
    expect(poster.headers.get("content-type")).toBe("image/webp");
    expect(poster.headers.get("cache-control")).toContain("immutable");
    expect(poster.headers.get("x-content-type-options")).toBe("nosniff");
    expect(poster.headers.get("content-security-policy")).toContain("sandbox");
    const webp = Buffer.from(await poster.bytes());
    expect(webp.toString("latin1", 0, 4)).toBe("RIFF");
    expect(webp.toString("latin1", 8, 12)).toBe("WEBP");
  });

  test("a video whose index already leads is stored untouched", async () => {
    const original = await Bun.file(fixture("faststart.mp4")).bytes();
    const asset = await ok(await post(original, "video/mp4", "fast.mp4"));
    expect(asset.playable).toBe(true);
    expect(storedSha(asset.id)).toBe(sha256(original));
    expect(asset.posterUrl).not.toBeNull();
  });

  test("range seek on video", async () => {
    const asset = await ok(await post(await Bun.file(fixture("faststart.mp4")).bytes(), "video/mp4", "fast.mp4"));
    const res = await fetch(contentPath(asset.url), { headers: { Range: "bytes=100-199" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 100-199/${asset.size}`);
    expect((await res.bytes()).length).toBe(100);
  });

  test("non-video and hevc", async () => {
    const fake = await ok(await post("this is not a video", "video/mp4", "fake.mp4"));
    expect(fake).toMatchObject({ playable: false, posterUrl: null, vcodec: null, durationSec: null });
    expect(await (await fetch(contentPath(fake.url))).text()).toBe("this is not a video");

    const hevcBytes = await Bun.file(fixture("hevc.mp4")).bytes();
    const hevc = await ok(await post(hevcBytes, "video/mp4", "hevc.mp4"));
    expect(hevc).toMatchObject({ playable: false, vcodec: "hevc", transcodeStatus: "pending" });
    expect(hevc.posterUrl).not.toBeNull();
    expect(hevc.originalUrl).toContain("/original");
    expect(storedSha(hevc.id)).toBe(sha256(hevcBytes));
  });

  test("webm plays, an h264 mkv does not", async () => {
    const webm = await ok(await post(await Bun.file(fixture("vp9.webm")).bytes(), "video/webm", "clip.webm"));
    expect(webm).toMatchObject({ playable: true, vcodec: "vp9", acodec: "opus" });
    expect(webm.posterUrl).not.toBeNull();

    const mkvBytes = await Bun.file(fixture("h264.mkv")).bytes();
    const mkv = await ok(await post(mkvBytes, "video/x-matroska", "clip.mkv"));
    expect(mkv).toMatchObject({ playable: false, vcodec: "h264", transcodeStatus: "pending" });
    expect(mkv.posterUrl).not.toBeNull();
    expect(mkv.originalUrl).toContain("/original");
    expect(storedSha(mkv.id)).toBe(sha256(mkvBytes));
  });

  test("video over limit", async () => {
    // A chunked body with no Content-Length, so only the byte count can stop it.
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 3 * MiB) return controller.close();
        sent += chunk.length;
        controller.enqueue(chunk);
      },
    });
    const res = await fetch(`${base}/api/artifacts/${artifactId}/assets`, {
      method: "POST", headers: { ...bob, "Content-Type": "video/mp4", "X-Filename": "big.mp4" }, body, duplex: "half",
    } as RequestInit);
    expect((await errorOf(res, 400)).code).toBe("asset_too_large");
    expect(existsSync(join(dir, "tmp")) ? await readdir(join(dir, "tmp")) : []).toEqual([]);
    expect(srv.db.query("SELECT count(*) AS n FROM assets").get()).toEqual({ n: 0 });
  });
});

describe("other assets", () => {
  test("svg sanitized", async () => {
    const dirty =
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">' +
      '<script>alert(1)</script><SCRIPT>alert(2)</SCRIPT><foreignObject><div>x</div></foreignObject>' +
      '<rect width="10" height="10" ONCLICK="alert(3)" fill="red"/>' +
      '<a href="  JaVa\tScRiPt:alert(4)"><text>link</text></a><a xlink:href="javascript:alert(5)"><text>old</text></a>' +
      '<a href="jav&#x61;script:alert(6)"><text>ent</text></a><a href="https://example.com/"><circle r="2"/></a></svg>';
    const asset = await ok(await post(dirty, "image/svg+xml", "pic.svg"));
    const res = await fetch(contentPath(asset.url));
    expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    const clean = await res.text();
    for (const bad of [/<script/i, /foreignobject/i, /\bon[a-z]+=/i, /javascript:/i, /alert\(/]) expect(clean).not.toMatch(bad);
    expect(clean).toContain('<rect width="10" height="10" fill="red"/>');
    expect(clean).toContain('href="https://example.com/"');
    expect(clean).toContain("<text>link</text>");
    expect(asset.size).toBe(Buffer.byteLength(clean));
  });

  test("svg: namespace-prefixed scripts and prefixed hrefs", async () => {
    const dirty =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" xmlns:q="http://www.w3.org/1999/xlink">' +
      '<svg:script>alert(1)</svg:script><svg:foreignObject><p>x</p></svg:foreignObject>' +
      '<a q:href="javascript:alert(3)"><text>q</text></a><a svg:onclick="alert(4)"><text>p</text></a>' +
      '<a q:href="https://example.com/"><text>ok</text></a></svg>';
    const clean = sanitizeSvg(dirty);
    for (const bad of [/script/i, /foreignobject/i, /\bon[a-z]+=/i, /alert\(/]) expect(clean).not.toMatch(bad);
    // Still an XLink link; the serializer picks the prefix name when the file declared none for it.
    expect(clean).toMatch(/xmlns:(\w+)="http:\/\/www\.w3\.org\/1999\/xlink" \1:href="https:\/\/example\.com\/"/);
    expect(clean).toContain("<text>ok</text>");
  });

  test("svg: SMIL animations are dropped (DOMPurify's default); CSS animation stays", () => {
    const clean = sanitizeSvg(
      '<svg xmlns="http://www.w3.org/2000/svg"><a><set attributeName="href" to="javascript:alert(1)"/>' +
      '<animate attributeName="xlink:href" values="javascript:alert(2)"/><text>x</text></a>' +
      '<style>@keyframes s { to { opacity: 0 } } text { animation: s 1s }</style><animate attributeName="opacity" values="0;1"/></svg>',
    );
    expect(clean).not.toMatch(/javascript:|<set|<animate/);
    expect(clean).toContain("<text>x</text>");
    expect(clean).toContain("animation: s 1s");
  });

  test("svg: drawing survives - camelCase names, CDATA styles, inner <use>, Inkscape prefixes", () => {
    const clean = sanitizeSvg(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:svg="http://www.w3.org/2000/svg" ' +
      'xmlns:l="http://www.w3.org/1999/xlink" viewBox="0 0 10 10" preserveAspectRatio="none">' +
      '<style><![CDATA[ rect > g { fill: red } ]]></style>' +
      '<defs><linearGradient id="g" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff"/></linearGradient>' +
      '<filter id="f"><feGaussianBlur stdDeviation="2"/></filter><clipPath id="c"><rect/></clipPath></defs>' +
      '<use href="#g"/><use l:href="#c"/><use href="other.svg#x"/><svg:rect width="3"/><svg:script>alert(1)</svg:script></svg>',
    );
    for (const kept of ['viewBox="0 0 10 10"', 'preserveAspectRatio="none"', "<linearGradient", 'gradientUnits="userSpaceOnUse"',
      '<feGaussianBlur stdDeviation="2"/>', "<clipPath", "rect &gt; g { fill: red }", '<use href="#g"/>',
      '<use xlink:href="#c"/>', '<rect width="3"/>']) expect(clean).toContain(kept);
    expect(clean).not.toMatch(/other\.svg|script|alert/);
  });

  test("svg: a file a browser could not draw is refused", async () => {
    for (const bad of ['<svg xmlns="http://www.w3.org/2000/svg"><text>&nbsp;</text></svg>', "<svg><g></svg>",
      '<svg xmlns="http://www.w3.org/2000/svg"><SVG:Script/></svg>', "<html><body>not svg</body></html>"]) {
      expect(() => sanitizeSvg(bad)).toThrow(AssetError);
      expect((await errorOf(await post(bad, "image/svg+xml", "a.svg"), 400)).code).toBe("bad_svg"); // its own code: not an SVG document
    }
    expect((await errorOf(await post(new Uint8Array([0xff, 0xfe, 0x3c]), "image/svg+xml", "a.svg"), 400)).code).toBe("bad_svg"); // not UTF-8
    {
    }
  });

  test("an empty upload is refused", async () => {
    for (const [body, type, name] of [[null, "image/png", "a.png"], ["", "text/plain", "a.txt"], ["", "image/svg+xml", "a.svg"], ["", "video/mp4", "a.mp4"]] as const) {
      expect((await errorOf(await post(body, type, name), 400)).code).toBe("bad_request");
    }
    expect(srv.db.query("SELECT count(*) AS n FROM assets").get()).toEqual({ n: 0 });
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });

  test("sanitizeSvg leaves a clean file as it was", async () => {
    const clean = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0L1 1"/></svg>';
    expect(sanitizeSvg(clean)).toBe(clean);
  });

  test("size classes", async () => {
    expect((await errorOf(await post(new Uint8Array(1001), "image/png", "a.png"), 400)).code).toBe("asset_too_large"); // binary 1000
    await ok(await post(new Uint8Array(1000), "image/png", "a.png"));
    expect((await errorOf(await post("x".repeat(2001), "text/plain", "a.txt"), 400)).code).toBe("asset_too_large"); // text 2000
    await ok(await post("x".repeat(2000), "text/csv", "a.csv"));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(2 * MiB)}</svg>`;
    expect((await errorOf(await post(svg, "image/svg+xml", "a.svg"), 400)).code).toBe("asset_too_large"); // svg 2 MiB, above text 2000
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });

  test("filename and content type are checked", async () => {
    const send = (type: string, name: string | null) =>
      fetch(`${base}/api/artifacts/${artifactId}/assets`, {
        method: "POST", headers: { ...bob, "Content-Type": type, ...(name === null ? {} : { "X-Filename": name }) }, body: "x",
      });
    expect((await errorOf(await send("image/png", null), 400)).code).toBe("bad_request");
    expect((await errorOf(await send("image/png", ""), 400)).code).toBe("bad_request");
    expect((await errorOf(await send("image/png", "%E0%A4%A"), 400)).code).toBe("bad_request"); // malformed escape
    expect((await errorOf(await send("image/png", "a%2Fb.png"), 400)).code).toBe("bad_request");
    expect((await errorOf(await send("image/png", "..%2F..%2Fx"), 400)).code).toBe("bad_request");
    expect((await errorOf(await send("image/png", "a%00b.png"), 400)).code).toBe("bad_request");
    expect((await errorOf(await send("image/png", "a".repeat(256)), 400)).code).toBe("bad_request");
    expect((await errorOf(await send("png", "a.png"), 400)).code).toBe("bad_content_type");
    expect((await errorOf(await send("", "a.png"), 400)).code).toBe("bad_content_type");
    const accepted = await ok(await send("text/plain; charset=utf-8", "%E2%9C%93 notes.txt"));
    expect(accepted.filename).toBe("✓ notes.txt");
    expect(accepted.contentType).toBe("text/plain; charset=utf-8");
    expect(srv.db.query("SELECT count(*) AS n FROM assets").get()).toEqual({ n: 1 });
  });

  test("a header-injecting content type is refused before anything is stored", async () => {
    const stream = () => new Blob(["x"]).stream();
    const before = readdirSync(join(dir, "blobs")).length;
    const err = await uploadAsset(srv.db, cfg, artifactId, "bob", { stream: stream(), contentType: "text/plain\r\nX-Evil: 1", filename: "a.txt" }).catch((e) => e);
    expect(err).toBeInstanceOf(AssetError);
    expect(err.code).toBe("bad_content_type");
    expect(readdirSync(join(dir, "blobs")).length).toBe(before);
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });
});

describe("routes", () => {
  test("list and delete; the blob goes at purge", async () => {
    const a = await ok(await post(await Bun.file(fixture("indexed-last.mp4")).bytes(), "video/mp4", "clip.mp4"));
    const b = await ok(await post("hello", "text/plain", "hi.txt"));
    const listed = await fetch(`${base}/api/artifacts/${artifactId}/assets`, { headers: bob });
    expect(listed.status).toBe(200);
    const { assets } = (await listed.json()) as { assets: AssetJson[] };
    expect(assets.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    expect(assets.find((x) => x.id === b.id)).toMatchObject({ playable: null, posterUrl: null, filename: "hi.txt" });

    const aSha = storedSha(a.id);
    const aPoster = (srv.db.query("SELECT poster_sha AS p FROM assets WHERE id = ?").get(a.id) as { p: string }).p;
    // Old enough to be collected if nothing references them.
    const old = new Date(Date.now() - 3 * 86_400_000);
    for (const sha of [aSha, aPoster]) utimesSync(blobPath(dir, sha), old, old);
    purgeTrash(srv.db, cfg, new Date());
    expect(hasBlob(dir, aSha)).toBe(true); // referenced by the row
    expect(hasBlob(dir, aPoster)).toBe(true); // poster_sha counts as a reference too

    const del = await fetch(`${base}/api/artifacts/${artifactId}/assets/${a.id}`, { method: "DELETE", headers: bob });
    expect(del.status).toBe(200);
    expect(hasBlob(dir, aSha)).toBe(true); // only the row went
    expect((await fetch(contentPath(a.url))).status).toBe(404);
    expect((await fetch(contentPath(a.posterUrl!))).status).toBe(404);
    expect((await fetch(`${base}/api/artifacts/${artifactId}/assets/${a.id}`, { method: "DELETE", headers: bob })).status).toBe(404);
    purgeTrash(srv.db, cfg, new Date());
    expect(hasBlob(dir, aSha)).toBe(false);
    expect(hasBlob(dir, aPoster)).toBe(false);
  });

  test("access: admin uploads, a viewer neither uploads, lists nor deletes, strangers see nothing", async () => {
    const grant = (principal: string, level: string) =>
      fetch(`${base}/api/artifacts/${artifactId}/grants`, {
        method: "PUT", headers: bob, body: JSON.stringify({ grants: [{ principal, level }] }),
      });
    expect((await post("x", "text/plain", "a.txt", gateway("alice"))).status).toBe(404); // cannot know it exists

    await grant("user:alice", "interact");
    expect((await errorOf(await post("x", "text/plain", "a.txt", gateway("alice")), 403)).code).toBe("not_writer");
    await grant("user:alice", "admin");
    const asset = await ok(await post("x", "text/plain", "a.txt", gateway("alice")));

    await grant("user:alice", "view");
    // Listing is for whoever may upload: a viewer who cannot gets what use("assets") gives them, nothing.
    expect((await errorOf(await fetch(`${base}/api/artifacts/${artifactId}/assets`, { headers: gateway("alice") }), 403)).code).toBe("not_writer");
    const del = await fetch(`${base}/api/artifacts/${artifactId}/assets/${asset.id}`, { method: "DELETE", headers: gateway("alice") });
    expect((await errorOf(del, 403)).code).toBe("not_writer");

    const stranger = gateway("mallory");
    expect((await fetch(`${base}/api/artifacts/${artifactId}/assets`, { headers: stranger })).status).toBe(404);
  });

  test("a cross-site upload is refused", async () => {
    const res = await fetch(`${base}/api/artifacts/${artifactId}/assets`, {
      method: "POST", headers: { ...bob, "Content-Type": "text/plain", "X-Filename": "a.txt", "Sec-Fetch-Site": "cross-site" }, body: "x",
    });
    expect((await errorOf(res, 403)).code).toBe("cross_site");
  });

  test("assets of a trashed artifact are not served", async () => {
    const a = await ok(await post("hello", "text/plain", "hi.txt"));
    await fetch(`${base}/api/artifacts/${artifactId}`, { method: "DELETE", headers: bob });
    expect((await fetch(contentPath(a.url))).status).toBe(404);
  });
});

// ---- the assets capability: who may use it, what each may list and delete, and the quota ----

describe("capability", () => {
  const json = { "Content-Type": "application/json" };
  const alice = gateway("alice");
  const aliceViewer: Viewer = { kind: "user", name: "alice", groups: [] };
  type Listed = { assets: { id: string; url: string; contentType: string; sizeBytes: number; createdAt: string }[]; usage: { files: number; bytes: number; maxFiles: number; maxBytes: number } };

  async function publishWith(capabilities: unknown): Promise<string> {
    const form = new FormData();
    form.set("page", "<title>Assets</title>");
    form.set("capabilities", JSON.stringify(capabilities));
    const res = await fetch(`${base}/api/artifacts`, { method: "POST", headers: bob, body: form });
    return ((await res.json()) as { id: string }).id;
  }
  const grant = async (id: string, level: string) =>
    expect((await fetch(`${base}/api/artifacts/${id}/grants`, { method: "PUT", headers: { ...bob, ...json }, body: JSON.stringify({ grants: [{ principal: "user:alice", level }] }) })).status).toBe(200);
  const served = async (id: string, headers: Record<string, string>) =>
    ((await (await fetch(`${base}/api/artifacts/${id}/runtime?v=1`, { headers })).json()) as { serve: string[] }).serve;
  const call = (id: string, headers: Record<string, string>, method: string, args: unknown[] = []) =>
    fetch(`${base}/api/artifacts/${id}/runtime`, { method: "POST", headers: { ...headers, ...json }, body: JSON.stringify({ v: 1, cap: "assets", method, args }) });
  const listed = async (id: string, headers: Record<string, string>) => {
    const res = await call(id, headers, "list");
    expect(res.status).toBe(200);
    return ((await res.json()) as { value: Listed }).value;
  };
  const route = (id: string, headers: Record<string, string>, method = "GET", assetId = "") =>
    fetch(`${base}/api/artifacts/${id}/assets${assetId && `/${assetId}`}`, { method, headers });
  const upload = async (id: string, headers: Record<string, string>, body = "hello") => (await ok(await post(body, "text/plain", "n.txt", headers, id))).id;

  test("editor uploads, viewer gets null", async () => {
    const id = await publishWith({ assets: {}, db: {} });
    await grant(id, "admin");
    expect(await served(id, alice)).toContain("assets");
    const assetId = await upload(id, alice);
    expect((await listed(id, alice)).assets.map((a) => a.id)).toEqual([assetId]);
    expect((await (await call(id, alice, "delete", [assetId])).json())).toEqual({ value: { deleted: true } });

    // Below editing, the capability is not served, and the routes refuse as the runtime would.
    for (const level of ["view", "comment", "interact"]) {
      await grant(id, level);
      expect(await served(id, alice)).not.toContain("assets");
      expect((await errorOf(await call(id, alice, "list"), 400)).code).toBe("unavailable");
      expect((await errorOf(await post("x", "text/plain", "a.txt", alice, id), 403)).code).toBe("not_writer");
      expect((await errorOf(await route(id, alice), 403)).code).toBe("not_writer");
    }
    // Declaring assets without upload:"interact" leaves Contributors out; so does upload:"admin".
    const admin = await publishWith({ assets: { upload: "admin" } });
    await grant(admin, "interact");
    expect(await served(admin, alice)).not.toContain("assets");
    // The owner is served it, and an undeclared version serves no one.
    expect(await served(id, bob)).toContain("assets");
    const undeclared = await publishWith({ db: {} });
    expect(await served(undeclared, bob)).not.toContain("assets");
  });

  test("interact upload declared: contributor uploads, lists only own, cannot delete bob's (not_uploader)", async () => {
    const id = await publishWith({ assets: { upload: "interact" }, user: {} });
    await grant(id, "interact");
    expect(await served(id, alice)).toContain("assets");
    const theirs = await upload(id, bob, "bob's");
    const mine = await upload(id, alice, "alice's");

    const seen = await listed(id, alice);
    expect(seen.assets.map((a) => a.id)).toEqual([mine]);
    expect(seen.assets[0]).toMatchObject({ url: `${cfg.publicContentOrigin}/_blob/${mine}`, contentType: "text/plain", sizeBytes: 7 });
    expect(Date.parse(seen.assets[0]!.createdAt)).not.toBeNaN();
    expect(seen.usage).toMatchObject({ files: 2, bytes: 12, maxFiles: 1000 }); // the whole artifact, not only hers
    expect((await listed(id, bob)).assets.map((a) => a.id).sort()).toEqual([theirs, mine].sort());

    expect((await errorOf(await call(id, alice, "delete", [theirs]), 400)).code).toBe("not_uploader");
    expect((await errorOf(await route(id, alice, "DELETE", theirs), 403)).code).toBe("not_uploader");
    expect((await listed(id, bob)).assets).toHaveLength(2); // nothing was removed
    // The HTTP list is the viewer's own too.
    expect(((await (await route(id, alice)).json()) as { assets: { id: string }[] }).assets.map((a) => a.id)).toEqual([mine]);
    // An id that is not there is not someone else's: nothing was stored, so nothing is deleted.
    expect(await (await call(id, alice, "delete", ["0".repeat(32)])).json()).toEqual({ value: { deleted: false } });
    // The url from a listing works as the reference, and her own is hers to remove.
    expect(await (await call(id, alice, "delete", [seen.assets[0]!.url])).json()).toEqual({ value: { deleted: true } });
    expect((await listed(id, alice)).assets).toEqual([]);
    // bob, an editor, removes anyone's.
    expect(await (await call(id, bob, "delete", [theirs])).json()).toEqual({ value: { deleted: true } });

    // user.can: assets.write is false for a Contributor admitted this way.
    const can = await fetch(`${base}/api/artifacts/${id}/runtime`, { method: "POST", headers: { ...alice, ...json }, body: JSON.stringify({ v: 1, cap: "user", method: "can", args: ["assets.write"] }) });
    expect(await can.json()).toEqual({ value: false });
    // Commenters and viewers are not admitted, and strangers cannot know it exists.
    for (const level of ["view", "comment"]) {
      await grant(id, level);
      expect(await served(id, alice)).not.toContain("assets");
      expect((await errorOf(await post("x", "text/plain", "a.txt", alice, id), 403)).code).toBe("not_writer");
      expect((await errorOf(await route(id, alice), 403)).code).toBe("not_writer");
    }
    expect((await route(id, gateway("mallory"))).status).toBe(404);
  });

  test("an agent acts as the user it acts for: its uploads are that user's", async () => {
    const id = await publishWith({ assets: { upload: "interact" } });
    await grant(id, "interact");
    const agent = { Authorization: `Bearer ${createAgentToken(srv.db, "bot", "alice")}` };
    const byAgent = await upload(id, agent, "from the agent");
    const byHer = await upload(id, alice, "from her");
    expect((await listed(id, alice)).assets.map((a) => a.id).sort()).toEqual([byAgent, byHer].sort());
    expect((await (await call(id, agent, "delete", [byHer])).json())).toEqual({ value: { deleted: true } });
    expect((await (await call(id, alice, "delete", [byAgent])).json())).toEqual({ value: { deleted: true } });
  });

  test("a delete takes an asset id or its url, nothing else", async () => {
    const id = await publishWith({ assets: {} });
    for (const ref of [null, 5, "", "nope", `${cfg.publicContentOrigin}/_blob/${"a".repeat(32)}/poster`, "https://elsewhere.example/_blob/" + "a".repeat(32)]) {
      expect((await errorOf(await call(id, bob, "delete", [ref]), 400)).code).toBe("invalid_request");
    }
    expect((await errorOf(await call(id, bob, "delete", []), 400)).code).toBe("invalid_request");
    expect((await errorOf(await call(id, bob, "list", [1]), 400)).code).toBe("invalid_request");
    expect((await errorOf(await call(id, bob, "nope"), 400)).code).toBe("invalid_request");
  });

  test("usage counts and quota refuses", async () => {
    const id = await publishWith({ assets: { upload: "interact" } });
    await grant(id, "interact");
    cfg.limits.assetFiles = 3;
    cfg.limits.assetBytes = 25;
    expect(assetUsage(srv.db, cfg, id)).toEqual({ files: 0, bytes: 0, maxFiles: 3, maxBytes: 25 });
    const a = await upload(id, bob, "x".repeat(10));
    await upload(id, alice, "y".repeat(10));
    expect((await listed(id, alice)).usage).toEqual({ files: 2, bytes: 20, maxFiles: 3, maxBytes: 25 });

    // Over the byte quota: refused whoever is over, and nothing is left behind.
    const before = readdirSync(join(dir, "blobs"), { recursive: true }).length;
    const over = await errorOf(await post("z".repeat(6), "text/plain", "n.txt", alice, id), 400);
    expect(over.code).toBe("quota_exceeded");
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
    expect(readdirSync(join(dir, "blobs"), { recursive: true }).length).toBe(before);
    expect(assetUsage(srv.db, cfg, id).files).toBe(2);
    await upload(id, bob, "w".repeat(5)); // exactly the quota is fine
    // Over the count: refused although the bytes would fit.
    cfg.limits.assetBytes = 10_000;
    expect((await errorOf(await post("a", "text/plain", "n.txt", alice, id), 400)).code).toBe("quota_exceeded");
    // A deleted asset gives its room back.
    await fetch(`${base}/api/artifacts/${id}/assets/${a}`, { method: "DELETE", headers: bob });
    expect(assetUsage(srv.db, cfg, id)).toMatchObject({ files: 2, bytes: 15 });
    await upload(id, alice, "a");
    // The quota is per artifact.
    expect(assetUsage(srv.db, cfg, artifactId).files).toBe(0);
  });

  test("a streamed upload that crosses the quota is cut off and leaves no file and no row", async () => {
    cfg.limits.assetBytes = 100;
    const blobsBefore = readdirSync(join(dir, "blobs"), { recursive: true }).length;
    const chunks = () => new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(30)); c.close(); },
    });
    const err = await uploadAsset(srv.db, cfg, artifactId, "bob", { stream: chunks(), contentType: "image/png", filename: "a.png" }).catch((e) => e);
    expect(err).toBeInstanceOf(AssetError);
    expect(err.code).toBe("quota_exceeded");
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
    expect(readdirSync(join(dir, "blobs"), { recursive: true }).length).toBe(blobsBefore);
    expect(assetUsage(srv.db, cfg, artifactId)).toMatchObject({ files: 0, bytes: 0 });
  });

  test("two uploads at the edge of the quota cannot both pass", async () => {
    cfg.limits.assetBytes = 30;
    const send = (n: number) => uploadAsset(srv.db, cfg, artifactId, "bob", {
      stream: new Blob(["x".repeat(20) + n]).stream(), contentType: "text/plain", filename: `n${n}.txt`,
    });
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => send(i)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect((r.reason as AssetError).code).toBe("quota_exceeded");
    expect(assetUsage(srv.db, cfg, artifactId)).toMatchObject({ files: 1, bytes: 21 });
  });

  test("the dispatch of a viewer without the capability is unavailable, read straight from the domain", async () => {
    const id = await publishWith({ assets: {} });
    const out = await dispatch(srv.db, cfg, { kind: "user", name: "bob", groups: [] }, id, 1, { cap: "assets", method: "list", args: [] }, { readOnly: false });
    expect(out).toMatchObject({ assets: [], usage: { files: 0 } });
    const err = (await dispatch(srv.db, cfg, aliceViewer, id, 1, { cap: "assets", method: "list", args: [] }, { readOnly: false }).catch((e) => e)) as { code: string };
    expect(err.code).toBe("unavailable");
  });

  test("a read-only caller's upload is not_granted; through the bridge for anyone else it is not a server call", async () => {
    const id = await publishWith({ assets: {} });
    const bob: Viewer = { kind: "user", name: "bob", groups: [] };
    const upload = (readOnly: boolean) =>
      dispatch(srv.db, cfg, bob, id, 1, { cap: "assets", method: "upload", args: [{}] }, { readOnly }).catch((e) => e) as Promise<{ code: string }>;
    expect((await upload(true)).code).toBe("not_granted");
    expect((await upload(false)).code).toBe("invalid_request");
  });
});

describe("admission and names", () => {
  const json = { "Content-Type": "application/json" };
  const alice = gateway("alice");
  const aliceViewer: Viewer = { kind: "user", name: "alice", groups: [] };

  async function publishWith(capabilities: unknown): Promise<string> {
    const form = new FormData();
    form.set("page", "<title>Assets</title>");
    form.set("capabilities", JSON.stringify(capabilities));
    return ((await (await fetch(`${base}/api/artifacts`, { method: "POST", headers: bob, body: form })).json()) as { id: string }).id;
  }
  const grant = async (id: string, level: string) =>
    expect((await fetch(`${base}/api/artifacts/${id}/grants`, { method: "PUT", headers: { ...bob, ...json }, body: JSON.stringify({ grants: [{ principal: "user:alice", level }] }) })).status).toBe(200);
  const serve = (id: string, v: number, viewer = aliceViewer) => serveList(srv.db, viewer, id, v);

  test("admission reads the current version's declaration, never one a caller names", async () => {
    const id = await publishWith({ assets: { upload: "interact" } });
    await grant(id, "interact");
    expect(serve(id, 1)).toContain("assets");
    const form = new FormData();
    form.set("page", "<p>v2</p>");
    form.set("base_version", "1");
    form.set("capabilities", JSON.stringify({ assets: {} })); // the Contributor's upload is retired
    expect((await fetch(`${base}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: form })).status).toBe(200);

    for (const query of ["", "?v=1", "?v=2", "?v=999"]) {
      const res = await fetch(`${base}/api/artifacts/${id}/assets${query}`, {
        method: "POST", headers: { ...alice, "Content-Type": "text/plain", "X-Filename": "a.txt" }, body: "x",
      });
      expect((await errorOf(res, 403)).code).toBe("not_writer");
      expect((await errorOf(await fetch(`${base}/api/artifacts/${id}/assets${query}`, { headers: alice }), 403)).code).toBe("not_writer");
    }
    // The frame of v1 is not served assets either, and its calls are unavailable; the editor still is.
    expect(serve(id, 1)).not.toContain("assets");
    expect(serve(id, 2)).not.toContain("assets");
    const call = dispatch(srv.db, cfg, aliceViewer, id, 1, { cap: "assets", method: "list", args: [] }, { readOnly: false }).catch((e) => e);
    expect(((await call) as { code: string }).code).toBe("unavailable");
    expect(serve(id, 1, { kind: "user", name: "bob", groups: [] })).toContain("assets");
    expect(serve(id, 2, { kind: "user", name: "bob", groups: [] })).toContain("assets");
  });

  test("a page's file name becomes a stored one, cut on a code-point boundary", async () => {
    expect(filenameFromPage("report.csv")).toBe("report.csv");
    expect(filenameFromPage("../../a/b\\c.txt")).toBe("c.txt");
    expect(filenameFromPage("a\u0000b\n.txt")).toBe("a_b_.txt");
    for (const empty of ["", ".", "..", "a/", "\\"]) expect(filenameFromPage(empty)).toBe("upload");
    const long = filenameFromPage(`${"x".repeat(254)}😀.txt`); // the emoji starts at 254 and would end at 256
    expect(long.length).toBeLessThanOrEqual(255);
    expect(long.isWellFormed()).toBe(true);
    expect(long).toBe("x".repeat(254));  // the emoji does not fit, and neither does what follows it
    const withExt = filenameFromPage(`${"y".repeat(300)}.csv`);
    expect(withExt.length).toBe(255);
  });

  test("an untrusted name from the shell is made one; the CLI's name is still held to the rule", async () => {
    const send = (name: string, untrusted: boolean) => fetch(`${base}/api/artifacts/${artifactId}/assets`, {
      method: "POST",
      headers: { ...bob, "Content-Type": "text/plain", "X-Filename": encodeURIComponent(name), ...(untrusted ? { "X-Filename-Untrusted": "1" } : {}) },
      body: "x",
    });
    expect((await ok(await send(`${"😀".repeat(200)}.txt`, true))).filename.length).toBeLessThanOrEqual(255);
    expect((await ok(await send("a/b\\c.txt", true))).filename).toBe("c.txt");
    expect((await ok(await send("", true))).filename).toBe("upload");
    expect((await errorOf(await send("a/b.txt", false), 400)).code).toBe("bad_request");
    expect((await errorOf(await send("😀".repeat(200), false), 400)).code).toBe("bad_request");
  });
});

describe("the start-up line about video conversion", () => {
  // A PATH of one folder: holding an executable named ffmpeg, or nothing at all.
  const linesWith = async (hasFfmpeg: boolean): Promise<{ text: string; bin: string }> => {
    const bin = await mkdtemp(join(tmpdir(), "folio-path-"));
    try {
      if (hasFfmpeg) {
        await Bun.write(join(bin, "ffmpeg"), "#!/bin/sh\nexit 0\n");
        chmodSync(join(bin, "ffmpeg"), 0o755);
      }
      const [appPort, contentPort] = [await freePort(), await freePort()];
      const text = await startupOutput({
        ...withoutFolioNames(), PATH: bin, FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: bin,
        FOLIO_APP_PORT: String(appPort), FOLIO_CONTENT_PORT: String(contentPort),
      }, "folio video conversion");
      return { text, bin };
    } finally {
      await rm(bin, { recursive: true, force: true });
    }
  };

  test("names the ffmpeg found on the PATH", async () => {
    const { text, bin } = await linesWith(true);
    expect(text).toContain(`folio video conversion: ${join(bin, "ffmpeg")}\n`);
  });

  test("says it is off when the PATH has no ffmpeg", async () => {
    const { text } = await linesWith(false);
    expect(text).toContain("folio video conversion off (no ffmpeg on PATH)\n");
  });
});
