import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { loadConfig, type Config } from "../src/config";
import { accessEpoch, createArtifact, getVersion, publishVersion } from "../src/domain/artifacts";
import { dispatch } from "../src/bridge/dispatch";
import type { Viewer } from "../src/domain/identity";
import { applyStorageOps, readStorage } from "../src/domain/storage";
import { createAgentToken } from "../src/domain/tokens";
import { uploadAsset } from "../src/domain/assets";
import { BadPathError } from "../src/domain/paths";
import { slug } from "../src/export";
import { BadBundleError, exportBundle, importBundle } from "../src/export/bundle";
import { closeRenderer } from "../src/export/render";
import puppeteer, { type Page } from "puppeteer-core";
import { ClientGoneError } from "../src/domain/clientgone";
import { ExportBusyError, MAX_QUEUED_EXPORTS, enterExportQueue } from "../src/export/queue";
import { isExportFile, spoolExport, spooledBytes } from "../src/export/spool";
import { CHROME_ARGS, IGNORED_DEFAULT_ARGS, RenderFailedError, bufferedBody, renderPage, routeRequest } from "../src/export/render";
import { toResponse } from "../src/http/errors";
import { mintViewToken } from "../src/domain/viewtoken";
import { exportSingleFile } from "../src/export/singlefile";
import { exportReader } from "../src/export/stored";
import { blobPath, sweepTmp } from "../src/store/blobs";
import { openDb } from "../src/store/db";
import { cliEnv } from "./support/cli-env";
import { GATEWAY, OFFLINE_UPDATE_URL, publish, start, stop, type Running } from "./support/servers";

setDefaultTimeout(40_000); // a browser launch, and the busy page runs out the 20 s cap

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const ALICE = { "Folio-Gateway-Key": "gw-key", "Remote-User": "alice" };
// A 1x1 PNG.
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));

let main: Running;
// Its public content origin is folio.test: .test is a reserved TLD that never resolves, like a public
// name with no DNS. Its app origin is https too, as the two must match in scheme.
let named: Running;

beforeAll(async () => {
  main = await start();
  named = await start({ FOLIO_PUBLIC_APP_ORIGIN: "https://app.folio.test" }, (port) => `https://folio.test:${port}`);
});
afterAll(async () => {
  await closeRenderer();
  await stop(main);
  await stop(named);
});

const exportUrl = (id: string, query: string) => `${main.app}/api/artifacts/${id}/export?${query}`;
const getExport = (id: string, query: string, headers: Record<string, string> = GATEWAY, on: Running = main) =>
  fetch(`${on.app}/api/artifacts/${id}/export?${query}`, { headers });

