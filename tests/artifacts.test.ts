import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { newAssetId, newId } from "../src/domain/ids";
import { safePath } from "../src/domain/paths";
import {
  BadPathError, ConflictError, ContentError, LimitError, NotFoundError,
  createArtifact, getArtifact, getVersion, listArtifacts, listVersions, publishVersion,
  purgeTrash, restoreArtifact, trashArtifact,
} from "../src/domain/artifacts";
import { hasBlob } from "../src/store/blobs";
import { openDb } from "../src/store/db";

let dir: string;
let db: Database;
let cfg: Config;

function configFor(extra: Record<string, string> = {}): Config {
  return loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, ...extra });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-artifacts-"));
  cfg = configFor();
  db = openDb(dir);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const enc = (s: string) => new TextEncoder().encode(s);
const page = (title = "Hello") => enc(`<title>${title}</title><p>hi</p>`);
const make = (extra: Partial<Parameters<typeof createArtifact>[2]> = {}) =>
  createArtifact(db, cfg, { owner: "bob", author: "bob", page: page(), files: [], ...extra });
const streamOf = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); } });
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

describe("create and read", () => {
  test("create then read", async () => {
    const { id, version } = await make({ description: "d", icon: "chart", label: "first", capabilities: { db: {} } });
    expect(version).toBe(1);
    expect(id).toMatch(/^[0-9A-Za-z]{22}$/);
    const v = getVersion(db, id)!;
    expect(v.n).toBe(1);
    expect(Object.keys(v.manifest)).toEqual(["index.html"]);
    expect(v.manifest["index.html"]!.type).toBe("text/html");
    expect(v.label).toBe("first");
    expect(v.capabilities).toEqual({ db: {} });
    const meta = getArtifact(db, id)!;
    expect(meta).toMatchObject({ owner: "bob", title: "Hello", description: "d", icon: "chart", currentVersion: 1, deletedAt: null });
    expect(getVersion(db, id, 1)).toEqual(v);
    expect(getVersion(db, id, 2)).toBeNull();
    expect(getArtifact(db, "nope")).toBeNull();
  });

  test("title: page <title>, else given title, else Untitled", async () => {
    expect(getArtifact(db, (await make({ title: "Given" })).id)!.title).toBe("Hello");
    expect(getArtifact(db, (await make({ page: enc("<p>x</p>"), title: "Given" })).id)!.title).toBe("Given");
    expect(getArtifact(db, (await make({ page: enc("<p>x</p>") })).id)!.title).toBe("Untitled");
  });

  test("the stored page is wrapped and files get a type from their extension", async () => {
    const { id } = await make({
      page: enc("<p>x</p>"),
      files: [
        { path: "a/b.css", data: enc("x") }, { path: "m.mp4", data: enc("x") },
        { path: "z.unknown", data: enc("x") }, { path: "o.bin", data: enc("x"), contentType: "foo/bar" },
      ],
    });
    const m = getVersion(db, id)!.manifest;
    expect(m["a/b.css"]!.type).toBe("text/css");
    expect(m["m.mp4"]!.type).toBe("video/mp4");
    expect(m["z.unknown"]!.type).toBe("application/octet-stream");
    expect(m["o.bin"]!.type).toBe("foo/bar");
    expect(await Bun.file(join(dir, "blobs", m["index.html"]!.sha.slice(0, 2), m["index.html"]!.sha)).text()).toStartWith("<!doctype html>");
  });

  test("a stream file is stored", async () => {
    const { id } = await make({ files: [{ path: "s.txt", data: streamOf(enc("ab"), enc("cd")) }] });
    expect(getVersion(db, id)!.manifest["s.txt"]!.size).toBe(4);
  });
});

