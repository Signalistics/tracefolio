import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { createArtifact, publishVersion, purgeTrash, trashArtifact } from "../src/domain/artifacts";
import {
  currentThumbs, nextPendingThumb, rankImages, recordThumb, recordThumbFailure, stillCurrent, thumbOf,
  type ImageCandidate,
} from "../src/domain/thumbnails";
import { blobPath, hasBlob, putBlob } from "../src/store/blobs";
import { openDb } from "../src/store/db";

let dir: string;
let db: Database;
let cfg: Config;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-thumbs-"));
  cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const enc = (s: string) => new TextEncoder().encode(s);
const make = async (title: string, updatedAt: string) => {
  const { id } = await createArtifact(db, cfg, { owner: "bob", author: "bob", page: enc(`<title>${title}</title><p>hi</p>`), files: [] });
  db.query("UPDATE artifacts SET updated_at = ? WHERE id = ?").run(updatedAt, id);
  return id;
};
const SHA = "a".repeat(64);

function img(over: Partial<ImageCandidate> = {}): ImageCandidate {
  return { url: "a.png", naturalWidth: 1600, naturalHeight: 900, drawnWidth: 800, drawnHeight: 450, order: 0, ...over };
}

describe("rankImages", () => {
  test("keeps a big enough image", () => {
    expect(rankImages([img()])).toEqual([img()]);
  });
  test("drops a natural size under 600 x 315", () => {
    expect(rankImages([img({ naturalWidth: 599, naturalHeight: 900 })])).toEqual([]);
    expect(rankImages([img({ naturalWidth: 1600, naturalHeight: 314 })])).toEqual([]);
  });
  test("keeps aspect 1.0 to 2.5 inclusive, drops outside", () => {
    expect(rankImages([img({ naturalWidth: 1000, naturalHeight: 1000 })])).toHaveLength(1);
    expect(rankImages([img({ naturalWidth: 990, naturalHeight: 1000 })])).toEqual([]);
    expect(rankImages([img({ naturalWidth: 1500, naturalHeight: 600 })])).toHaveLength(1);
    expect(rankImages([img({ naturalWidth: 1506, naturalHeight: 600 })])).toEqual([]); // 2.51
  });
  test("drops an image drawn under 200 px wide", () => {
    expect(rankImages([img({ drawnWidth: 199, drawnHeight: 120 })])).toEqual([]);
    expect(rankImages([img({ drawnWidth: 200, drawnHeight: 120 })])).toHaveLength(1);
  });
  test("larger drawn area first; equal areas by document order", () => {
    const small = img({ url: "small", drawnWidth: 400, drawnHeight: 300, order: 0 });
    const big = img({ url: "big", drawnWidth: 800, drawnHeight: 450, order: 1 });
    expect(rankImages([small, big]).map((c) => c.url)).toEqual(["big", "small"]);
    const later = img({ url: "later", order: 5 });
    const earlier = img({ url: "earlier", order: 2 });
    expect(rankImages([later, earlier]).map((c) => c.url)).toEqual(["earlier", "later"]);
  });
  test("nothing in, nothing out", () => {
    expect(rankImages([])).toEqual([]);
  });
});