async function errorCode(res: Response, status: number): Promise<string> {
  expect(res.status).toBe(status);
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("pdf and png", () => {
  test("pdf starts with %PDF and has 2 pages for a long page", async () => {
    const id = await publish(main, '<title>Long Report</title><div style="height:1500px;background:#cde">tall</div>');
    const res = await getExport(id, "format=pdf");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="long-report-v1.pdf"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    const bytes = new Uint8Array(await res.arrayBuffer());
    const text = Buffer.from(bytes).toString("latin1");
    expect(text.startsWith("%PDF")).toBe(true);
    expect(text.match(/\/Type\s*\/Page(?![s\w])/g)?.length).toBe(2);
  });

  test("paper defaults to letter and a4 is honoured", async () => {
    const id = await publish(main, "<title>Paper</title><p>x</p>");
    const box = async (query: string) => {
      const text = Buffer.from(await (await getExport(id, query)).arrayBuffer()).toString("latin1");
      return /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(text)!.slice(1, 3).map(Number);
    };
    expect(await box("format=pdf")).toEqual([612, 792]);
    const [w, h] = await box("format=pdf&paper=a4");
    expect(w!).toBeCloseTo(595, -1); // A4 is 595 x 842 points, to the rounding Chrome uses
    expect(h!).toBeCloseTo(842, -1);
  });

  test("every pdf page keeps standard 1 inch margins", async () => {
    const lines = Array.from({ length: 120 }, (_, i) => `<p style="margin:0">line${i} ${"word ".repeat(40)}</p>`);
    const id = await publish(main, `<title>Margins</title>${lines.join("")}`);
    for (const [query, width, height] of [["format=pdf", 612, 792], ["format=pdf&paper=a4", 595, 842]] as const) {
      const dir = await mkdtemp(join(tmpdir(), "folio-margins-"));
      const file = join(dir, "m.pdf");
      await Bun.write(file, await (await getExport(id, query)).arrayBuffer());
      const bbox = Bun.spawnSync(["pdftotext", "-bbox", file, "-"]).stdout.toString();
      await rm(dir, { recursive: true });
      const words = [...bbox.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)"/g)].map((m) => m.slice(1, 5).map(Number));
      expect(words.length).toBeGreaterThan(1000);
      expect((bbox.match(/<page /g) ?? []).length).toBeGreaterThan(1);
      const inch = 72;
      for (const [xMin, yMin, xMax, yMax] of words) {
        expect(xMin!).toBeGreaterThanOrEqual(inch - 1);
        expect(yMin!).toBeGreaterThanOrEqual(inch - 1);
        expect(xMax!).toBeLessThanOrEqual(width - inch + 1);
        expect(yMax!).toBeLessThanOrEqual(height - inch + 1);
      }
    }
  });

  test("a page that draws itself after the network goes quiet is in the pdf", async () => {
    const id = await publish(main, `<title>Late</title><div id="root"></div><script>
      setTimeout(() => { document.getElementById("root").textContent = "DRAWNLATE"; }, 1500);
    </script>`);
    const dir = await mkdtemp(join(tmpdir(), "folio-late-"));
    const file = join(dir, "l.pdf");
    await Bun.write(file, await (await getExport(id, "format=pdf")).arrayBuffer());
    const text = Bun.spawnSync(["pdftotext", file, "-"]).stdout.toString();
    await rm(dir, { recursive: true });
    expect(text).toContain("DRAWNLATE");
  });

  test("a page that shows a loading screen while a timer runs is captured after the timer", async () => {
    // As an app that mounts, shows "Loading", and draws its content only after its own delay: the DOM is
    // quiet for longer than the settle window while the timer runs.
    const id = await publish(main, `<title>Splash</title><div id="root">Loading</div><script>
      setTimeout(() => { document.getElementById("root").textContent = "DRAWNAFTERTIMER"; }, 2000);
    </script>`);
    const dir = await mkdtemp(join(tmpdir(), "folio-splash-"));
    const file = join(dir, "s.pdf");
    await Bun.write(file, await (await getExport(id, "format=pdf")).arrayBuffer());
    const text = Bun.spawnSync(["pdftotext", file, "-"]).stdout.toString();
    await rm(dir, { recursive: true });
    expect(text).toContain("DRAWNAFTERTIMER");
  });

  test("a page that sizes itself to its window fits the printable area of the paper", async () => {
    // As an app that fits itself to the screen with sizes measured in script: what it measures is what prints.
    const id = await publish(main, `<title>Fit</title><style>html,body{margin:0;overflow:hidden}</style>
      <div id="app" style="position:relative;overflow:hidden;background:#cde">
        <span style="position:absolute;right:0;bottom:0">FITCORNER</span></div>
      <script>Object.assign(document.getElementById("app").style, { width: innerWidth + "px", height: innerHeight + "px" });</script>`);
    for (const [query, width, height] of [["format=pdf", 612, 792], ["format=pdf&paper=a4", 595, 842]] as const) {
      const dir = await mkdtemp(join(tmpdir(), "folio-fit-"));
      const file = join(dir, "f.pdf");
      await Bun.write(file, await (await getExport(id, query)).arrayBuffer());
      const bbox = Bun.spawnSync(["pdftotext", "-bbox", file, "-"]).stdout.toString();
      await rm(dir, { recursive: true });
      expect((bbox.match(/<page /g) ?? []).length).toBe(1);
      const corner = /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">FITCORNER</.exec(bbox);
      expect(corner).not.toBeNull();
      const [, , xMax, yMax] = corner!.slice(1, 5).map(Number);
      const inch = 72;
      // In the bottom-right corner of the area inside the margins, not cut off past it.
      expect(xMax!).toBeLessThanOrEqual(width - inch + 1);
      expect(xMax!).toBeGreaterThan(width - inch - 20);
      expect(yMax!).toBeLessThanOrEqual(height - inch + 1);
      expect(yMax!).toBeGreaterThan(height - inch - 20);
    }
  });

  test("a page that never stops changing still exports promptly", async () => {
    const id = await publish(main, `<title>Ticker</title><p id="t">tick</p><script>
      let n = 0; setInterval(() => { document.getElementById("t").textContent = "tick " + n++; }, 50);
    </script>`);
    const started = Date.now();
    expect((await getExport(id, "format=pdf")).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("png width 1280", async () => {
    const id = await publish(main, '<title>Wide</title><div style="height:300px;background:#fed">x</div>');
    const res = await getExport(id, "format=png");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="wide-v1.png"');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Buffer.from(bytes.slice(1, 4)).toString()).toBe("PNG");
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(16)).toBe(1280); // IHDR width
  });

  test("export finishes on busy page", async () => {
    // A page that never goes quiet: the render gives up waiting at its cap and exports what is there.
    const id = await publish(
      main,
      `<title>Busy</title><p>polling</p><script>setInterval(() => fetch("data.json").then((r) => r.json()), 100);</script>`,
      {}, { "data.json": '{"n":1}' },
    );
    const started = Date.now();
    const res = await getExport(id, "format=pdf");
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).toString("latin1").startsWith("%PDF")).toBe(true);
    expect(Date.now() - started).toBeLessThan(25_000);
  });

  test("a page that says folio:ready is exported at once", async () => {
    const id = await publish(
      main,
      `<title>Ready</title><p id=t>waiting</p><script>
      setInterval(() => fetch("data.json"), 100);
      setTimeout(() => { document.getElementById("t").textContent = "done"; window.dispatchEvent(new Event("folio:ready")); }, 300);
      </script>`,
      {}, { "data.json": "{}" },
    );
    const started = Date.now();
    const res = await getExport(id, "format=md");
    expect(await res.text()).toContain("done");
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});

// A new version of `id` whose page is `page`, after uploading `PNG` as an asset of it; returns the asset id.
async function addAssetPage(id: string, page: (assetUrl: string) => string): Promise<void> {
  const main = named; // the assets this uploads are told to use the unresolvable public origin
  const res = await fetch(`${main.app}/api/artifacts/${id}/assets`, {
    method: "POST", headers: { ...GATEWAY, "Content-Type": "image/png", "X-Filename": "dot.png" }, body: PNG,
  });
  expect(res.status).toBe(201);
  const asset = (await res.json()) as { id: string; url: string };
  expect(asset.url).toBe(`${main.cfg.publicContentOrigin}/_blob/${asset.id}`); // the absolute URL agents paste into pages
  const form = new FormData();
  form.set("page", page(asset.url));
  form.set("base_version", "1");
  expect((await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form })).status).toBe(200);
}

describe("export without a browser", () => {
  test("every format answers 503 no_browser, naming FOLIO_CHROME", async () => {
    const bare = await start({}, undefined, { which: () => null });
    try {
      expect(bare.cfg.chromePath).toBeNull();
      const id = await publish(bare, "<p>hello</p>");
      for (const format of ["pdf", "png", "md"]) {
        const res = await getExport(id, `format=${format}`, GATEWAY, bare);
        expect(res.status).toBe(503);
        const body = (await res.json()) as { error: { code: string; message: string } };
        expect(body.error.code).toBe("no_browser");
        expect(body.error.message).toBe("no Chrome or Chromium for exports; set FOLIO_CHROME");
      }
    } finally {
      await stop(bare);
    }
  });
});

describe("renders at the public origin without network", () => {
  const viaNamed = (id: string, query: string) => getExport(id, query, GATEWAY, named);
  const LOADED = '<img width=300 height=300 src="SRC" onload="this.after(\'LOADED\')" onerror="this.after(\'BROKEN\')">';

  test("pdf/png show an asset referenced by its absolute public URL", async () => {
    const withAsset = await publish(named, "<title>Asset</title><p>v1</p>");
    await addAssetPage(withAsset, (url) => `<title>Asset</title>${LOADED.replace("SRC", url)}`);
    const broken = await publish(named, "<title>Asset</title><p>v1</p>");
    await addAssetPage(broken, (url) => `<title>Asset</title>${LOADED.replace("SRC", url.replace(/[0-9a-f]{32}/, "0".repeat(32)))}`);

    // The rendered DOM, through the markdown export: the image loaded (naturalWidth > 0) or it did not.
    const markdown = async (id: string) => {
      const res = await viaNamed(id, "format=md&v=2");
      return res.headers.get("content-type") === "application/zip" ? dec(unzipSync(new Uint8Array(await res.arrayBuffer()))["index.md"]!) : res.text();
    };
    expect(await markdown(withAsset)).toContain("LOADED");
    expect(await markdown(broken)).toContain("BROKEN");

    const png = async (id: string) => new Uint8Array(await (await viaNamed(id, "format=png&v=2")).arrayBuffer());
    const [good, bad] = [await png(withAsset), await png(broken)];
    expect(Buffer.from(good).equals(Buffer.from(bad))).toBe(false);
    const pdf = await viaNamed(withAsset, "format=pdf&v=2");
    expect(Buffer.from(await pdf.arrayBuffer()).toString("latin1")).toContain("/Subtype /Image");
  });

  test("lazy images a script made are loaded before capture; a broken one holds nothing up", async () => {
    const card = (file: string) => `<div style="height:1200px"><img loading="lazy" decoding="async" width=100 height=100 onerror="this.dataset.failed=1" src="${file}"></div>`;
    // Each its own address: Chrome draws a repeat of a loaded image at once, however far down it is.
    const names = [0, 1, 2, 3, 4].map((n) => `art/dot${n}.png`);
    const cards = [...names, "art/missing.png"].map(card).join("");
    const id = await publish(
      named, `<title>Lazy</title><div id=grid></div><script>document.getElementById("grid").innerHTML = ${JSON.stringify(cards)};</script>`,
      {}, Object.fromEntries(names.map((n) => [n, new File([PNG], "dot.png", { type: "image/png" })])),
    );
    const src = `${named.cfg.publicContentOrigin}/v/${mintViewToken(named.cfg, { artifactId: id, version: 1, user: "bob", epoch: 0 })}/index.html`;
    const started = Date.now();
    const seen = await renderPage(named.srv.db, named.cfg, src, (page) => page.evaluate(() => {
      const images = Array.from(document.images);
      return { total: images.length, drawn: images.filter((i) => i.naturalWidth > 0).length, failed: images.filter((i) => i.dataset.failed).length };
    }));
    expect(seen).toEqual({ total: 6, drawn: 5, failed: 1 });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("HEAD and range requests from the page are answered", async () => {
    const id = await publish(
      named,
      `<title>Verbs</title><p id=o></p><script>
      const say = (t) => document.getElementById("o").append(t + " ");
      fetch("data.json", { method: "HEAD" }).then((r) => say("head:" + r.status));
      fetch("data.json", { headers: { Range: "bytes=0-3" } }).then(async (r) => say("range:" + r.status + ":" + (await r.text())));
      </script>`,
      {}, { "data.json": '{"n":12345}' },
    );
    const md = await (await viaNamed(id, "format=md")).text();
    expect(md).toContain("head:200");
    expect(md).toContain('range:206:{"n"');
  });

  test("routing: only the content origin is served, video and the rest are refused", () => {
    const cfg = { publicContentOrigin: "https://folio.test:8797" };
    const route = (url: string, type: Parameters<typeof routeRequest>[2] = "other") => routeRequest(cfg, url, type);
    expect(route("https://folio.test:8797/v/t/index.html", "document")).toBe("serve");
    expect(route("https://folio.test:8797/_blob/abc", "image")).toBe("serve");
    expect(route("https://folio.test:8797/_blob/abc", "media")).toBe("abort");
    expect(route("data:image/png;base64,AAAA", "image")).toBe("continue");
    expect(route("blob:https://folio.test:8797/1234")).toBe("continue");
    for (const url of [
      "https://example.com/x.png", "http://127.0.0.1:8796/api/artifacts", "https://folio.test:8796/",
      "http://folio.test:8797/", "https://folio.test:8797.evil.test/", "https://folio.test:8797@evil.test/", "ws://folio.test:8797/", "file:///etc/passwd", "not a url",
    ]) {
      expect(route(url)).toBe("abort");
    }
  });

  test("export never leaves the machine", async () => {
    // Servers that record whatever reaches them; the page asks them for everything it can think of.
    const seen: string[] = [];
    const canary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (seen.push(new URL(req.url).pathname), new Response("x")) });
    let packets = 0;
    const udp = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0, socket: { data: () => void packets++ } });
    try {
      const away = `http://127.0.0.1:${canary.port}`;
      const id = await publish(
        named,
        `<title>Away</title><p>stays home</p><p id=o></p>
        <img src="${away}/img.png"><img src="https://example.com/x.png"><img src="${named.app}/api/artifacts">
        <a id=l target=_blank href="${away}/link">out</a>
        <script>
        const say = (t) => document.getElementById("o").append(t + " ");
        fetch("${away}/fetch").catch(() => 0);
        fetch("https://example.com/").catch(() => 0);
        fetch("${named.app}/api/artifacts").catch(() => 0);
        navigator.sendBeacon("${away}/beacon", "x");
        window.open("${away}/popup");
        window.open("${away}/popup-noopener", "_blank", "noopener");
        document.getElementById("l").click();
        // The runtime has taken WebRTC off the page's window; the attempt is made all the same.
        say("direct:" + typeof RTCPeerConnection);
        try {
          const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.port}" }] });
          pc.createDataChannel("x");
          pc.createOffer().then((o) => pc.setLocalDescription(o)).then(() => say("rtc:offer-ok"), (e) => say("rtc:" + e.name));
        } catch (e) { say("rtc:" + e.name); }
        // Keep the network busy so the render waits for this event instead of going idle first.
        setInterval(() => fetch("data.json"), 100);
        setTimeout(() => window.dispatchEvent(new Event("folio:ready")), 2000);
        </script>`,
        {}, { "data.json": "{}" },
      );
      const md = await viaNamed(id, "format=md");
      expect(md.status).toBe(200);
      const shown = await md.text();
      expect(shown).toContain("direct:undefined");
      expect(shown).toContain("rtc:TypeError");
      for (const format of ["png", "pdf"]) expect((await viaNamed(id, `format=${format}`)).status).toBe(200);
      await Bun.sleep(500);
      expect(seen).toEqual([]);
      expect(packets).toBe(0);
    } finally {
      await canary.stop(true);
      udp.close();
    }
  });

  test("the renderer's Chrome flags keep webrtc packets from leaving", async () => {
    // The page cannot reach WebRTC through the runtime, so the flags are tried on a plain page of their own.
    const run = async (launch: Partial<Parameters<typeof puppeteer.launch>[0]>) => {
      let packets = 0;
      const udp = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0, socket: { data: () => void packets++ } });
      const web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(
        `<script>const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.port}" }] });
        pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o));</script>`, { headers: { "Content-Type": "text/html" } }) });
      const browser = await puppeteer.launch({ executablePath: named.cfg.chromePath!, headless: true, ...launch });
      try {
        await (await browser.newPage()).goto(`http://127.0.0.1:${web.port}/`);
        await Bun.sleep(1500);
      } finally {
        await browser.close();
        await web.stop(true);
        udp.close();
      }
      return packets;
    };
    expect(await run({})).toBeGreaterThan(0); // without them the packets go
    // (the name-lookup rule is left out: it would stop this test page from loading from its loopback server)
    const args = CHROME_ARGS.filter((a) => !a.startsWith("--host-resolver-rules"));
    expect(await run({ args, ignoreDefaultArgs: IGNORED_DEFAULT_ARGS })).toBe(0);
  });

  test("a page that did not load is a failed export, never a picture of the error", async () => {
    const dead = `${named.cfg.publicContentOrigin}/v/not-a-token/index.html`;
    await expect(renderPage(named.srv.db, named.cfg, dead, async () => "exported")).rejects.toBeInstanceOf(RenderFailedError);
    const res = toResponse(new RenderFailedError("the page answered 401, not 2xx"));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("render_failed");
  });

  test("a render's page has the runtime, and what it fetches is the stored file", async () => {
    const id = await publish(named, `<title>Fetches</title><script>
      fetch("part.html").then((r) => r.text()).then((t) => { window.part = t; });
      </script>`, {}, { "part.html": "<p>exact fragment</p>" });
    const src = `${named.cfg.publicContentOrigin}/v/${mintViewToken(named.cfg, { artifactId: id, version: 1, user: "bob", epoch: 0 })}/index.html`;
    const seen = await renderPage(named.srv.db, named.cfg, src, async (page) => {
      await page.waitForFunction(() => typeof (window as unknown as { part?: string }).part === "string", { timeout: 5_000 });
      return page.evaluate(() => ({
        part: (window as unknown as { part: string }).part,
        runtime: document.querySelector('script[src*="/_runtime/"]') !== null,
      }));
    });
    expect(seen).toEqual({ part: "<p>exact fragment</p>", runtime: true });
  });

  test("the render link is minted when the render gets its turn", async () => {
    const id = await publish(named, "<title>Queue</title><p>q</p>");
    const minted: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const render = async () => {
      const leave = await enterExportQueue();
      try {
        return await renderPage(named.srv.db, named.cfg, () => {
          minted.push(Date.now());
          return `${named.cfg.publicContentOrigin}/v/${mintViewToken(named.cfg, { artifactId: id, version: 1, user: "bob", epoch: 0 })}/index.html`;
        }, () => gate);
      } finally {
        leave();
      }
    };
    const all = [render(), render(), render()];
    const deadline = Date.now() + 15_000;
    while (minted.length < 2 && Date.now() < deadline) await Bun.sleep(50);
    await Bun.sleep(500);
    expect(minted.length).toBe(2); // two slots; the third has no link yet
    release();
    await Promise.all(all);
    expect(minted.length).toBe(3);
  });

  test("a response too big to hold is refused, not buffered", async () => {
    const chunk = new Uint8Array(2 ** 20);
    const stream = (mib: number) => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({ pull(c) { if (sent++ < mib) c.enqueue(chunk); else c.close(); } });
    };
    expect(await bufferedBody(new Response(stream(70)))).toBeNull();
    expect(await bufferedBody(new Response(stream(2)))).toHaveLength(2 * 2 ** 20);
    expect(await bufferedBody(new Response(null, { status: 204 }))).toHaveLength(0);
    const declared = new Response("x", { headers: { "Content-Length": String(65 * 2 ** 20) } });
    expect(await bufferedBody(declared)).toBeNull();
  });
});

