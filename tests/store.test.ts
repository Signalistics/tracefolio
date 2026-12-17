import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/store/db";
import { blobPath, hasBlob, putBlob, sweepTmp } from "../src/store/blobs";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-store-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

// Counts regular files below a directory.
async function countFiles(root: string): Promise<number> {
  let n = 0;
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) n++;
  }
  return n;
}

describe("openDb", () => {
  test("migrate is idempotent", () => {
    const first = openDb(dir);
    expect(first.query("PRAGMA user_version").get()).toEqual({ user_version: 20 });
    expect(first.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(first.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    first.close();

    const second = openDb(dir);
    expect(second.query("PRAGMA user_version").get()).toEqual({ user_version: 20 });
    const tables = (
      second
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(tables).toEqual([
      "account_links", "accounts", "agent_tokens", "artifacts", "asset_uploads", "assets", "capability_consents", "cdn_cache",
      "collection_grants", "collections", "comment_counters", "comment_threads", "comments", "db_docs", "dictation_settings", "grants",
      "model_providers", "model_roles", "page_storage", "people", "pins", "signins", "tts_settings",
      "update_dismissals", "update_state", "versions", "webhook_deliveries", "webhooks",
    ]);
    second.close();
  });

  test("deleting an artifact cascades to its rows", () => {
    const db = openDb(dir);
    const now = "2026-11-22T00:00:00.000Z";
    db.run(
      "INSERT INTO artifacts (id, owner, title, type, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["a", "bob", "T", "page", 1, now, now],
    );
    db.run("INSERT INTO versions (artifact_id, n, author, created_at, manifest) VALUES (?, ?, ?, ?, ?)", [
      "a", 1, "bob", now, "{}",
    ]);
    db.run("INSERT INTO grants (artifact_id, principal, level) VALUES (?, ?, ?)", ["a", "everyone", "view"]);
    db.run("INSERT INTO pins (user, artifact_id) VALUES (?, ?)", ["bob", "a"]);
    db.run(
      "INSERT INTO assets (id, artifact_id, sha, content_type, size, uploader, filename, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["f".repeat(32), "a", "s", "video/mp4", 1, "bob", "v.mp4", now],
    );
    expect(() =>
      db.run("INSERT INTO grants (artifact_id, principal, level) VALUES (?, ?, ?)", ["missing", "everyone", "view"]),
    ).toThrow();

    db.run("DELETE FROM artifacts WHERE id = ?", ["a"]);
    for (const table of ["versions", "grants", "pins", "assets"]) {
      expect(db.query(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
    db.close();
  });

  test("a version 1 database gains the cdn_cache sha index", () => {
    const cdnIndexes = (db: ReturnType<typeof openDb>) =>
      (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'cdn_cache' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
        .map((row) => row.name);
    const fresh = openDb(dir);
    expect(cdnIndexes(fresh)).toEqual(["cdn_cache_sha"]);
    // Wind it back to what a version 1 database looks like.
    fresh.run("DROP INDEX artifacts_collection");
    fresh.run("ALTER TABLE artifacts DROP COLUMN collection_id");
    fresh.run("DROP TABLE collection_grants");
    fresh.run("DROP TABLE collections");
    fresh.run("DROP TABLE asset_uploads");
    for (const column of ["original_sha", "transcode_status", "transcode_error", "fps"]) fresh.run(`ALTER TABLE assets DROP COLUMN ${column}`);
    fresh.run("DROP TABLE dictation_settings");
    fresh.run("DROP TABLE tts_settings");
    fresh.run("DROP TABLE capability_consents");
    fresh.run("DROP TABLE webhook_deliveries");
    fresh.run("DROP TABLE webhooks");
    for (const column of ["thumb_sha", "thumb_source", "thumb_failed_at", "thumb_failed_by", "thumb_error"]) fresh.run(`ALTER TABLE versions DROP COLUMN ${column}`);
    fresh.run("DROP TABLE comment_counters");
    fresh.run("DROP TABLE comments");
    fresh.run("DROP TABLE comment_threads");
    fresh.run("DROP TABLE model_roles");
    fresh.run("DROP TABLE model_providers");
    fresh.run("DROP TABLE update_dismissals");
    fresh.run("DROP TABLE update_state");
    fresh.run("ALTER TABLE agent_tokens DROP COLUMN revoked_at");
    fresh.run("DROP TABLE signins");
    fresh.run("DROP TABLE account_links");
    fresh.run("DROP TABLE accounts");
    fresh.run("DROP INDEX cdn_cache_sha");
    fresh.run("ALTER TABLE artifacts DROP COLUMN access_epoch");
    fresh.run("DROP TABLE page_storage");
    fresh.run("DROP TABLE db_docs");
    fresh.run("DROP TABLE people");
    fresh.run("PRAGMA user_version = 1");
    fresh.close();

    const upgraded = openDb(dir);
    expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: 20 });
    expect(cdnIndexes(upgraded)).toEqual(["cdn_cache_sha"]);
    upgraded.close();
  });

  test("a version 2 database gains the access epoch, and existing rows start at 0", () => {
    const fresh = openDb(dir);
    fresh.run("DROP INDEX artifacts_collection");
    fresh.run("ALTER TABLE artifacts DROP COLUMN collection_id");
    fresh.run("DROP TABLE collection_grants");
    fresh.run("DROP TABLE collections");
    fresh.run("DROP TABLE asset_uploads");
    for (const column of ["original_sha", "transcode_status", "transcode_error", "fps"]) fresh.run(`ALTER TABLE assets DROP COLUMN ${column}`);
    fresh.run("DROP TABLE dictation_settings");
    fresh.run("DROP TABLE tts_settings");
    fresh.run("DROP TABLE capability_consents");
    fresh.run("DROP TABLE webhook_deliveries");
    fresh.run("DROP TABLE webhooks");
    for (const column of ["thumb_sha", "thumb_source", "thumb_failed_at", "thumb_failed_by", "thumb_error"]) fresh.run(`ALTER TABLE versions DROP COLUMN ${column}`);
    fresh.run("DROP TABLE comment_counters");
    fresh.run("DROP TABLE comments");
    fresh.run("DROP TABLE comment_threads");
    fresh.run("DROP TABLE model_roles");
    fresh.run("DROP TABLE model_providers");
    fresh.run("DROP TABLE update_dismissals");
    fresh.run("DROP TABLE update_state");
    fresh.run("ALTER TABLE agent_tokens DROP COLUMN revoked_at");
    fresh.run("DROP TABLE signins");
    fresh.run("DROP TABLE account_links");
    fresh.run("DROP TABLE accounts");
    fresh.run("ALTER TABLE artifacts DROP COLUMN access_epoch");
    fresh.run("DROP TABLE page_storage");
    fresh.run("DROP TABLE db_docs");
    fresh.run("DROP TABLE people");
    fresh.run("PRAGMA user_version = 2");
    fresh.run("INSERT INTO artifacts (id, owner, title, current_version, created_at, updated_at) VALUES ('a', 'bob', 't', 1, 'x', 'x')");
    fresh.close();
    const upgraded = openDb(dir);
    expect(upgraded.query("SELECT access_epoch FROM artifacts WHERE id = 'a'").get()).toEqual({ access_epoch: 0 });
    upgraded.close();
  });

  test("several processes first-opening one new database all succeed", async () => {
    const script = `import { openDb } from ${JSON.stringify(join(import.meta.dir, "..", "src", "store", "db.ts"))}; openDb(process.argv[2]).close();`;
    const file = join(dir, "open.ts");
    await Bun.write(file, script);
    const target = join(dir, "race");
    const runs = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, file, target], { stdout: "pipe", stderr: "pipe" }));
    const codes = await Promise.all(runs.map(async (p) => [await p.exited, await new Response(p.stderr).text()] as const));
    expect(codes.filter(([code]) => code !== 0)).toEqual([]);
    const db = openDb(target);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 20 });
    db.close();
  });

  test("a version 13 database gains the model-edit columns on comments", () => {
    const fresh = openDb(dir);
    fresh.run("DROP INDEX artifacts_collection");
    fresh.run("ALTER TABLE artifacts DROP COLUMN collection_id");
    fresh.run("DROP TABLE collection_grants");
    fresh.run("DROP TABLE collections");
    fresh.run("DROP TABLE asset_uploads");
    for (const column of ["original_sha", "transcode_status", "transcode_error", "fps"]) fresh.run(`ALTER TABLE assets DROP COLUMN ${column}`);
    fresh.run("DROP TABLE dictation_settings");
    fresh.run("DROP TABLE tts_settings");
    fresh.run("DROP TABLE capability_consents");
    fresh.run("DROP TABLE webhook_deliveries");
    fresh.run("DROP TABLE webhooks");
    for (const col of ["mode", "edit_file", "edit_from_version", "edit_to_version", "reverted_to_version"]) {
      fresh.run(`ALTER TABLE comments DROP COLUMN ${col}`);
    }
    fresh.run("PRAGMA user_version = 13");
    fresh.close();
    const upgraded = openDb(dir);
    expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: 20 });
    const cols = (upgraded.query("PRAGMA table_info(comments)").all() as { name: string }[]).map((r) => r.name);
    expect(cols).toContain("mode");
    expect(cols).toContain("edit_file");
    expect(cols).toContain("edit_from_version");
    expect(cols).toContain("edit_to_version");
    expect(cols).toContain("reverted_to_version");
    upgraded.close();
  });

  test("a database from a newer Folio is refused", () => {
    const db = openDb(dir);
    db.run("PRAGMA user_version = 99");
    db.close();
    expect(() => openDb(dir)).toThrow(/user_version 99/);
  });
});