describe("publishVersion", () => {
  test("republish carries files over", async () => {
    const { id } = await make({ files: [{ path: "app.js", data: enc("1") }] });
    const v1 = getVersion(db, id)!;
    expect(await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, page: page("Two"), files: [] })).toEqual({ version: 2 });
    const v2 = getVersion(db, id)!;
    expect(v2.n).toBe(2);
    expect(v2.manifest["app.js"]).toEqual(v1.manifest["app.js"]);
    expect(v2.manifest["index.html"]!.sha).not.toBe(v1.manifest["index.html"]!.sha);
    expect(getArtifact(db, id)).toMatchObject({ currentVersion: 2, title: "Two" });
    expect(getVersion(db, id, 1)).toEqual(v1);
    expect(listVersions(db, id).map((v) => v.n)).toEqual([2, 1]);
  });

  test("a publish without a page keeps the page, title and capabilities", async () => {
    const { id } = await make({ capabilities: { db: {} } });
    await publishVersion(db, cfg, id, { author: "agent:x", baseVersion: 1, files: [{ path: "a.css", data: enc("x") }], label: "css" });
    const v = getVersion(db, id)!;
    expect(Object.keys(v.manifest).sort()).toEqual(["a.css", "index.html"]);
    expect(v.capabilities).toEqual({ db: {} });
    expect(v).toMatchObject({ author: "agent:x", label: "css" });
    expect(getArtifact(db, id)!.title).toBe("Hello");
    await publishVersion(db, cfg, id, { author: "bob", baseVersion: 2, files: [], title: "Renamed", capabilities: { assets: {} } });
    expect(getArtifact(db, id)!.title).toBe("Renamed");
    expect(getVersion(db, id)!.capabilities).toEqual({ assets: {} });
  });

  test("remove drops a path", async () => {
    const { id } = await make({ files: [{ path: "a.js", data: enc("1") }, { path: "b.js", data: enc("2") }] });
    await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [], remove: ["a.js", "never-was.js"] });
    expect(Object.keys(getVersion(db, id)!.manifest).sort()).toEqual(["b.js", "index.html"]);
    await expect(publishVersion(db, cfg, id, { author: "bob", baseVersion: 2, files: [], remove: ["index.html"] })).rejects.toBeInstanceOf(BadPathError);
    await expect(publishVersion(db, cfg, id, { author: "bob", baseVersion: 2, files: [], remove: ["../x"] })).rejects.toBeInstanceOf(BadPathError);
  });

  test("conflict", async () => {
    const { id } = await make({ files: [{ path: "a.js", data: enc("1") }] });
    await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [{ path: "b.js", data: enc("2") }] });
    const err = await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.live).toBe(2);
    expect(err.code).toBe("conflict");
    expect(Object.keys(err.manifest).sort()).toEqual(["a.js", "b.js", "index.html"]);
    expect(getArtifact(db, id)!.currentVersion).toBe(2);
  });

  test("two concurrent publishes from the same base: one wins, one conflicts", async () => {
    const { id } = await make();
    const results = await Promise.allSettled([
      publishVersion(db, cfg, id, { author: "a", baseVersion: 1, files: [{ path: "a.js", data: enc("1") }] }),
      publishVersion(db, cfg, id, { author: "b", baseVersion: 1, files: [{ path: "b.js", data: enc("2") }] }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(listVersions(db, id).length).toBe(2);
  });

  test("missing and trashed artifacts are not found", async () => {
    await expect(publishVersion(db, cfg, "nope", { author: "t", baseVersion: 1, files: [] })).rejects.toBeInstanceOf(NotFoundError);
    const { id } = await make();
    trashArtifact(db, id);
    const err = await publishVersion(db, cfg, id, { author: "t", baseVersion: 1, files: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.code).toBe("not_found");
  });

  test("a file path listed twice, or index.html as a file, is refused", async () => {
    await expect(make({ files: [{ path: "a", data: enc("1") }, { path: "a", data: enc("2") }] })).rejects.toBeInstanceOf(BadPathError);
    await expect(make({ files: [{ path: "index.html", data: enc("1") }] })).rejects.toBeInstanceOf(BadPathError);
  });
});

describe("per-file preconditions", () => {
  const shaOf = (id: string, path: string, n?: number) => getVersion(db, id, n)!.manifest[path]?.sha ?? null;
  const json = (path: string, value: unknown) => ({ path, data: enc(JSON.stringify(value)) });

  test("ifMatch on different files both land", async () => {
    const { id } = await make({ files: [json("a.json", 1), json("b.json", 1)] });
    const [a1, b1] = [shaOf(id, "a.json"), shaOf(id, "b.json")];
    const first = await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [json("a.json", 2)], ifMatch: { "a.json": a1 } });
    const a2 = shaOf(id, "a.json")!;
    expect(first).toEqual({ version: 2, shas: { "a.json": a2 }, changed: [] });
    // The second writer still holds v1: its file was not touched, so its save lands on top of the first.
    const second = await publishVersion(db, cfg, id, { author: "alice", baseVersion: 1, files: [json("b.json", 2)], ifMatch: { "b.json": b1 } });
    const b2 = shaOf(id, "b.json")!;
    expect(second).toEqual({ version: 3, shas: { "b.json": b2 }, changed: [{ path: "a.json", sha256: a2 }] });
    expect([shaOf(id, "a.json"), shaOf(id, "b.json")]).toEqual([a2, b2]);
    expect(b2).not.toBe(b1);
  });

  test("ifMatch conflict has paths", async () => {
    const { id } = await make({ files: [json("a.json", 1)] });
    const a1 = shaOf(id, "a.json");
    await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [json("a.json", 2)] });
    const a2 = shaOf(id, "a.json");
    const err = await publishVersion(db, cfg, id, {
      author: "alice", baseVersion: 1, files: [json("a.json", 3), json("new.json", 0)], ifMatch: { "a.json": a1, "new.json": null },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.live).toBe(2);
    expect(err.paths).toEqual([{ path: "a.json", expected: a1, actual: a2 }]);
    expect(err.changed).toEqual([{ path: "a.json", sha256: a2 }]);
    expect(listVersions(db, id).length).toBe(2);
    expect(shaOf(id, "new.json")).toBeNull();
  });

  test("an entry without ifMatch keeps the whole-version check", async () => {
    const { id } = await make({ files: [json("a.json", 1), json("b.json", 1)] });
    const a1 = shaOf(id, "a.json");
    await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [json("c.json", 1)] });
    const stale = await publishVersion(db, cfg, id, {
      author: "bob", baseVersion: 1, files: [json("a.json", 2), json("b.json", 2)], ifMatch: { "a.json": a1 },
    }).catch((e) => e);
    expect(stale).toBeInstanceOf(ConflictError);
    expect(stale.paths).toBeUndefined();
    // On the live version the whole-version check passes, and a stale entry still refuses.
    const wrong = await publishVersion(db, cfg, id, {
      author: "bob", baseVersion: 2, files: [json("a.json", 2), json("b.json", 2)], ifMatch: { "a.json": "0".repeat(64) },
    }).catch((e) => e);
    expect(wrong).toBeInstanceOf(ConflictError);
    expect(wrong.paths).toEqual([{ path: "a.json", expected: "0".repeat(64), actual: a1 }]);
    expect(wrong.changed).toBeUndefined();
    // Every entry checked but the page sent no ifMatch for it: shas, and no changed.
    const partial = await publishVersion(db, cfg, id, {
      author: "bob", baseVersion: 2, files: [json("a.json", 2), json("b.json", 2)], ifMatch: { "a.json": a1 },
    });
    expect(partial).toEqual({ version: 3, shas: { "a.json": shaOf(id, "a.json")!, "b.json": shaOf(id, "b.json")! } });
  });

  test("null means absent, and a delete can carry ifMatch", async () => {
    const { id } = await make({ files: [json("a.json", 1)] });
    const a1 = shaOf(id, "a.json");
    const exists = await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [json("a.json", 2)], ifMatch: { "a.json": null } }).catch((e) => e);
    expect(exists.paths).toEqual([{ path: "a.json", expected: null, actual: a1 }]);
    expect(await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [], remove: ["a.json"], ifMatch: { "a.json": a1 } }))
      .toEqual({ version: 2, shas: {}, changed: [] });
    expect(shaOf(id, "a.json")).toBeNull();
    const gone = await publishVersion(db, cfg, id, { author: "bob", baseVersion: 2, files: [], remove: ["a.json"], ifMatch: { "a.json": a1 } }).catch((e) => e);
    expect(gone.paths).toEqual([{ path: "a.json", expected: a1, actual: null }]);
  });

  test("an ifMatch for a path the call does not touch is refused", async () => {
    const { id } = await make({ files: [json("a.json", 1)] });
    const err = await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [json("b.json", 1)], ifMatch: { "b.json": null, "a.json": null } })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadPathError);
    await expect(publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [], ifMatch: { "../x": null } })).rejects.toBeInstanceOf(BadPathError);
  });

  test("two writers of the same file at once: one lands, one gets paths", async () => {
    const { id } = await make({ files: [json("a.json", 1)] });
    const a1 = shaOf(id, "a.json");
    const results = await Promise.allSettled([
      publishVersion(db, cfg, id, { author: "a", baseVersion: 1, files: [json("a.json", "a")], ifMatch: { "a.json": a1 } }),
      publishVersion(db, cfg, id, { author: "b", baseVersion: 1, files: [json("a.json", "b")], ifMatch: { "a.json": a1 } }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ConflictError);
    expect(lost.reason.paths).toEqual([{ path: "a.json", expected: a1, actual: shaOf(id, "a.json") }]);
    expect(listVersions(db, id).length).toBe(2);
  });
});