describe("markdown", () => {
  test("markdown table", async () => {
    const id = await publish(
      main,
      `<title>Tables</title><h1>Numbers</h1><p>Some <strong>bold</strong> text.</p>
      <table><thead><tr><th>Name</th><th>Qty</th></tr></thead><tbody><tr><td>apple</td><td>3</td></tr><tr><td>pear</td><td>5</td></tr></tbody></table>`,
    );
    const res = await getExport(id, "format=md");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="tables-v1.md"');
    const md = await res.text();
    expect(md).toContain("# Numbers");
    expect(md).toContain("**bold**");
    expect(md).toMatch(/\| Name\s*\| Qty\s*\|\n\| -+\s*\| -+\s*\|\n\| apple\s*\| 3\s*\|\n\| pear\s*\| 5\s*\|/);
    expect(md).not.toContain("Tables"); // the <title> is not body text
  });

  test("markdown with images is a zip with media/", async () => {
    const id = await publish(
      main,
      `<title>Pictures</title><p>Look:</p><img src="pic.png" alt="a dot">
      <div style="background-image:url(bg.png);width:40px;height:40px">tile</div>
      <video src="clip.mp4" poster="poster.png"></video>
      <img src="missing.png" alt="gone">
      <a href="#top">anchor</a>`,
      {}, { "pic.png": new Blob([PNG]), "bg.png": new Blob([PNG]), "poster.png": new Blob([PNG]), "clip.mp4": new Blob([enc("not a real video")]) },
    );
    const res = await getExport(id, "format=md");
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="pictures-v1.zip"');
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const names = Object.keys(files).sort();
    expect(names).toEqual(["index.md", "media/1-pic.png", "media/2-bg.png", "media/3-poster.png", "media/4-clip.mp4"].sort());
    expect(files["media/1-pic.png"]).toEqual(PNG);
    expect(dec(files["media/4-clip.mp4"]!)).toBe("not a real video");
    const md = dec(files["index.md"]!);
    expect(md).toContain("![a dot](media/1-pic.png)");
    expect(md).toContain("![](media/2-bg.png)");
    expect(md).toContain("[![clip.mp4](media/3-poster.png)](media/4-clip.mp4)");
    expect(md).toContain("![gone](missing.png)"); // not stored: the page's own link stays
    expect(md).toContain("[anchor](#top)");
    expect(md).not.toContain("127.0.0.1"); // no view link leaks into the file
  });
});