describe("blobs", () => {
  test("sweepTmp removes old files and tolerates one that vanishes mid-sweep", () => {
    const tmp = join(dir, "tmp");
    mkdirSync(tmp);
    const old = join(tmp, "old");
    writeFileSync(old, "x");
    utimesSync(old, new Date(0), new Date(0));
    writeFileSync(join(tmp, "fresh"), "y");
    // A dangling link is listed by readdir but fails stat with ENOENT, as a file deleted after the listing does.
    symlinkSync(join(tmp, "gone"), join(tmp, "dangling"));
    expect(sweepTmp(dir, new Date(), 60_000)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(tmp, "fresh"))).toBe(true);
  });

  test("putBlob dedupes", async () => {
    const bytes = new TextEncoder().encode("hello folio");
    const a = await putBlob(dir, bytes);
    const b = await putBlob(dir, new Blob([bytes]).stream());
    expect(a).toEqual({ sha: sha256(bytes), size: bytes.length });
    expect(b).toEqual(a);
    expect(hasBlob(dir, a.sha)).toBe(true);
    expect(blobPath(dir, a.sha)).toBe(join(dir, "blobs", a.sha.slice(0, 2), a.sha));
    expect(await Bun.file(blobPath(dir, a.sha)).text()).toBe("hello folio");
    expect(await countFiles(dir)).toBe(1); // one blob, no leftover temp files
  });

  test("putBlob stores the empty blob", async () => {
    const { sha, size } = await putBlob(dir, new Uint8Array());
    expect(size).toBe(0);
    expect((await stat(blobPath(dir, sha))).size).toBe(0);
  });

  test("hasBlob is false for an unknown sha and refuses a malformed one", () => {
    expect(hasBlob(dir, "0".repeat(64))).toBe(false);
    expect(() => blobPath(dir, "../../etc/passwd")).toThrow(/sha/);
  });

  test("a failing stream leaves no files behind", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.error(new Error("boom"));
      },
    });
    await expect(putBlob(dir, stream)).rejects.toThrow("boom");
    expect(existsSync(join(dir, "blobs")) ? await countFiles(join(dir, "blobs")) : 0).toBe(0);
    expect(existsSync(join(dir, "tmp")) ? await countFiles(join(dir, "tmp")) : 0).toBe(0);
  });

  test("putBlob streams", async () => {
    const chunk = new Uint8Array(1024 * 1024); // zeros
    const zeros = (mib: number) => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent === mib) return controller.close();
          sent++;
          controller.enqueue(chunk);
        },
      });
    };

    await putBlob(dir, zeros(8)); // warm-up: JIT, hasher, file handles
    Bun.gc(true);
    const before = process.memoryUsage().rss;

    const { sha, size } = await putBlob(dir, zeros(50));
    Bun.gc(true);
    const growth = process.memoryUsage().rss - before;

    const expected = new Bun.CryptoHasher("sha256");
    for (let i = 0; i < 50; i++) expected.update(chunk);
    expect(size).toBe(50 * 1024 * 1024);
    expect(sha).toBe(expected.digest("hex"));
    expect((await stat(blobPath(dir, sha))).size).toBe(size);
    expect(growth).toBeLessThan(20 * 1024 * 1024);
  });
});