describe("strict publishes", () => {
  const strict = (id: string, extra: Partial<Parameters<typeof publishVersion>[3]>) =>
    publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [], strict: true, ...extra });

  test("not a doctype is refused, not wrapped", async () => {
    const { id } = await make();
    const err = await strict(id, { page: enc("<p>no doctype</p>") }).catch((e) => e);
    expect(err).toBeInstanceOf(ContentError);
    expect(err.code).toBe("not_a_document");
    expect(await strict(id, { page: enc("<!DOCTYPE html><title>Whole</title>") })).toEqual({ version: 2 });
    // Without strict, a fragment is wrapped as ever.
    expect(await publishVersion(db, cfg, id, { author: "bob", baseVersion: 2, page: enc("<p>x</p>"), files: [] })).toEqual({ version: 3 });
  });

  test("a file whose name gives no type needs one", async () => {
    const { id } = await make();
    const err = await strict(id, { files: [{ path: "notes", data: enc("x") }] }).catch((e) => e);
    expect(err).toBeInstanceOf(ContentError);
    expect(err.code).toBe("bad_type");
    await strict(id, { files: [{ path: "notes", data: enc("x"), contentType: "text/plain" }, { path: "site.webmanifest", data: enc("{}") }] });
    const manifest = getVersion(db, id)!.manifest;
    expect(manifest["notes"]!.type).toBe("text/plain");
    expect(manifest["site.webmanifest"]!.type).toBe("application/manifest+json");
  });

  test("content sent as text needs a text type", async () => {
    const { id } = await make();
    const err = await strict(id, { files: [{ path: "a.png", data: enc("x"), contentType: "image/png", text: true }] }).catch((e) => e);
    expect(err).toBeInstanceOf(ContentError);
    expect(err.code).toBe("bad_type");
    await strict(id, {
      files: [
        { path: "a.png", data: enc("x"), contentType: "image/png" }, // bytes: any type
        { path: "notes", data: enc("x"), contentType: "text/plain", text: true },
        { path: "data", data: enc("{}"), contentType: "application/json", text: true },
      ],
    });
    expect(getVersion(db, id)!.manifest["a.png"]!.type).toBe("image/png");
  });

  test("a given type must be a media type, and a bare one when strict", async () => {
    const { id } = await make();
    const attempt = (contentType: string, strict: boolean) =>
      publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [{ path: "a.txt", data: enc("x"), contentType }], strict }).catch((e) => e);
    for (const contentType of ["plain", "text/", "text/plain\r\nX-Evil: 1"]) {
      expect([contentType, (await attempt(contentType, false)).code]).toEqual([contentType, "bad_type"]);
    }
    for (const contentType of ["text/plain; charset=utf-8", " text/plain"]) {
      expect([contentType, (await attempt(contentType, true)).code]).toEqual([contentType, "bad_type"]);
    }
  });
});