describe("nextPendingThumb", () => {
  test("newest first, skipping those with a thumbnail", async () => {
    const a = await make("A", "2026-01-01T00:00:00.000Z");
    const b = await make("B", "2026-01-03T00:00:00.000Z");
    const c = await make("C", "2026-01-02T00:00:00.000Z");
    expect(nextPendingThumb(db, "0.3.0")).toEqual({ artifactId: b, version: 1 });
    recordThumb(db, b, 1, SHA, "page");
    expect(nextPendingThumb(db, "0.3.0")).toEqual({ artifactId: c, version: 1 });
    recordThumb(db, c, 1, SHA, "image");
    expect(nextPendingThumb(db, "0.3.0")).toEqual({ artifactId: a, version: 1 });
    recordThumb(db, a, 1, SHA, "page");
    expect(nextPendingThumb(db, "0.3.0")).toBeNull();
  });

  test("never a trashed artifact", async () => {
    const a = await make("A", "2026-01-01T00:00:00.000Z");
    trashArtifact(db, a);
    expect(nextPendingThumb(db, "0.3.0")).toBeNull();
    expect(stillCurrent(db, a, 1)).toBe(false);
  });

  test("a new version of a thumbnailed artifact is pending again", async () => {
    const a = await make("A", "2026-01-01T00:00:00.000Z");
    recordThumb(db, a, 1, SHA, "page");
    expect(nextPendingThumb(db, "0.3.0")).toBeNull();
    await publishVersion(db, cfg, a, { author: "bob", baseVersion: 1, page: enc("<title>A2</title>"), files: [] });
    expect(nextPendingThumb(db, "0.3.0")).toEqual({ artifactId: a, version: 2 });
    expect(stillCurrent(db, a, 1)).toBe(false);
    expect(stillCurrent(db, a, 2)).toBe(true);
  });

  test("a recorded failure hides it from the same TraceFolio version only", async () => {
    const a = await make("A", "2026-01-01T00:00:00.000Z");
    recordThumbFailure(db, a, 1, "0.3.0", "did not load", new Date("2026-02-01T00:00:00Z"));
    expect(nextPendingThumb(db, "0.3.0")).toBeNull();
    expect(nextPendingThumb(db, "0.3.1")).toEqual({ artifactId: a, version: 1 });
    const row = db.query("SELECT thumb_failed_at AS at, thumb_failed_by AS by, thumb_error AS error FROM versions WHERE artifact_id = ?").get(a);
    expect(row).toEqual({ at: "2026-02-01T00:00:00.000Z", by: "0.3.0", error: "did not load" });
  });

  test("a skipped version is passed over; a newer version of it is not", async () => {
    const a = await make("A", "2026-01-01T00:00:00.000Z");
    const b = await make("B", "2026-01-03T00:00:00.000Z");
    expect(nextPendingThumb(db, "0.3.0", [{ artifactId: b, version: 1 }])).toEqual({ artifactId: a, version: 1 });
    expect(nextPendingThumb(db, "0.3.0", [{ artifactId: b, version: 1 }, { artifactId: a, version: 1 }])).toBeNull();
    await publishVersion(db, cfg, b, { author: "bob", baseVersion: 1, page: enc("<title>B2</title>"), files: [] });
    expect(nextPendingThumb(db, "0.3.0", [{ artifactId: b, version: 1 }])).toEqual({ artifactId: b, version: 2 });
  });
});

describe("thumbOf and currentThumbs", () => {
  test("thumbOf reads what recordThumb wrote", async () => {
    const a = await make("A", "2026-01-01T00:00:00.000Z");
    expect(thumbOf(db, a, 1)).toBeNull();
    recordThumb(db, a, 1, SHA, "image");
    expect(thumbOf(db, a, 1)).toEqual({ sha: SHA, source: "image" });
    expect(thumbOf(db, a, 2)).toBeNull();
  });

  test("currentThumbs has an id only while its current version has a thumbnail", async () => {
    const a = await make("A", "2026-01-01T00:00:00.000Z");
    const b = await make("B", "2026-01-02T00:00:00.000Z");
    recordThumb(db, a, 1, SHA, "page");
    expect(currentThumbs(db, [a, b])).toEqual(new Map([[a, 1]]));
    await publishVersion(db, cfg, a, { author: "bob", baseVersion: 1, page: enc("<title>A2</title>"), files: [] });
    expect(currentThumbs(db, [a, b])).toEqual(new Map());
    recordThumb(db, a, 2, SHA, "page");
    expect(currentThumbs(db, [a, b])).toEqual(new Map([[a, 2]]));
    expect(currentThumbs(db, [])).toEqual(new Map());
  });
});

describe("purgeTrash and thumbnails", () => {
  test("keeps a blob only a thumbnail names, deletes it once the artifact is purged", async () => {
    const a = await make("A", "2026-01-01T00:00:00.000Z");
    const { sha } = await putBlob(dir, enc("webp bytes"));
    old(sha);
    recordThumb(db, a, 1, sha, "page");
    const later = new Date(Date.now() + 2 * 86_400_000);
    purgeTrash(db, cfg, later);
    expect(hasBlob(dir, sha)).toBe(true);
    trashArtifact(db, a);
    purgeTrash(db, cfg, new Date(Date.now() + 40 * 86_400_000));
    expect(hasBlob(dir, sha)).toBe(false);
  });
});

function old(sha: string) {
  const when = new Date(Date.now() - 3 * 86_400_000);
  utimesSync(blobPath(dir, sha), when, when);
}
