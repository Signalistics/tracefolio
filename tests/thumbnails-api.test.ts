import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { rm } from "node:fs/promises";
import { getVersion } from "../src/domain/artifacts";
import { currentVersion } from "../src/domain/updates";
import { exportsUnderway } from "../src/export/queue";
import { closeRenderer } from "../src/export/render";
import { makeThumbnail, startThumbnails } from "../src/export/thumbnail";
import { blobPath } from "../src/store/blobs";
import { openDb } from "../src/store/db";
import { GATEWAY, publish, start, stop, type Running } from "./support/servers";

setDefaultTimeout(60_000); // a browser launch, and the hung page runs out the render and capture caps

const ALICE = { "Folio-Gateway-Key": "gw-key", "Remote-User": "alice" };
const HUNG_PAGE = '<title>Hung</title><p>x</p><script>addEventListener("load", () => { for (;;) {} });</script>';

type Listed = { items: { id: string; thumbnail: string | null }[]; thumbnails: boolean };
type FailureRow = { thumb_failed_at: string | null; thumb_failed_by: string | null; thumb_sha: string | null };

async function listed(r: Running, id: string, headers: Record<string, string> = ALICE): Promise<{ thumbnail: string | null; thumbnails: boolean }> {
  const res = await fetch(`${r.app}/api/artifacts?scope=mine`, { headers });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Listed;
  const item = body.items.find((i) => i.id === id);
  expect(item).toBeDefined();
  return { thumbnail: item!.thumbnail, thumbnails: body.thumbnails };
}

const thumbState = (r: Running, id: string, n = 1) =>
  r.srv.db.query("SELECT thumb_failed_at, thumb_failed_by, thumb_sha FROM versions WHERE artifact_id = ? AND n = ?").get(id, n) as FailureRow;

async function publishVersion(r: Running, id: string, page: string, base: number): Promise<void> {
  const form = new FormData();
  form.set("page", page);
  form.set("base_version", String(base));
  const res = await fetch(`${r.app}/api/artifacts/${id}/versions`, { method: "POST", headers: ALICE, body: form });
  expect(res.status).toBe(200);
}

// A page whose file is gone from disk: the content port answers 404, so the render fails at once.
async function brokenPage(r: Running): Promise<string> {
  const id = await publish(r, `<title>Broken</title><p>${crypto.randomUUID()}</p>`, {}, {}, ALICE);
  await rm(blobPath(r.cfg.dataDir, getVersion(r.srv.db, id, 1)!.manifest["index.html"]!.sha));
  return id;
}

describe("the maker on a server with Chrome", () => {
  let r: Running;
  let id: string;
  beforeAll(async () => {
    r = await start({}, undefined, {}, { thumbnails: true });
  });
  afterAll(async () => {
    await stop(r);
  });

  test("publish then list: the current version's thumbnail is served as WebP", async () => {
    id = await publish(r, "<title>Words</title><h1>Hello</h1><p>Some words.</p>", {}, {}, ALICE);
    await r.srv.thumbnails.idle();
    expect(await listed(r, id)).toEqual({ thumbnail: `/api/artifacts/${id}/thumbnail/1`, thumbnails: true });
    const res = await fetch(`${r.app}/api/artifacts/${id}/thumbnail/1`, { headers: ALICE });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.toString("latin1", 0, 4)).toBe("RIFF");
    expect(bytes.toString("latin1", 8, 12)).toBe("WEBP");
  });

  test("access: someone who cannot open the artifact is answered as when opening it", async () => {
    const opened = await fetch(`${r.app}/api/artifacts/${id}`, { headers: GATEWAY });
    const image = await fetch(`${r.app}/api/artifacts/${id}/thumbnail/1`, { headers: GATEWAY });
    expect(image.status).toBe(opened.status);
    const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
    expect(await code(image)).toBe(await code(opened));
    expect(image.headers.get("cache-control") ?? "").not.toContain("immutable");
  });

  test("a version with no thumbnail is not found", async () => {
    const res = await fetch(`${r.app}/api/artifacts/${id}/thumbnail/7`, { headers: ALICE });
    expect(res.status).toBe(404);
  });

  test("a new version gets its own thumbnail; the old one still serves (RF2)", async () => {
    await publishVersion(r, id, "<title>Words</title><h1>Second</h1>", 1);
    await r.srv.thumbnails.idle();
    expect((await listed(r, id)).thumbnail).toBe(`/api/artifacts/${id}/thumbnail/2`);
    const old = await fetch(`${r.app}/api/artifacts/${id}/thumbnail/1`, { headers: ALICE });
    expect(old.status).toBe(200);
    await old.arrayBuffer();
  });

  test("a failed render is recorded once, and tried again only by another TraceFolio version", async () => {
    await r.srv.thumbnails.stop(); // R2: this test drives its own makers on the server's db
    const broken = await brokenPage(r);
    await startThumbnails(r.srv.db, r.cfg).idle();
    expect((await listed(r, broken)).thumbnail).toBeNull();
    const first = thumbState(r, broken);
    expect(first.thumb_failed_at).not.toBeNull();
    expect(first.thumb_failed_by).toBe(currentVersion());

    await Bun.sleep(5); // a second failure would carry a later time
    const same = startThumbnails(r.srv.db, r.cfg, currentVersion());
    await same.idle();
    expect(thumbState(r, broken)).toEqual(first);
    await same.stop();

    const newer = startThumbnails(r.srv.db, r.cfg, "9.9.9");
    await newer.idle();
    const again = thumbState(r, broken);
    expect(again.thumb_failed_by).toBe("9.9.9");
    expect(again.thumb_failed_at).not.toBe(first.thumb_failed_at);
    await newer.stop();
  });

  test("a stopped maker does nothing on a publish (R1)", async () => {
    const quiet = await publish(r, "<title>Later</title><p>later</p>", {}, {}, ALICE);
    await r.srv.thumbnails.idle();
    expect(thumbState(r, quiet)).toEqual({ thumb_failed_at: null, thumb_failed_by: null, thumb_sha: null });
    expect(await listed(r, quiet)).toEqual({ thumbnail: null, thumbnails: true });
  });

  test("a maker stopped as it starts renders nothing, though a version is pending", async () => {
    const pending = await publish(r, "<title>Pending</title><p>pending</p>", {}, {}, ALICE);
    const maker = startThumbnails(r.srv.db, r.cfg);
    await maker.stop();
    expect(thumbState(r, pending)).toEqual({ thumb_failed_at: null, thumb_failed_by: null, thumb_sha: null });
  });
});