describe("safePath", () => {
  test("rejects unsafe paths", () => {
    for (const bad of ["../x", "/etc/passwd", "a/../../b", "a\\b", "a\u0000b", "", "a//b", "./a", "a/", "a\nb"]) {
      expect(() => safePath(bad)).toThrow(BadPathError);
    }
    expect(safePath("css/site.css")).toBe("css/site.css");
    expect(safePath("...")).toBe("...");
    expect(new BadPathError("x", "y").code).toBe("bad_path");
  });
});

describe("ids", () => {
  test("shapes", () => {
    expect(newId()).toMatch(/^[0-9A-Za-z]{22}$/);
    expect(newAssetId()).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(Array.from({ length: 200 }, newId)).size).toBe(200);
  });
});

describe("limits", () => {
  test("page of 16 MiB + 1 is too large; nothing is written", async () => {
    const err = await make({ page: new Uint8Array(16 * 2 ** 20 + 1) }).catch((e) => e);
    expect(err).toBeInstanceOf(LimitError);
    expect(err.code).toBe("page_too_large");
    expect(db.query("SELECT count(*) AS n FROM artifacts").get()).toEqual({ n: 0 });
  });

  test("the page limit counts the page as sent: exactly pageBytes passes, one more does not", async () => {
    cfg = configFor({ FOLIO_LIMIT_PAGE_BYTES: "100" });
    const sent = (n: number) => new Uint8Array(n).fill(0x78); // "x...", so Folio wraps it in the skeleton
    const { id } = await make({ page: sent(100) });
    expect(getVersion(db, id)!.manifest["index.html"]!.size).toBeGreaterThan(100); // the wrapped page is stored
    const err = await make({ page: sent(101) }).catch((e) => e);
    expect(err.code).toBe("page_too_large");
  });

  test("512 files is too many, before any blob is written", async () => {
    const files = Array.from({ length: 512 }, (_, i) => ({ path: `f${i}.txt`, data: enc(String(i)) }));
    const err = await make({ files }).catch((e) => e);
    expect(err).toBeInstanceOf(LimitError);
    expect(err.code).toBe("too_many_files");
    expect(await Bun.file(join(dir, "blobs")).exists()).toBe(false);
  });

  test("511 files in a version is the cap, index.html included", async () => {
    const files = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${i}.txt`, data: enc(String(i)) }));
    const { id } = await make({ files: files(510) });
    expect(Object.keys(getVersion(db, id)!.manifest).length).toBe(511);
    const err = await publishVersion(db, cfg, id, { author: "t", baseVersion: 1, files: [{ path: "one-more.txt", data: enc("x") }] }).catch((e) => e);
    expect(err.code).toBe("too_many_files");
    expect(getArtifact(db, id)!.currentVersion).toBe(1);
  });

  test("file limits depend on the type; the cap is per class", async () => {
    cfg = configFor({ FOLIO_LIMIT_TEXT_BYTES: "10", FOLIO_LIMIT_BINARY_BYTES: "20", FOLIO_LIMIT_VIDEO_BYTES: "30" });
    const attempt = (path: string, size: number, contentType?: string) =>
      make({ files: [{ path, data: new Uint8Array(size), contentType }] }).then(() => "ok", (e) => e.code);
    expect(await attempt("a.css", 10)).toBe("ok");
    expect(await attempt("a.css", 11)).toBe("file_too_large");
    expect(await attempt("a.svg", 11)).toBe("file_too_large");
    expect(await attempt("a.json", 11)).toBe("file_too_large");
    expect(await attempt("a.png", 20)).toBe("ok");
    expect(await attempt("a.png", 21)).toBe("file_too_large");
    expect(await attempt("a.mp4", 30)).toBe("ok");
    expect(await attempt("a.mp4", 31)).toBe("file_too_large");
    expect(await attempt("a.dat", 11, "text/plain; charset=utf-8")).toBe("file_too_large");
  });

  test("an oversized stream leaves no version row", async () => {
    cfg = configFor({ FOLIO_LIMIT_BINARY_BYTES: "10" });
    const { id } = await make();
    const err = await publishVersion(db, cfg, id, {
      author: "t", baseVersion: 1, files: [{ path: "big.bin", data: streamOf(new Uint8Array(6), new Uint8Array(6)) }],
    }).catch((e) => e);
    expect(err).toBeInstanceOf(LimitError);
    expect(err.code).toBe("file_too_large");
    expect(listVersions(db, id).length).toBe(1);
    const created = await make({ files: [{ path: "big.bin", data: streamOf(new Uint8Array(11)) }] }).catch((e) => e);
    expect(created.code).toBe("file_too_large");
    expect(db.query("SELECT count(*) AS n FROM artifacts").get()).toEqual({ n: 1 });
  });
});

describe("list", () => {
  test("filters by id set and query, pages by cursor, skips the trash", async () => {
    const a = (await make({ page: page("Alpha"), description: "100% sure" })).id;
    const b = (await make({ page: page("Beta") })).id;
    const c = (await make({ page: page("Gamma") })).id;
    expect(listArtifacts(db, "all", { limit: 10 }).items.map((m) => m.id).sort()).toEqual([a, b, c].sort());
    expect(listArtifacts(db, [a, c], { limit: 10 }).items.map((m) => m.id).sort()).toEqual([a, c].sort());
    expect(listArtifacts(db, [], { limit: 10 }).items).toEqual([]);
    expect(listArtifacts(db, "all", { q: "bet", limit: 10 }).items.map((m) => m.id)).toEqual([b]);
    expect(listArtifacts(db, "all", { q: "100%", limit: 10 }).items.map((m) => m.id)).toEqual([a]);
    expect(listArtifacts(db, "all", { q: "%", limit: 10 }).items.map((m) => m.id)).toEqual([a]);

    const first = listArtifacts(db, "all", { limit: 2 });
    expect(first.items.length).toBe(2);
    expect(first.next).not.toBeNull();
    const second = listArtifacts(db, "all", { limit: 2, cursor: first.next! });
    expect(second.items.length).toBe(1);
    expect(second.next).toBeNull();
    expect([...first.items, ...second.items].map((m) => m.id).sort()).toEqual([a, b, c].sort());

    trashArtifact(db, b);
    expect(listArtifacts(db, "all", { limit: 10 }).items.map((m) => m.id)).not.toContain(b);
    expect(() => listArtifacts(db, "all", { limit: 10, cursor: "garbage" })).toThrow("invalid list cursor");
    expect(() => listArtifacts(db, "all", { limit: 0 })).toThrow(RangeError);
  });
});

describe("trash and purge", () => {
  test("trashed artifact is absent from listArtifacts; restore brings it back", async () => {
    const { id } = await make();
    trashArtifact(db, id);
    expect(getArtifact(db, id)!.deletedAt).not.toBeNull();
    expect(listArtifacts(db, "all", { limit: 10 }).items).toEqual([]);
    restoreArtifact(db, id);
    expect(listArtifacts(db, "all", { limit: 10 }).items.length).toBe(1);
    expect(() => trashArtifact(db, "nope")).toThrow(NotFoundError);
    expect(() => restoreArtifact(db, "nope")).toThrow(NotFoundError);
  });

  test("purgeTrash at +31 days removes rows and unshared blobs, keeps blobs another artifact uses", async () => {
    const shared = { path: "shared.js", data: enc("shared") };
    const a = await make({ page: page("A"), files: [shared, { path: "only-a.js", data: enc("only a") }] });
    const b = await make({ page: page("B"), files: [shared] });
    const ma = getVersion(db, a.id)!.manifest;
    const mb = getVersion(db, b.id)!.manifest;
    trashArtifact(db, a.id);

    expect(purgeTrash(db, cfg, new Date())).toEqual({ artifacts: 0, blobs: 0 }); // not 30 days yet
    expect(getArtifact(db, a.id)).not.toBeNull();

    const result = purgeTrash(db, cfg, inDays(31));
    expect(result.artifacts).toBe(1);
    expect(result.blobs).toBe(2); // A's page and only-a.js
    expect(getArtifact(db, a.id)).toBeNull();
    expect(getVersion(db, a.id, 1)).toBeNull();
    expect(getArtifact(db, b.id)).not.toBeNull();
    expect(hasBlob(dir, ma["only-a.js"]!.sha)).toBe(false);
    expect(hasBlob(dir, ma["index.html"]!.sha)).toBe(false);
    expect(hasBlob(dir, ma["shared.js"]!.sha)).toBe(true);
    for (const e of Object.values(mb)) expect(hasBlob(dir, e.sha)).toBe(true);
  });

  test("purge keeps a blob an old version, an asset or the CDN cache still names, and spares fresh orphans", async () => {
    const { id } = await make({ files: [{ path: "old.js", data: enc("old") }] });
    const oldSha = getVersion(db, id)!.manifest["old.js"]!.sha;
    await publishVersion(db, cfg, id, { author: "t", baseVersion: 1, files: [], remove: ["old.js"] });

    const { sha: assetSha } = await putBlobFor("asset");
    const { sha: posterSha } = await putBlobFor("poster");
    const { sha: cdnSha } = await putBlobFor("cdn");
    const { sha: orphanSha } = await putBlobFor("orphan");
    db.query("INSERT INTO assets (id, artifact_id, sha, content_type, size, uploader, filename, created_at, poster_sha) VALUES (?, ?, ?, 'a/b', 1, 't', 'f', 'now', ?)")
      .run(newAssetId(), id, assetSha, posterSha);
    db.query("INSERT INTO cdn_cache (url, sha, content_type, fetched_at) VALUES ('u', ?, 'a/b', 'now')").run(cdnSha);

    expect(purgeTrash(db, cfg, new Date()).blobs).toBe(0); // the orphan is under a day old
    expect(hasBlob(dir, orphanSha)).toBe(true);
    expect(purgeTrash(db, cfg, inDays(2)).blobs).toBe(1); // now it is collected; the rest stay
    expect(hasBlob(dir, orphanSha)).toBe(false);
    for (const sha of [oldSha, assetSha, posterSha, cdnSha]) expect(hasBlob(dir, sha)).toBe(true);
  });

  test("purge with no blobs directory is a no-op", () => {
    expect(purgeTrash(db, cfg, new Date())).toEqual({ artifacts: 0, blobs: 0 });
  });
});

async function putBlobFor(text: string) {
  const { putBlob } = await import("../src/store/blobs");
  return putBlob(dir, enc(text));
}