describe("single file and bundle (domain)", () => {
  let dir: string;
  let db: Database;
  let cfg: Config;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-export-"));
    cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
    db = openDb(dir);
  });
  afterAll(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const fakeCdn = async (url: string) =>
    new Response(url.endsWith(".css") ? "body{color:#123}" : "window.cdnLoaded = '</script>';", {
      headers: { "Content-Type": url.endsWith(".css") ? "text/css" : "application/javascript" },
    });

  test("single file has no external refs", async () => {
    const { id } = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", fetcher: fakeCdn,
      page: enc(`<title>Solo</title>
        <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/x/1.2.3/x.css">
        <link rel="stylesheet" href="style.css" media="screen">
        <link rel="icon" href="icon.png">
        <link rel="preconnect" href="https://fonts.gstatic.com">
        <style>.inline { background: url('pic.png'); } </style>
        <script src="https://cdnjs.cloudflare.com/ajax/libs/x/1.2.3/x.js"></script>
        <script src="app.js"></script>
        <img src="pic.png" srcset="pic.png 1x, pic.png 2x" alt="p">
        <div style="background:url(pic.png)">styled</div>
        <video poster="pic.png" src="clip.mp4"></video>
        <a href="#end">anchor</a><a href="https://example.com/">elsewhere</a><p id=end>end</p>`),
      files: [
        { path: "style.css", data: enc('@import "more.css"; @font-face { font-family: f; src: url(font.woff2) } .b { background: url("pic.png") }') },
        { path: "more.css", data: enc(".more { color: red }") },
        { path: "app.js", data: enc('document.title = "</script><script>alert(1)"; // <!--') },
        { path: "font.woff2", data: Uint8Array.of(1, 2, 3, 4) },
        { path: "pic.png", data: PNG },
        { path: "icon.png", data: PNG },
        { path: "clip.mp4", data: enc("video") },
      ],
    });
    const html = await exportSingleFile(db, cfg, id, 1);

    // Nothing but anchors and data: URIs is left to load.
    const refs = [...html.matchAll(/\b(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)].map((m) => m[1] ?? m[2] ?? m[3]!);
    expect(refs.filter((r) => !r.startsWith("data:") && !r.startsWith("#") && !r.startsWith("https://example.com/"))).toEqual([]);
    expect(html).not.toMatch(/url\(\s*(?!(?:["']|&quot;)?data:)/);
    expect(html).not.toContain("@import");
    expect(html).not.toContain("preconnect");

    expect(html).toContain("color:#123"); // the CDN stylesheet, from the cache
    expect(html).toContain(".more { color: red }");
    expect(html).toContain("<style media=\"screen\">");
    expect(html).toContain("data:font/woff2;base64,AQIDBA==");
    expect(html).toContain(`data:image/png;base64,${Buffer.from(PNG).toString("base64")}`);
    // A closing tag in a script is escaped, in the CDN script and in ours.
    expect(html).toContain("window.cdnLoaded = '<\\/script>';");
    expect(html).toContain('document.title = "<\\/script><script>alert(1)"; // <\\!--');
    expect(html).toContain('<a href="https://example.com/">elsewhere</a>');
  });

  test("single file carries import-map modules as data: URLs, except one that imports by relative path", async () => {
    const JS = { "Content-Type": "text/javascript" };
    const CORE = "https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js";
    const ORBIT = "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/controls/OrbitControls.js";
    const LOADER = "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/L.js";
    const bodies: Record<string, string> = {
      [CORE]: "export const R = '</script><!--';",
      [ORBIT]: "import { R } from 'three'; export const O = R;",
      [LOADER]: "import './helper.js'; export const L = 1;",
      "https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/helper.js": "export const h = 1;",
    };
    const { id } = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", fetcher: async (url) => new Response(bodies[url] ?? "", { status: bodies[url] ? 200 : 404, headers: JS }),
      page: enc(`<title>Map</title><script type="importmap">${JSON.stringify({ imports: { three: CORE, orbit: ORBIT, loader: LOADER } })}</script>
        <script type="module">import 'three'; import 'orbit'; import 'loader';</script>`),
      files: [],
    });
    const html = await exportSingleFile(db, cfg, id, 1);
    const text = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(text).not.toContain("<"); // nothing in the map can end its element
    const map = JSON.parse(text) as { imports: Record<string, string>; scopes?: Record<string, Record<string, string>> };
    const decoded = (uri: string) => Buffer.from(uri.replace(/^data:text\/javascript;base64,/, ""), "base64").toString();
    expect(decoded(map.imports.three!)).toBe(bodies[CORE]!);
    expect(decoded(map.imports.orbit!)).toBe(bodies[ORBIT]!); // its bare import resolves through the same map
    expect(map.imports.loader).toMatch(/^\/_cdn\/[0-9a-f]{64}$/); // a relative import cannot resolve from a data: URL
    expect(Object.keys(map.scopes ?? {})).toEqual([map.imports.loader!]);
  });

  test("single file inlines an asset of the artifact and leaves another artifact's alone", async () => {
    const make = async () => (await createArtifact(db, cfg, { owner: "bob", author: "bob", page: enc("<title>A</title>"), files: [] })).id;
    const [mine, other] = [await make(), await make()];
    const upload = (id: string) =>
      uploadAsset(db, cfg, id, "bob", { stream: new Blob([PNG]).stream(), contentType: "image/png", filename: "dot.png" });
    const [own, foreign] = [await upload(mine), await upload(other)];
    const { version } = await publishVersion(db, cfg, mine, {
      author: "bob", baseVersion: 1, files: [],
      page: enc(`<title>A</title><img src="/_blob/${own.id}"><img src="${cfg.publicContentOrigin}/_blob/${own.id}"><img src="/_blob/${foreign.id}">`),
    });
    const html = await exportSingleFile(db, cfg, mine, version);
    expect(html.match(/data:image\/png;base64,/g)?.length).toBe(2);
    expect(html).toContain(`src="/_blob/${foreign.id}"`);
  });

  describe("images a script names", () => {
    // Opens the exported file from disk in a real Chrome, with no server anywhere.
    async function fromDisk<T>(html: string, fn: (page: Page) => Promise<T>): Promise<T> {
      const file = join(dir, `single-${crypto.randomUUID()}.html`);
      writeFileSync(file, html);
      const browser = await puppeteer.launch({ executablePath: cfg.chromePath!, headless: true });
      try {
        const page = await browser.newPage();
        await page.goto(`file://${file}`, { waitUntil: "load" });
        return await fn(page);
      } finally {
        await browser.close();
      }
    }
    const image = (path: string) => ({ path, data: PNG });

    test("every way a script sets an image resolves from the file, with no false error", async () => {
      const { id } = await createArtifact(db, cfg, {
        owner: "bob", author: "bob",
        page: enc(`<!doctype html><html lang="en"><head><link rel="stylesheet" href="s.css"><meta charset="utf-8"><title>Script images é</title></head><body>
          <div id=grid></div><template id=t><img id=cloned src="art/e.png"></template>
          <script>
          window.errors = [];
          addEventListener("error", (e) => { if (e.target.id) errors.push(e.target.id); }, true);
          const grid = document.getElementById("grid");
          grid.innerHTML = '<img id=markup loading="lazy" onerror="this.classList.add(\\'wait\\')" src="art/a.png">' +
            "<img id=missing onerror=\\"this.classList.add('wait')\\" src='art/none.png'>" +
            '<picture><source id=source srcset="art/f.png 1x"><img id=pictured src="art/none2.png" onerror="this.dataset.x=1"></picture>';
          const byProperty = new Image(); byProperty.id = "property"; byProperty.src = "./art/b.png"; grid.append(byProperty);
          const byAttribute = document.createElement("img"); byAttribute.id = "attribute"; byAttribute.setAttribute("src", "art/sub/../c.png"); grid.append(byAttribute);
          grid.insertAdjacentHTML("beforeend", '<img id=adjacent src="art/d%20e.png?v=2">');
          grid.append(document.getElementById("t").content.cloneNode(true));
          </script></body></html>`),
        files: [
          { path: "s.css", data: enc("p{color:red}") },
          ...["art/a.png", "art/b.png", "art/c.png", "art/d e.png", "art/e.png", "art/f.png"].map(image),
        ],
      });
      const html = await exportSingleFile(db, cfg, id, 1);
      const seen = await fromDisk(html, async (page) => {
        await page.evaluate(async () => {
          for (const img of Array.from(document.images)) img.loading = "eager";
          await new Promise((resolve) => setTimeout(resolve, 400));
        });
        return page.evaluate(() => ({
          title: document.title,
          lang: document.documentElement.lang,
          drawn: Array.from(document.images).filter((i) => i.naturalWidth > 0).map((i) => i.id).sort(),
          errors: (window as unknown as { errors: string[] }).errors.sort(),
          hidden: Array.from(document.querySelectorAll(".wait")).map((i) => i.id),
        }));
      });
      expect(seen.title).toBe("Script images é");
      expect(seen.lang).toBe("en");
      expect(seen.drawn).toEqual(["adjacent", "attribute", "cloned", "markup", "pictured", "property"]);
      expect(seen.errors).toEqual(["missing"]); // only the file that truly is not there
      expect(seen.hidden).toEqual(["missing"]);
    });

    test("a file name cannot break out of the table", async () => {
      const { id } = await createArtifact(db, cfg, {
        owner: "bob", author: "bob",
        page: enc(`<title>Escapes</title><script>const i = new Image(); i.id = "odd"; i.src = "x%3C/script%3E%3C!--y.png"; document.documentElement.append(i); window.after = 1;</script>`),
        files: [image("x</script><!--y.png")],
      });
      const html = await exportSingleFile(db, cfg, id, 1);
      const seen = await fromDisk(html, async (page) => {
        await page.waitForFunction(() => (document.getElementById("odd") as HTMLImageElement | null)?.complete === true);
        return page.evaluate(() => ({ after: (window as unknown as { after: number }).after, width: (document.getElementById("odd") as HTMLImageElement).naturalWidth }));
      });
      expect(seen).toEqual({ after: 1, width: 1 });
    });

    test("a page whose scripts name no image exports as before", async () => {
      // "figure img" is a selector, not the img/ folder.
      const page = `<!doctype html><html><head><title>Plain</title></head><body><img src="img/pic.png"><script>document.querySelector("figure img");</script></body></html>`;
      const { id } = await createArtifact(db, cfg, {
        owner: "bob", author: "bob", page: enc(page), files: [image("img/pic.png"), image("img/other.png")],
      });
      const uri = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;
      expect(await exportSingleFile(db, cfg, id, 1)).toBe(page.replace("img/pic.png", uri));
      const none = "<!doctype html><html><head><title>None</title></head><body><p>art png</p></body></html>";
      const scriptless = await createArtifact(db, cfg, {
        owner: "bob", author: "bob", page: enc(none), files: [image("art/a.png")],
      });
      expect(await exportSingleFile(db, cfg, scriptless.id, 1)).toBe(none);
    });

    test("a file past the budget stays out, and the export says so", async () => {
      const { id } = await createArtifact(db, cfg, {
        owner: "bob", author: "bob", page: enc('<title>Budget</title><script>const name = "art/" + 1 + ".webp";</script>'), files: [],
      });
      const version = getVersion(db, id)!;
      const parts = Object.fromEntries(["a", "b", "c", "d", "e"].map((n) => {
        const sha = n.repeat(64);
        const path = blobPath(cfg.dataDir, sha);
        mkdirSync(dirname(path), { recursive: true });
        const fd = openSync(path, "w");
        ftruncateSync(fd, 14 * 2 ** 20);
        closeSync(fd);
        return [`art/${n}.webp`, { sha, size: 14 * 2 ** 20, type: "image/webp" }];
      }));
      db.query("UPDATE versions SET manifest = ? WHERE artifact_id = ? AND n = 1").run(JSON.stringify({ ...version.manifest, ...parts }), id);
      const html = await exportSingleFile(db, cfg, id, 1);
      expect(html.match(/"art\/[a-e]\.webp","data:image\/webp;base64,/g)?.length).toBe(4); // 4 x 14 MiB fits in 64
      expect(html).toContain("1 media file was past the 64 MiB an export can hold");
    });
  });

  test("bundle round trip", async () => {
    const { id } = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", title: "Round Trip", description: "d", icon: "chart", capabilities: { downloads: true },
      page: enc('<title>Round Trip</title><p>hi</p><img src="img/pic.png">'),
      files: [{ path: "img/pic.png", data: PNG }, { path: "data/a b.json", data: enc('{"a":1}') }],
    });
    const zip = await exportBundle(db, cfg, id, 1);
    const files = unzipSync(zip);
    expect(Object.keys(files).sort()).toEqual(["data/a b.json", "folio.json", "img/pic.png", "index.html"]);
    const info = JSON.parse(dec(files["folio.json"]!));
    expect(info).toMatchObject({ title: "Round Trip", description: "d", icon: "chart", capabilities: { downloads: true }, version: 1 });
    expect(Date.parse(info.exportedAt)).not.toBeNaN();

    const copy = await importBundle(db, cfg, "alice", "agent:bot", zip);
    expect(copy.id).not.toBe(id);
    expect(getVersion(db, copy.id)!.manifest).toEqual(getVersion(db, id)!.manifest);
    const row = db.query("SELECT owner, title, description, icon FROM artifacts WHERE id = ?").get(copy.id);
    expect(row).toEqual({ owner: "alice", title: "Round Trip", description: "d", icon: "chart" });
    expect(getVersion(db, copy.id)!.capabilities).toEqual({ downloads: true });
    expect(getVersion(db, copy.id)!.author).toBe("agent:bot");
  });

  test("a version with a file named folio.json is not exported as a bundle", async () => {
    const { id } = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", page: enc("<title>Clash</title>"), files: [{ path: "folio.json", data: enc("{}") }],
    });
    await expect(exportBundle(db, cfg, id, 1)).rejects.toThrow(/named folio\.json/);
    await expect(exportBundle(db, cfg, id, 1)).rejects.toBeInstanceOf(BadBundleError);
    expect(await exportSingleFile(db, cfg, id, 1)).toContain("Clash"); // the other formats are unaffected
  });

  describe("import refuses", () => {
    const info = JSON.stringify({ title: "T", description: null, icon: null, capabilities: null, version: 1, exportedAt: new Date().toISOString() });
    const bundle = (entries: Record<string, string>, folio: string | null = info) =>
      zipSync({ ...(folio === null ? {} : { "folio.json": enc(folio) }), ...Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, enc(v)])) });

    test("a zip with no folio.json", async () => {
      await expect(importBundle(db, cfg, "bob", "bob", bundle({ "index.html": "<p>x</p>" }, null))).rejects.toBeInstanceOf(BadBundleError);
    });
    test("an invalid folio.json", async () => {
      for (const folio of ["not json", "[]", JSON.stringify({ title: 3 }), JSON.stringify({ title: "T", description: null, icon: null, capabilities: [], version: 1, exportedAt: "x" })]) {
        await expect(importBundle(db, cfg, "bob", "bob", bundle({ "index.html": "<p>x</p>" }, folio))).rejects.toBeInstanceOf(BadBundleError);
      }
    });
    test("a zip with no index.html", async () => {
      await expect(importBundle(db, cfg, "bob", "bob", bundle({ "a.txt": "x" }))).rejects.toBeInstanceOf(BadBundleError);
    });
    test("bytes that are not a zip", async () => {
      await expect(importBundle(db, cfg, "bob", "bob", enc("hello"))).rejects.toBeInstanceOf(BadBundleError);
    });
    test("a path that fails safePath", async () => {
      for (const path of ["../evil.txt", "/abs.txt", "a//b.txt", "a/./b.txt", "back\\slash.txt"]) {
        await expect(importBundle(db, cfg, "bob", "bob", bundle({ "index.html": "<p>x</p>", [path]: "x" }))).rejects.toBeInstanceOf(BadPathError);
      }
    });
    test("a file over its limit, before anything is unpacked", async () => {
      const small = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, FOLIO_LIMIT_BINARY_BYTES: "10", FOLIO_LIMIT_PAGE_BYTES: "50" });
      await expect(importBundle(db, small, "bob", "bob", bundle({ "index.html": "<p>x</p>", "big.bin": "x".repeat(100) }))).rejects.toMatchObject({ code: "file_too_large" });
      await expect(importBundle(db, small, "bob", "bob", bundle({ "index.html": "<p>".padEnd(100, "x") }))).rejects.toMatchObject({ code: "page_too_large" });
    });
    test("a bad entry after a large one is refused without unpacking the large one", async () => {
      // 200 MiB of zeros deflates to ~200 KiB; the unsafe name that follows must stop the import before it is inflated.
      const zeros = new Uint8Array(200 * 2 ** 20);
      const zip = zipSync({ "folio.json": enc(info), "index.html": enc("<p>x</p>"), "a.mp4": zeros, "../evil.txt": enc("x") });
      const before = process.memoryUsage().rss;
      await expect(importBundle(db, cfg, "bob", "bob", zip)).rejects.toBeInstanceOf(BadPathError);
      expect(process.memoryUsage().rss - before).toBeLessThan(150 * 2 ** 20);
    });
    test("capabilities Folio would refuse at a publish, before anything is stored", async () => {
      const artifacts = () => (db.query("SELECT COUNT(*) AS n FROM artifacts").get() as { n: number }).n;
      const before = artifacts();
      for (const capabilities of [{ flags: {} }, { permissions: {} }, { db: { rules: [{ path: "a", read: "comment" }] } }, { user: { scopes: ["phone"] } }]) {
        const folio = JSON.stringify({ title: "T", description: null, icon: null, capabilities, version: 1, exportedAt: new Date().toISOString() });
        await expect(importBundle(db, cfg, "bob", "bob", bundle({ "index.html": `<p>${JSON.stringify(capabilities)}</p>` }, folio))).rejects.toMatchObject({ code: "bad_capabilities" });
      }
      expect(artifacts()).toBe(before);
    });
    test("more files than a version may hold", async () => {
      const small = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, FOLIO_LIMIT_FILES_PER_VERSION: "3" });
      const four = bundle({ "index.html": "<p>x</p>", "a.txt": "1", "b.txt": "2", "c.txt": "3" });
      await expect(importBundle(db, small, "bob", "bob", four)).rejects.toMatchObject({ code: "too_many_files" });
      const three = bundle({ "index.html": "<p>x</p>", "a.txt": "1", "b.txt": "2" });
      await importBundle(db, small, "bob", "bob", three);
    });
  });
});

