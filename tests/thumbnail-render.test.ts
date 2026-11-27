import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { loadConfig, type Config } from "../src/config";
import { createArtifact, publishVersion } from "../src/domain/artifacts";
import { assetUrl, uploadAsset } from "../src/domain/assets";
import { THUMB_HEIGHT, THUMB_WIDTH } from "../src/domain/thumbnails";
import { RenderFailedError, closeRenderer, rendererAvailable } from "../src/export/render";
import { makeThumbnail } from "../src/export/thumbnail";
import { openDb } from "../src/store/db";

setDefaultTimeout(40_000); // a browser launch, and the hung page runs out the capture deadline

const enc = (s: string) => new TextEncoder().encode(s);

let dir: string;
let db: Database;
let cfg: Config;
let big: Uint8Array; // 1600 x 900
let small: Uint8Array; // 200 x 60

// A picture drawn by Chrome itself, so no binary fixture is kept.
async function png(width: number, height: number, colour: string): Promise<Uint8Array> {
  const browser = await puppeteer.launch({ executablePath: cfg.chromePath!, headless: true });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width, height });
    await page.setContent(`<body style="margin:0"><div style="width:${width}px;height:${height}px;background:${colour}"></div></body>`);
    return await page.screenshot({ type: "png" });
  } finally {
    await browser.close();
  }
}

// The size Chrome reads from a WebP.
async function webpSize(bytes: Uint8Array): Promise<{ w: number; h: number }> {
  const browser = await puppeteer.launch({ executablePath: cfg.chromePath!, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<img id="i" src="data:image/webp;base64,${Buffer.from(bytes).toString("base64")}">`);
    await page.waitForFunction(() => (document.getElementById("i") as HTMLImageElement).complete);
    return await page.evaluate(() => {
      const img = document.getElementById("i") as HTMLImageElement;
      return { w: img.naturalWidth, h: img.naturalHeight };
    });
  } finally {
    await browser.close();
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-thumb-render-"));
  cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
  [big, small] = [await png(1600, 900, "#2a6"), await png(200, 60, "#a26")];
});
afterAll(async () => {
  await closeRenderer();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

async function publishPage(page: string, files: { path: string; data: Uint8Array }[] = []): Promise<string> {
  return (await createArtifact(db, cfg, { owner: "bob", author: "bob", page: enc(page), files })).id;
}

describe("making a thumbnail", () => {
  test("a big image on the page is the thumbnail", async () => {
    const id = await publishPage('<title>P</title><h1>Hi</h1><img src="photo.png" style="width:800px">', [{ path: "photo.png", data: big }]);
    const out = await makeThumbnail(db, cfg, id, 1);
    expect(out.source).toBe("image");
    expect(await webpSize(out.bytes)).toEqual({ w: THUMB_WIDTH, h: THUMB_HEIGHT });
  });

  test("only a logo on the page: the page is photographed", async () => {
    const id = await publishPage('<title>P</title><img src="logo.png"><p>Some words</p>', [{ path: "logo.png", data: small }]);
    const out = await makeThumbnail(db, cfg, id, 1);
    expect(out.source).toBe("page");
    expect(await webpSize(out.bytes)).toEqual({ w: THUMB_WIDTH, h: THUMB_HEIGHT });
  });

  test("an uploaded asset counts as an image of the page", async () => {
    const id = await publishPage("<title>P</title><p>x</p>");
    const asset = await uploadAsset(db, cfg, id, "bob", { stream: new Blob([big as Uint8Array<ArrayBuffer>]).stream(), contentType: "image/png", filename: "big.png" });
    const { version } = await publishVersion(db, cfg, id, {
      author: "bob", baseVersion: 1, files: [],
      page: enc(`<title>P</title><img src="${assetUrl(cfg, asset.id)}" style="width:800px">`),
    });
    expect((await makeThumbnail(db, cfg, id, version)).source).toBe("image");
  });

  test("an image from another site is never fetched or used (RF1)", async () => {
    const id = await publishPage('<title>P</title><p>words</p><img src="https://example.com/x.png" width="800" height="450">');
    const out = await makeThumbnail(db, cfg, id, 1);
    expect(out.source).toBe("page");
  });

  test("an image whose data: URI type carries markup is not drawn into the cover page", async () => {
    // The type is whatever the page wrote before the first , or ;: it must never reach the cover page's HTML.
    const uri = `data:image/png"><script>document.title=1</script>;base64,${Buffer.from(big).toString("base64")}`;
    const id = await publishPage(`<title>P</title><p>words</p><img src='${uri}' style="width:800px">`);
    const out = await makeThumbnail(db, cfg, id, 1);
    expect(out.source).toBe("page");
    expect(await webpSize(out.bytes)).toEqual({ w: THUMB_WIDTH, h: THUMB_HEIGHT });
  });

  test("a page that never lets go of the browser is a failed render", async () => {
    const id = await publishPage('<title>P</title><p>x</p><script>addEventListener("load", () => { for (;;) {} });</script>');
    await expect(makeThumbnail(db, cfg, id, 1)).rejects.toBeInstanceOf(RenderFailedError);
  });
});

describe("whether a thumbnail can be made at all (RF5)", () => {
  test("a Chrome that is not there is not available once a render found it out", async () => {
    const missing = loadConfig({
      FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, FOLIO_CHROME: "/nonexistent/chrome",
    });
    await closeRenderer();
    expect(missing.chromePath).toBe("/nonexistent/chrome");
    expect(rendererAvailable(missing)).toBe(true);
    const id = await publishPage("<title>P</title><p>x</p>");
    await expect(makeThumbnail(db, missing, id, 1)).rejects.toThrow();
    expect(rendererAvailable(missing)).toBe(false);
    // The next launch that works says so.
    expect((await makeThumbnail(db, cfg, id, 1)).source).toBe("page");
    expect(rendererAvailable(missing)).toBe(true);
  });

  test("with no Chrome found there is nothing to render with", () => {
    expect(rendererAvailable({ ...cfg, chromePath: null })).toBe(false);
  });
});