describe("stopping the server mid-render (RF4)", () => {
  test("records nothing", async () => {
    const r = await start({}, undefined, {}, { thumbnails: true });
    try {
      const id = await publish(r, HUNG_PAGE, {}, {}, ALICE);
      const deadline = Date.now() + 10_000;
      while (!exportsUnderway() && Date.now() < deadline) await Bun.sleep(20);
      expect(exportsUnderway()).toBe(true);
      await r.srv.stop();
      const db = openDb(r.dir);
      try {
        const row = db.query("SELECT thumb_failed_at, thumb_sha FROM versions WHERE artifact_id = ? AND n = 1").get(id);
        expect(row).toEqual({ thumb_failed_at: null, thumb_sha: null });
      } finally {
        db.close();
      }
    } finally {
      await stop(r);
    }
  });

  test("ends the render at once: well inside the 5 s a stop is given", async () => {
    const r = await start({}, undefined, {}, { thumbnails: true });
    try {
      await publish(r, HUNG_PAGE, {}, {}, ALICE);
      const deadline = Date.now() + 10_000;
      while (!exportsUnderway() && Date.now() < deadline) await Bun.sleep(20);
      await Bun.sleep(1_500); // Chrome is up and the page is loading
      const t = Date.now();
      await r.srv.stop();
      expect(Date.now() - t).toBeLessThan(4_000);
    } finally {
      await stop(r);
    }
  });
});

describe("a page that breaks the maker in an unexpected way", () => {
  test("is passed over for the rest of the process, recording nothing; older pages still get theirs", async () => {
    const r = await start();
    try {
      const older = await publish(r, "<title>Older</title><p>older</p>", {}, {}, ALICE);
      await Bun.sleep(5);
      // Its poster is not a URL, so reading the page's pictures throws (not a RenderFailedError).
      const odd = await publish(r, '<title>Odd</title><video poster="http://[bad" width="400" height="300"></video>', {}, {}, ALICE);
      const maker = startThumbnails(r.srv.db, r.cfg);
      await maker.idle();
      expect(thumbState(r, odd)).toEqual({ thumb_failed_at: null, thumb_failed_by: null, thumb_sha: null });
      expect(thumbState(r, older).thumb_sha).not.toBeNull();
      maker.wake(); // not tried again
      await maker.idle();
      expect(thumbState(r, odd).thumb_sha).toBeNull();
      await maker.stop();
    } finally {
      await stop(r);
    }
  });
});

describe("without a working Chrome", () => {
  test("no Chrome: nothing is attempted and the gallery keeps no room", async () => {
    const r = await start({}, undefined, { which: () => null }, { thumbnails: true });
    try {
      expect(r.cfg.chromePath).toBeNull();
      const id = await publish(r, "<title>P</title><p>x</p>", {}, {}, ALICE);
      await r.srv.thumbnails.idle();
      expect(await listed(r, id)).toEqual({ thumbnail: null, thumbnails: false });
      expect(thumbState(r, id)).toEqual({ thumb_failed_at: null, thumb_failed_by: null, thumb_sha: null });
    } finally {
      await stop(r);
    }
  });

  test("a Chrome that will not start records no failure and turns thumbnails off (RF5)", async () => {
    await closeRenderer(); // the next render launches, so it meets the broken path
    const r = await start({ FOLIO_CHROME: "/nonexistent/chrome" }, undefined, {}, { thumbnails: true });
    try {
      const id = await publish(r, "<title>P</title><p>x</p>", {}, {}, ALICE);
      await r.srv.thumbnails.idle();
      expect(r.srv.db.query("SELECT count(*) AS n FROM versions WHERE thumb_failed_at IS NOT NULL").get()).toEqual({ n: 0 });
      expect(await listed(r, id)).toEqual({ thumbnail: null, thumbnails: false });
      // A launch that works turns them back on, for the files after this one.
      const working = await start();
      try {
        const other = await publish(working, "<title>P</title><p>x</p>", {}, {}, ALICE);
        expect((await makeThumbnail(working.srv.db, working.cfg, other, 1)).source).toBe("page");
      } finally {
        await stop(working);
      }
    } finally {
      await stop(r);
    }
  });
});