describe("slug", () => {
  test("lower-case ascii letters, digits and hyphens, at most 60", () => {
    expect(slug("Q3 Report: Café & Co.")).toBe("q3-report-cafe-co");
    expect(slug("  --Hello--  ")).toBe("hello");
    expect(slug("日本語")).toBe("artifact");
    expect(slug("")).toBe("artifact");
    const long = slug(`${"a".repeat(59)} b${"c".repeat(20)}`);
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long).toBe("a".repeat(59));
  });
});

describe("export routes", () => {
  test("export respects access", async () => {
    const id = await publish(main, "<title>Private</title><p>secret</p>");
    for (const format of ["pdf", "png", "md", "html", "zip"]) {
      expect(await errorCode(await getExport(id, `format=${format}`, ALICE), 404)).toBe("not_found");
    }
    expect(await errorCode(await getExport("doesNotExist000000000", "format=html", ALICE), 404)).toBe("not_found");
    // The same refusal whatever the other parameters say: nothing is learned about the artifact.
    expect(await errorCode(await getExport(id, "format=bogus", ALICE), 404)).toBe("not_found");

    const grant = await fetch(`${main.app}/api/artifacts/${id}/grants`, {
      method: "PUT", headers: { ...GATEWAY, "Content-Type": "application/json" },
      body: JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }),
    });
    expect(grant.status).toBe(200);
    const res = await getExport(id, "format=html", ALICE);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("secret");

    const anon = await fetch(exportUrl(id, "format=html"));
    expect(await errorCode(anon, 401)).toBe("unauthorized");
  });

  test("a trashed artifact is not exported", async () => {
    const id = await publish(main, "<title>Gone</title><p>x</p>");
    expect((await fetch(`${main.app}/api/artifacts/${id}`, { method: "DELETE", headers: GATEWAY })).status).toBe(200);
    expect(await errorCode(await getExport(id, "format=html"), 404)).toBe("not_found");
  });

  test("bad format, paper, version", async () => {
    const id = await publish(main, "<title>Params</title><p>x</p>");
    expect(await errorCode(await getExport(id, "format=docx"), 400)).toBe("bad_request");
    expect(await errorCode(await getExport(id, ""), 400)).toBe("bad_request");
    expect(await errorCode(await getExport(id, "format=pdf&paper=legal"), 400)).toBe("bad_request");
    expect(await errorCode(await getExport(id, "format=html&v=0"), 400)).toBe("bad_request");
    expect(await errorCode(await getExport(id, "format=html&v=7"), 404)).toBe("not_found");
  });

  test("a version is exported by number and named after it", async () => {
    const id = await publish(main, "<title>Versions</title><p>first</p>");
    const form = new FormData();
    form.set("page", "<title>Versions Two</title><p>second</p>");
    form.set("base_version", "1");
    expect((await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form })).status).toBe(200);
    const old = await getExport(id, "format=html&v=1");
    expect(old.headers.get("content-disposition")).toBe('attachment; filename="versions-two-v1.html"'); // the title is the artifact's now
    expect(await old.text()).toContain("first");
    const now = await getExport(id, "format=html");
    expect(now.headers.get("content-disposition")).toBe('attachment; filename="versions-two-v2.html"');
    expect(await now.text()).toContain("second");
  });

  test("zip export imports through the API as the viewer's own", async () => {
    const id = await publish(main, "<title>Carry</title><p>over</p>", { description: "d" }, { "data.json": '{"k":1}' });
    const zip = await (await getExport(id, "format=zip")).arrayBuffer();
    const post = (headers: Record<string, string>, body: BodyInit = zip) =>
      fetch(`${main.app}/api/artifacts/import`, { method: "POST", headers: { "Content-Type": "application/zip", ...headers }, body });

    const res = await post(ALICE);
    expect(res.status).toBe(201);
    const made = (await res.json()) as { id: string; version: number; url: string };
    expect(made.url).toBe(`${main.cfg.publicAppOrigin}/a/${made.id}`);
    const shown = await (await fetch(`${main.app}/api/artifacts/${made.id}`, { headers: ALICE })).json() as any;
    expect(shown.artifact).toMatchObject({ owner: "alice", title: "Carry", description: "d" });
    expect(shown.level).toBe("owner");
    expect(await errorCode(await fetch(`${main.app}/api/artifacts/${made.id}`, { headers: { ...GATEWAY } }), 404)).toBe("not_found");

    expect(await errorCode(await post({ ...ALICE, "Content-Type": "text/plain" }), 400)).toBe("bad_request");
    expect(await errorCode(await post(ALICE, enc("not a zip")), 400)).toBe("bad_bundle");
    const badCaps = { ...unzipSync(new Uint8Array(zip)) };
    badCaps["folio.json"] = enc(JSON.stringify({ ...JSON.parse(dec(badCaps["folio.json"]!)), capabilities: { db: { rules: "everyone" } } }));
    const mine = async () => ((await (await fetch(`${main.app}/api/artifacts?scope=mine`, { headers: ALICE })).json()) as { items: unknown[] }).items.length;
    const had = await mine();
    expect(await errorCode(await post(ALICE, zipSync(badCaps)), 400)).toBe("bad_capabilities");
    expect(await mine()).toBe(had);
    expect(await errorCode(await post({ ...ALICE, "Sec-Fetch-Site": "cross-site" }), 403)).toBe("cross_site");
    expect(await errorCode(await fetch(`${main.app}/api/artifacts/import`, { method: "POST", headers: { "Content-Type": "application/zip" }, body: zip }), 401)).toBe("unauthorized");
    expect((await fetch(`${main.app}/api/artifacts/import`, { headers: ALICE })).status).toBe(405);
  });
});

describe("export under a hostile or heavy page", () => {
  test("a srcdoc child frame sends no webrtc packets under the real renderer", async () => {
    let packets = 0;
    const udp = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0, socket: { data: () => void packets++ } });
    const child = `<script>(async () => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.port}" }] });
      pc.createDataChannel("x");
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise((r) => setTimeout(r, 800));
      parent.postMessage("offer-made", "*");
    })().catch((e) => parent.postMessage("failed " + e.name, "*"));<\/script>`;
    const page = `<title>Srcdoc</title><p id="out">waiting</p>
      <iframe srcdoc="${child.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></iframe>
      <script>
      // Requests keep the render waiting (it settles on 500 ms of quiet) while the child's ICE runs.
      const busy = setInterval(() => fetch(location.href, { method: "HEAD" }).catch(() => {}), 150);
      addEventListener("message", (e) => {
        clearInterval(busy);
        document.getElementById("out").textContent = "child said " + e.data;
        dispatchEvent(new Event("folio:ready"));
      });</script>`;
    const web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page, { headers: { "Content-Type": "text/html" } }) });
    try {
      // The control: the same page in a Chrome without the flags does send packets.
      const plain = await puppeteer.launch({ executablePath: main.cfg.chromePath!, headless: true });
      try {
        await (await plain.newPage()).goto(`http://127.0.0.1:${web.port}/`);
        await Bun.sleep(1500);
      } finally {
        await plain.close();
      }
      expect(packets).toBeGreaterThan(0);

      packets = 0;
      const id = await publish(named, page);
      const res = await getExport(id, "format=md", GATEWAY, named);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("child said offer-made"); // the child really ran
      await Bun.sleep(500);
      expect(packets).toBe(0);
    } finally {
      await web.stop(true);
      udp.close();
    }
  });

  test("alert() in a loop fails cleanly and never holds a render slot", async () => {
    const id = await publish(main, "<title>Alerts</title><p>x</p><script>for (;;) alert('again');</script>");
    const plain = await publish(main, "<title>Plain</title><p>plain page</p>");
    const started = Date.now();
    const hung = [getExport(id, "format=pdf"), getExport(id, "format=png")];
    await Bun.sleep(300);
    const queued = await getExport(plain, "format=pdf"); // both slots are taken until the two above give up
    expect(queued.status).toBe(200);
    for (const res of await Promise.all(hung)) expect(await errorCode(res, 502)).toBe("render_failed");
    expect(Date.now() - started).toBeLessThan(45_000);
    expect((await getExport(plain, "format=png")).status).toBe(200);
  }, 70_000);

  test("a single alert() is dismissed and the page still exports", async () => {
    const id = await publish(main, "<title>One alert</title><script>alert('hello');</script><p>after the alert</p>");
    const started = Date.now();
    const res = await getExport(id, "format=md");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("after the alert");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("a video with no poster prints the poster stored for its asset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "folio-poster-"));
    try {
      const mp4 = join(dir, "red.mp4");
      const made = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x240:d=1", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-movflags", "+faststart", mp4]);
      expect(await made.exited).toBe(0);
      const id = await publish(named, "<title>Clip</title><p>v1</p>");
      const up = await fetch(`${named.app}/api/artifacts/${id}/assets`, {
        method: "POST", headers: { ...GATEWAY, "Content-Type": "video/mp4", "X-Filename": "red.mp4" }, body: Bun.file(mp4),
      });
      expect(up.status).toBe(201);
      const { url, posterUrl } = (await up.json()) as { url: string; posterUrl: string };
      expect(posterUrl).not.toBeNull();
      const form = new FormData();
      form.set("page", `<title>Clip</title><style>body{margin:0;background:#fff}video{position:absolute;left:0;top:0;width:320px;height:240px}</style><video src="${url}"></video>`);
      form.set("base_version", "1");
      expect((await fetch(`${named.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form })).status).toBe(200);

      const png = join(dir, "out.png");
      await Bun.write(png, await (await getExport(id, "format=png&v=2", GATEWAY, named)).arrayBuffer());
      const crop = Bun.spawn(["ffmpeg", "-nostdin", "-v", "error", "-i", png, "-vf", "crop=1:1:160:120", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { stdout: "pipe" });
      const [r, g, b] = new Uint8Array(await new Response(crop.stdout).arrayBuffer());
      expect(r!).toBeGreaterThan(200);
      expect(g!).toBeLessThan(60);
      expect(b!).toBeLessThan(60);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("large media", () => {
    const GiB = 2 ** 30;
    // A row and a sparse blob: gigabytes on paper, no disk or memory in fact.
    function bigAsset(on: Running, artifactId: string, size: number, n: string): string {
      const sha = n.repeat(64);
      const assetId = n.repeat(32);
      const path = blobPath(on.cfg.dataDir, sha);
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, "w");
      ftruncateSync(fd, size);
      closeSync(fd);
      on.srv.db.query(
        "INSERT INTO assets (id, artifact_id, sha, content_type, size, uploader, filename, created_at) VALUES (?, ?, ?, 'video/mp4', ?, 'bob', 'big.mp4', 'x')",
      ).run(assetId, artifactId, sha, size);
      return `${on.cfg.publicContentOrigin}/_blob/${assetId}`;
    }
    const pageWith = async (html: string) => {
      const id = await publish(main, "<title>Big</title><p>v1</p>");
      return { id, html };
    };
    const republish = async (id: string, html: string) => {
      const form = new FormData();
      form.set("page", html);
      form.set("base_version", "1");
      expect((await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form })).status).toBe(200);
    };

    test("markdown and single-file leave a video over the limit as a link, unread", async () => {
      const { id } = await pageWith("");
      const url = bigAsset(main, id, 3 * GiB, "c");
      await republish(id, `<title>Big</title><p>text stays</p><video src="${url}" title="clip"></video><video><source src="${url}"></video>`);
      const before = process.memoryUsage().rss;
      const md = await getExport(id, "format=md&v=2");
      expect(md.status).toBe(200);
      expect(md.headers.get("content-type")).toContain("text/markdown"); // nothing was packed, so no zip
      const text = await md.text();
      expect(text).toContain(`[clip](${url})`);
      expect(text).not.toContain("]()");
      expect(text).toContain("past the 64 MiB an export can hold");
      const html = await getExport(id, "format=html&v=2");
      expect(html.status).toBe(200);
      expect(await html.text()).toContain(`src="${url}"`);
      expect(process.memoryUsage().rss - before).toBeLessThan(GiB / 2);
    });

    test("the total an export reads is capped", async () => {
      const { id } = await pageWith("");
      const urls = ["1", "2", "3"].map((n) => bigAsset(main, id, 30 * 2 ** 20, n));
      const version = getVersion(main.srv.db, id)!;
      const reader = exportReader(main.srv.db, main.cfg, id, version);
      const got = [];
      for (const url of urls) got.push(await reader.read(url, `${main.cfg.publicContentOrigin}/v/-/index.html`));
      expect(got.filter(Boolean).length).toBe(2); // 2 x 30 MiB fits in 64 MiB, a third does not
      expect(reader.skipped()).toBe(1);
    });

    test("a zip of a version over the total is refused, unread", async () => {
      const id = await publish(main, "<title>Zip total</title><p>x</p>");
      const version = getVersion(main.srv.db, id)!;
      const parts = Object.fromEntries(["a", "b", "c"].map((n) => [`${n}.mp4`, { sha: n.repeat(64), size: 30 * 2 ** 20, type: "video/mp4" }]));
      main.srv.db.query("UPDATE versions SET manifest = ? WHERE artifact_id = ? AND n = 1").run(JSON.stringify({ ...version.manifest, ...parts }), id);
      expect(await errorCode(await getExport(id, "format=zip"), 400)).toBe("bad_bundle");
    });

    test("html, zip and markdown wait for the same two slots as a render", async () => {
      const id = await publish(main, "<title>Queued</title><p>queued</p>");
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const entered: string[] = [];
      const holders = [1, 2].map(async (n) => {
        const leave = await enterExportQueue();
        entered.push(`holder${n}`);
        await gate;
        leave();
      });
      const done: string[] = [];
      const waiting = ["html", "zip", "md", "png"].map((format) =>
        getExport(id, `format=${format}`).then(async (res) => {
          expect(res.status).toBe(200);
          await res.arrayBuffer();
          done.push(format);
        }));
      await Bun.sleep(700);
      expect(entered).toEqual(["holder1", "holder2"]);
      expect(done).toEqual([]); // nothing ran past the two held slots
      open();
      await Promise.all([...holders, ...waiting]);
      expect(done.sort()).toEqual(["html", "md", "png", "zip"]);
    });

    const rawGet = (id: string, query: string, on: Running = main) => {
      const socket = connect(on.srv.app.port!, "127.0.0.1", () =>
        socket.write(`GET /api/artifacts/${id}/export?${query} HTTP/1.1\r\nHost: x\r\nFolio-Gateway-Key: gw-key\r\nRemote-User: bob\r\n\r\n`));
      socket.on("error", () => undefined);
      return socket;
    };
    const holdBothSlots = async () => {
      const leaves = [await enterExportQueue(), await enterExportQueue()];
      return () => leaves.forEach((leave) => leave());
    };

    test("a client that hangs up while queued leaves the queue without rendering", async () => {
      const id = await publish(main, "<title>Gone</title><p>gone</p>");
      const free = await holdBothSlots();
      try {
        const sockets = Array.from({ length: MAX_QUEUED_EXPORTS }, () => rawGet(id, "format=html"));
        await Bun.sleep(400);
        const full = await getExport(id, "format=html");
        expect(await errorCode(full, 503)).toBe("busy");
        for (const socket of sockets) socket.destroy();
        await Bun.sleep(300);
        // Their places are free again: this one waits instead of being refused.
        const next = getExport(id, "format=html");
        await Bun.sleep(200);
        free();
        const res = await next;
        expect(res.status).toBe(200);
        await res.arrayBuffer();
      } finally {
        free();
      }
    });

    test("the queue refuses past its length, and an abort leaves it", async () => {
      const free = await holdBothSlots();
      const outcome = (entered: Promise<() => void>) => entered.then(() => "entered", (err: unknown) => err);
      const aborts = Array.from({ length: MAX_QUEUED_EXPORTS }, () => new AbortController());
      const queued = aborts.map((a) => outcome(enterExportQueue(a.signal)));
      expect(await outcome(enterExportQueue())).toBeInstanceOf(ExportBusyError);
      aborts[0]!.abort();
      expect(await queued[0]!).toBeInstanceOf(ClientGoneError);
      const again = new AbortController();
      const taken = outcome(enterExportQueue(again.signal)); // the freed place
      for (const a of [...aborts.slice(1), again]) a.abort();
      for (const result of await Promise.all([...queued.slice(1), taken])) expect(result).toBeInstanceOf(ClientGoneError);
      const gone = new AbortController();
      gone.abort();
      expect(await outcome(enterExportQueue(gone.signal))).toBeInstanceOf(ClientGoneError);
      free();
    });

    test("a client that never reads holds no slot", async () => {
      const id = await publish(main, `<title>Stalled</title><p>${"long text ".repeat(600_000)}</p>`);
      const stalled = Array.from({ length: 4 }, () => rawGet(id, "format=html"));
      for (const socket of stalled) socket.pause();
      try {
        await Bun.sleep(1_000);
        const after = await Promise.race([getExport(id, "format=html"), Bun.sleep(10_000).then(() => null)]);
        expect(after?.status).toBe(200);
        expect((await after!.arrayBuffer()).byteLength).toBeGreaterThan(6_000_000);
      } finally {
        for (const socket of stalled) socket.destroy();
      }
    });

    test("a client that hangs up mid-download costs nothing", async () => {
      const id = await publish(main, `<title>Hang up</title><p>${"long text ".repeat(600_000)}</p>`);
      const hangUp = () => new Promise<void>((resolve) => {
        const socket = rawGet(id, "format=html");
        socket.once("data", () => {
          socket.destroy();
          resolve();
        });
      });
      await Promise.all([hangUp(), hangUp(), hangUp()]);
      const after = await Promise.race([getExport(id, "format=html"), Bun.sleep(10_000).then(() => null)]);
      expect(after?.status).toBe(200);
      await after!.arrayBuffer();
    });

    test("a finished export is a private file, deleted after the delay", async () => {
      const dir = await mkdtemp(join(tmpdir(), "folio-spool-"));
      try {
        const file = await spoolExport(dir, "café export", { keepMs: 150 });
        expect(await file.text()).toBe("café export");
        expect(statSync(file.name!).mode & 0o777).toBe(0o600);
        expect(file.name!.startsWith(join(dir, "tmp"))).toBe(true);
        await Bun.sleep(300);
        expect(existsSync(file.name!)).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("a file waiting for deletion does not keep the export in memory", async () => {
      const dir = await mkdtemp(join(tmpdir(), "folio-spool-"));
      try {
        const spoolAndForget = async () => {
          const body = new Uint8Array(2 ** 20);
          await spoolExport(dir, body, { keepMs: 60_000 });
          return new WeakRef(body);
        };
        const body = await spoolAndForget();
        for (let i = 0; i < 20 && body.deref() !== undefined; i++) {
          Bun.gc(true);
          await Bun.sleep(10);
        }
        expect(body.deref()).toBeUndefined();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("export files have a total cap, and the bytes come back when they are deleted", async () => {
      const dir = await mkdtemp(join(tmpdir(), "folio-spool-"));
      try {
        const base = spooledBytes();
        const limits = { maxBytes: base + 15, keepMs: 150 };
        await spoolExport(dir, new Uint8Array(10), limits);
        await expect(spoolExport(dir, new Uint8Array(10), limits)).rejects.toBeInstanceOf(ExportBusyError);
        expect(readdirSync(join(dir, "tmp")).length).toBe(1); // the refused one wrote nothing
        await Bun.sleep(300);
        expect(spooledBytes()).toBe(base);
        await spoolExport(dir, new Uint8Array(10), limits);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("a startup sweep removes export files of any age and leaves a young upload", async () => {
      const dir = await mkdtemp(join(tmpdir(), "folio-spool-"));
      try {
        const file = await spoolExport(dir, "left behind", { keepMs: 60_000 });
        const upload = join(dir, "tmp", "blob-young");
        writeFileSync(upload, "x");
        const old = join(dir, "tmp", "blob-old");
        writeFileSync(old, "x");
        utimesSync(old, new Date(0), new Date(0));
        expect(sweepTmp(dir, new Date(), 3_600_000, isExportFile)).toBe(2);
        expect(existsSync(file.name!)).toBe(false);
        expect(existsSync(upload)).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("a zip of a version holding a file over the limit is refused, unread", async () => {
      const id = await publish(main, "<title>Zip</title><p>x</p>");
      const version = getVersion(main.srv.db, id)!;
      const sha = "d".repeat(64);
      const path = blobPath(main.cfg.dataDir, sha);
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, "w");
      ftruncateSync(fd, 3 * GiB);
      closeSync(fd);
      const manifest = { ...version.manifest, "clip.mp4": { sha, size: 3 * GiB, type: "video/mp4" } };
      main.srv.db.query("UPDATE versions SET manifest = ? WHERE artifact_id = ? AND n = 1").run(JSON.stringify(manifest), id);
      const res = await getExport(id, "format=zip");
      expect(await errorCode(res, 400)).toBe("bad_bundle");
    });
  });
});

describe("the export browser when idle", () => {
  const IDLE_MS = 300;
  let quick: Running;
  let id: string;

  beforeAll(async () => {
    await closeRenderer();
    quick = await start({ FOLIO_EXPORT_BROWSER_IDLE_MS: String(IDLE_MS) });
    id = await publish(quick, "<title>Idle</title><p>idle</p>");
  });
  afterAll(async () => {
    await closeRenderer();
    await stop(quick);
  });

  const link = () => `${quick.cfg.publicContentOrigin}/v/${mintViewToken(quick.cfg, { artifactId: id, version: 1, user: "bob", epoch: 0 })}/index.html`;
  // The profile directory is on every process of that Chrome, helpers included.
  const chrome = () => renderPage(quick.srv.db, quick.cfg, link(), async (page) => {
    const child = page.browser().process()!;
    return { pid: child.pid!, profile: child.spawnargs.find((a) => a.startsWith("--user-data-dir="))! };
  });
  const processes = (profile: string) =>
    new TextDecoder().decode(Bun.spawnSync(["ps", "-eo", "args"]).stdout).split("\n").filter((line) => line.includes(profile)).length;
  async function gone(profile: string, withinMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + withinMs;
    while (processes(profile) > 0 && Date.now() < deadline) await Bun.sleep(50);
    return processes(profile) === 0;
  }

  test("every Chrome process exits after the idle time, and the next export starts a new one", async () => {
    const first = await chrome();
    expect(processes(first.profile)).toBeGreaterThan(0);
    expect(await gone(first.profile)).toBe(true);
    const res = await getExport(id, "format=png", GATEWAY, quick);
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect((await chrome()).pid).not.toBe(first.pid);
  });

  test("a render in progress is never closed under itself", async () => {
    const title = await renderPage(quick.srv.db, quick.cfg, link(), async (page) => {
      await Bun.sleep(IDLE_MS * 4);
      return page.title();
    });
    expect(title).toBe("Idle");
  });

  test("an export in the queue keeps the browser open", async () => {
    const { profile } = await chrome();
    const leave = await enterExportQueue();
    try {
      await Bun.sleep(IDLE_MS * 3);
      expect(processes(profile)).toBeGreaterThan(0);
    } finally {
      leave();
    }
    expect(await gone(profile)).toBe(true);
  });

  test("renders across the moment of closing all succeed", async () => {
    for (let round = 0; round < 3; round++) {
      await chrome();
      const results = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
        await Bun.sleep(IDLE_MS - 60 + i * 15);
        return renderPage(quick.srv.db, quick.cfg, link(), (page) => page.title());
      }));
      expect(results).toEqual(Array(12).fill("Idle"));
    }
  });

  test("stopping clears the timer and leaves no Chrome", async () => {
    const { profile } = await chrome();
    await closeRenderer();
    expect(processes(profile)).toBe(0);
    await Bun.sleep(IDLE_MS * 2); // a timer left behind would have nothing to close and must not throw
    expect(await renderPage(quick.srv.db, quick.cfg, link(), (page) => page.title())).toBe("Idle");
  });
});

describe("the server process", () => {
  const stopAfterExport = async (signal: "SIGTERM" | "SIGINT") => {
    const dir = await mkdtemp(join(tmpdir(), "folio-stop-"));
    const reserve = () => {
      const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const { port } = s;
      s.stop(true);
      return port;
    };
    const [appPort, contentPort] = [reserve(), reserve()];
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "server.ts")], {
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir,
        FOLIO_APP_PORT: String(appPort), FOLIO_CONTENT_PORT: String(contentPort),
        FOLIO_PUBLIC_APP_ORIGIN: `http://127.0.0.1:${appPort}`, FOLIO_PUBLIC_CONTENT_ORIGIN: `http://127.0.0.1:${contentPort}`,
        FOLIO_UPDATE_URL: OFFLINE_UPDATE_URL,
      },
      stdout: "ignore", stderr: "ignore",
    });
    try {
      const app = `http://127.0.0.1:${appPort}`;
      for (let i = 0; i < 100; i++) {
        if (await fetch(`${app}/healthz`).then((r) => r.ok, () => false)) break;
        await Bun.sleep(50);
      }
      const form = new FormData();
      form.set("page", "<title>Stop</title><p>x</p>");
      const { id } = (await (await fetch(`${app}/api/artifacts`, { method: "POST", headers: GATEWAY, body: form })).json()) as { id: string };
      expect((await fetch(`${app}/api/artifacts/${id}/export?format=pdf`, { headers: GATEWAY })).status).toBe(200);
      const children = readFileSync(`/proc/${proc.pid}/task/${proc.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
      expect(children.length).toBeGreaterThan(0); // Chrome is up

      const sent = Date.now();
      proc.kill(signal);
      const code = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "still running")]);
      expect(code).toBe(0);
      expect(Date.now() - sent).toBeLessThan(5_000);
      const deadline = Date.now() + 3_000;
      const alive = () => children.filter((pid) => {
        try {
          return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
        } catch {
          return false;
        }
      });
      while (alive().length > 0 && Date.now() < deadline) await Bun.sleep(50);
      expect(alive()).toEqual([]);
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
      await rm(dir, { recursive: true, force: true });
    }
  };

  test("SIGTERM after an export stops at once, with Chrome closed", () => stopAfterExport("SIGTERM"));
  test("SIGINT does the same", () => stopAfterExport("SIGINT"));

  test("the body limit admits a video of exactly 4 GiB plus its framing, and nothing more", async () => {
    const answer = (length: number) => new Promise<string>((resolve) => {
      const socket = connect(main.srv.app.port!, "127.0.0.1", () => socket.write(`POST /healthz HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\n\r\nabc`));
      socket.once("data", (d) => {
        resolve(d.toString().split("\r\n")[0]!);
        socket.destroy();
      });
    });
    const limit = 2 ** 32 + 64 * 2 ** 20;
    expect(await answer(2 ** 32)).not.toContain("413");
    expect(await answer(limit)).not.toContain("413");
    expect(await answer(limit + 1)).toContain("413");
  });
});

describe("exports run pages with their live data", () => {
  const BOB: Viewer = { kind: "user", name: "bob", groups: [] };
  const DB = { db: {} };

  // Seeds as an agent does: `folio data` against the running server, the same route a page's write takes.
  async function seed(on: Running, id: string, path: string, body: unknown): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "folio-seed-"));
    try {
      writeFileSync(join(dir, "cli.json"), JSON.stringify({ server: on.app, token: createAgentToken(on.srv.db, `seed-${Date.now()}`, "bob") }));
      const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli/folio.ts"), "data", id, "set", path, JSON.stringify(body)], {
        cwd: dir, stdout: "pipe", stderr: "pipe", env: cliEnv(dir),
      });
      const err = await new Response(proc.stderr).text();
      expect({ code: await proc.exited, err }).toEqual({ code: 0, err: "" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const pdfText = async (on: Running, id: string, query = "format=pdf"): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "folio-live-"));
    try {
      const file = join(dir, "p.pdf");
      const res = await getExport(id, query, GATEWAY, on);
      expect(res.status).toBe(200);
      await Bun.write(file, await res.arrayBuffer());
      return Bun.spawnSync(["pdftotext", file, "-"]).stdout.toString();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  const scopeLink = (on: Running, id: string, version = 1) =>
    `${on.cfg.publicContentOrigin}/v/${mintViewToken(on.cfg, { artifactId: id, version, user: "bob", epoch: accessEpoch(on.srv.db, id) })}/index.html`;
  const rows = async (on: Running, id: string, collection: string): Promise<unknown[]> => {
    const out = await dispatch(on.srv.db, on.cfg, BOB, id, 1, { cap: "db", method: "query", args: [{ path: collection }] }, { readOnly: false });
    return out as unknown[];
  };

  test("pdf shows db rows", async () => {
    const id = await publish(main, `<title>Tasks</title><ul id="list"></ul><script>
      window.claude.use("db").then(async (db) => {
        const snap = await db.collection("tasks").orderBy("n").get();
        document.getElementById("list").innerHTML = snap.docs.map((d) => "<li>" + d.data().title + "</li>").join("");
      });
    </script>`, { capabilities: JSON.stringify(DB) });
    await seed(main, id, "tasks/a", { n: 1, title: "WRITEDOCS" });
    await seed(main, id, "tasks/b", { n: 2, title: "SHIPBUILD" });
    await seed(main, id, "tasks/c", { n: 3, title: "CALLBOB" });
    const text = await pdfText(main, id);
    for (const title of ["WRITEDOCS", "SHIPBUILD", "CALLBOB"]) expect(text).toContain(title);
  });

  test("onSnapshot delivers its first snapshot and the export finishes", async () => {
    const id = await publish(main, `<title>Live</title><p id="out">waiting</p><script>
      window.claude.use("db").then((db) => {
        db.collection("tasks").onSnapshot((snap) => { document.getElementById("out").textContent = "SNAP" + snap.size; }, (e) => { document.getElementById("out").textContent = "ERR" + e.code; });
      });
    </script>`, { capabilities: JSON.stringify(DB) });
    await seed(main, id, "tasks/a", { n: 1 });
    await seed(main, id, "tasks/b", { n: 2 });
    const started = Date.now();
    expect(await pdfText(main, id)).toContain("SNAP2");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("export cannot write", async () => {
    const id = await publish(main, `<title>Writer</title><p id="out">pending</p><script>
      window.claude.use("db").then(async (db) => {
        let said = "none";
        try { await db.doc("tasks/new").set({ title: "FROMEXPORT" }); said = "wrote"; } catch (e) { said = e.code; }
        document.getElementById("out").textContent = "RESULT-" + said;
      });
    </script>`, { capabilities: JSON.stringify(DB) });
    await seed(main, id, "tasks/old", { title: "KEPT" });
    expect(await pdfText(main, id)).toContain("RESULT-not_granted");
    expect(await rows(main, id, "tasks")).toEqual([{ id: "old", data: { title: "KEPT" } }]);
  });

  test("publish in an export rejects not_granted", async () => {
    const id = await publish(main, `<title>Publisher</title><p id="out">pending</p><script>
      window.claude.use("artifact").then(async (artifact) => {
        let said = "none";
        try { await artifact.publish("<p>replaced</p>"); said = "published"; } catch (e) { said = e.code; }
        document.getElementById("out").textContent = "RESULT-" + said;
      });
    </script>`, { capabilities: JSON.stringify({ artifact: {} }) });
    expect(await pdfText(main, id)).toContain("RESULT-not_granted");
    const meta = await (await fetch(`${main.app}/api/artifacts/${id}`, { headers: GATEWAY })).json() as { artifact: { currentVersion: number } };
    expect(meta.artifact.currentVersion).toBe(1);
  });

  test("assets.upload in an export rejects not_granted, and list still reads", async () => {
    const id = await publish(main, `<title>Uploader</title><p id="out">pending</p><script>
      window.claude.use("assets").then(async (assets) => {
        let said = "none";
        try { await assets.upload(new Blob(["x"], { type: "text/plain" })); said = "uploaded"; } catch (e) { said = e.code; }
        const listed = await assets.list();
        document.getElementById("out").textContent = "RESULT-" + said + "-LISTED" + listed.assets.length;
      });
    </script>`, { capabilities: JSON.stringify({ assets: {} }) });
    expect(await pdfText(main, id)).toContain("RESULT-not_granted-LISTED0");
  });

  test("the viewer's local storage is shown, and an export's writes to it are refused, said once, and not kept", async () => {
    // The page keeps the runtime's warnings where the PDF can show them: a write that never reached the binding says nothing.
    const id = await publish(main, `<title>Store</title><p id="seen"></p><p id="warned"></p><script>
      const warned = [];
      console.warn = (...a) => { warned.push(a.join(" ")); document.getElementById("warned").textContent = "WARNED" + warned.length + ":" + warned[0]; };
      document.getElementById("seen").textContent = "SEEN-" + localStorage.getItem("seed");
      localStorage.setItem("seed", "CHANGED"); localStorage.setItem("extra", "1");
      setTimeout(() => localStorage.setItem("more", "2"), 700);
    </script>`);
    applyStorageOps(main.srv.db, "bob", id, "local", null, [["set", "seed", "FROMBOB"]]);
    const text = await pdfText(main, id);
    expect(text).toContain("SEEN-FROMBOB");
    expect(text).toContain("WARNED1:folio: localStorage is not saved: this is a read-only copy of the page");
    expect(readStorage(main.srv.db, "bob", id, null).local).toEqual({ seed: "FROMBOB" });
  });

  test("page without the runtime calls still exports at the old speed", async () => {
    const id = await publish(main, `<title>Plain</title><div id="root">Loading</div><script>
      setTimeout(() => { document.getElementById("root").textContent = "PLAINDRAWN"; }, 500);
    </script>`);
    const started = Date.now();
    expect(await pdfText(main, id)).toContain("PLAINDRAWN");
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  test("an init the export could not answer is said once, and the page still gets null namespaces", async () => {
    // A binding of the test's own that fails, in a Chrome watched from the first byte: the warning is the runtime's.
    const id = await publish(main, `<title>Broken</title><script>window.claude.use("db").then((ns) => { document.title = ns === null ? "NULLDB" : "GOTDB"; });</script>`,
      { capabilities: JSON.stringify(DB) });
    const browser = await puppeteer.launch({ executablePath: main.cfg.chromePath!, headless: true });
    try {
      const page = await browser.newPage();
      const said: string[] = [];
      page.on("console", (msg) => { if (msg.type() === "warn") said.push(msg.text()); });
      await page.exposeFunction("__folioExportCall", () => ({ ok: false, error: { code: "upstream_error", message: "broken" } }));
      await page.goto(scopeLink(main, id), { waitUntil: "load" });
      await page.waitForFunction(() => document.title === "NULLDB", { timeout: 5_000 });
      await Bun.sleep(300);
      expect(said.filter((m) => m.includes("could not start the page's capabilities"))).toEqual([
        "folio: this export could not start the page's capabilities (upstream_error)",
      ]);
    } finally {
      await browser.close();
    }
  });

  describe("the binding is scoped to the export", () => {
    const callOf = (page: Page, cap: string, method: string, args: unknown[]) =>
      page.evaluate(
        (cap, method, args) => (window as unknown as { __folioExportCall: (...a: unknown[]) => Promise<unknown> }).__folioExportCall(cap, method, args),
        cap, method, args,
      );
    const live = (id: string, version: number) => ({ artifactId: id, version, viewer: BOB });

    test("it answers for the one artifact and version, whatever the page names", async () => {
      const other = await publish(main, "<title>Other</title>", { capabilities: JSON.stringify(DB) });
      await seed(main, other, "tasks/secret", { title: "OTHERS" });
      const mine = await publish(main, "<title>Mine</title>", { capabilities: JSON.stringify(DB) });
      await seed(main, mine, "tasks/mine", { title: "MINE" });
      const seen = await renderPage(main.srv.db, main.cfg, scopeLink(main, mine), async (page) => ({
        init: await callOf(page, "runtime", "init", []),
        initFor: await callOf(page, "runtime", "init", [other, 9]),
        mine: await callOf(page, "db", "get", [{ path: "tasks/mine" }]),
        theirs: await callOf(page, "db", "get", [{ path: "tasks/secret" }]),
        named: await callOf(page, "db", "get", [{ path: "tasks/secret", artifactId: other, v: 1 }]),
      }), live(mine, 1));
      expect(seen.init).toEqual({ ok: true, value: { artifactId: mine, version: 1, serve: expect.any(Array), publish: false } });
      expect(seen.initFor).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
      expect(seen.mine).toEqual({ ok: true, value: { id: "mine", exists: true, data: { title: "MINE" } } });
      expect(seen.theirs).toEqual({ ok: true, value: { id: "secret", exists: false } });
      expect(seen.named).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
    });

    test("a version that does not declare db is not served, though a later one does", async () => {
      const id = await publish(main, "<title>V1</title>");
      const form = new FormData();
      form.set("page", "<title>V2</title>");
      form.set("base_version", "1");
      form.set("capabilities", JSON.stringify(DB));
      expect((await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form })).status).toBe(200);
      const answer = await renderPage(main.srv.db, main.cfg, scopeLink(main, id, 1), (page) => callOf(page, "db", "get", [{ path: "tasks/x" }]), live(id, 1));
      expect(answer).toMatchObject({ ok: false, error: { code: "unavailable" } });
    });

    test("malformed calls are refused in the page's own terms", async () => {
      const id = await publish(main, "<title>Bad</title>", { capabilities: JSON.stringify(DB) });
      const seen = await renderPage(main.srv.db, main.cfg, scopeLink(main, id), async (page) => ({
        noArgs: await page.evaluate(() => (window as unknown as { __folioExportCall: (...a: unknown[]) => Promise<unknown> }).__folioExportCall("db", "get")),
        badCap: await callOf(page, "nothing", "x", []),
      }), live(id, 1));
      expect(seen.noArgs).toMatchObject({ ok: false, error: { code: "invalid_argument" } });
      expect(seen.badCap).toMatchObject({ ok: false, error: { code: "unavailable" } });
    });

    test("without a scope there is no binding, and the page runs as a top-level copy", async () => {
      const id = await publish(main, "<title>Plain</title>");
      const kind = await renderPage(main.srv.db, main.cfg, scopeLink(main, id), (page) => page.evaluate(() => typeof (window as unknown as { __folioExportCall?: unknown }).__folioExportCall));
      expect(kind).toBe("undefined");
    });
  });
});
