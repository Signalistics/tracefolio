// The db capability's store: path grammar, document bodies, merge, the document cap, queries, leases
// and the change feed. Synchronous over a real SQLite file; no HTTP.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitChange, onChange, type ChangeEvent } from "../src/domain/changes";
import { collectionPath, DbError, docPath, pathProblem } from "../src/domain/db/paths";
import { runQuery, type Query, type Row } from "../src/domain/db/query";
import { acquireDoc, deleteDoc, getDoc, listDocs, setDoc, updateDoc } from "../src/domain/db/store";
import { openDb } from "../src/store/db";

let dir: string;
let db: Database;
let seq = 0;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-dbstore-"));
  db = openDb(dir);
});
afterAll(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

// A fresh artifact per test keeps documents, counts and leases apart.
function newArtifact(): string {
  const id = `art${String(++seq).padStart(19, "0")}`;
  const t = "2026-11-25T00:00:00.000Z";
  db.query("INSERT INTO artifacts (id, owner, title, current_version, created_at, updated_at) VALUES (?, 'bob', 't', 1, ?, ?)").run(id, t, t);
  return id;
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof DbError) return e.code;
    throw e;
  }
  return "no error";
}

describe("path grammar", () => {
  test("tasks is a collection, tasks/t1 a document", () => {
    expect(collectionPath("tasks")).toEqual(["tasks"]);
    expect(docPath("tasks/t1")).toEqual(["tasks", "t1"]);
    expect(collectionPath("boards/b1/columns")).toHaveLength(3);
    expect(docPath("data/users/u1/profile")).toHaveLength(4);
    expect(docPath("a-b_c.d~e:f@g+h/x")).toHaveLength(2);
    expect(codeOf(() => docPath("tasks"))).toBe("invalid_argument");
    expect(codeOf(() => collectionPath("tasks/t1"))).toBe("invalid_argument");
  });

  test.each([
    ["a//b", docPath, /empty segment/],
    ["", docPath, /empty/],
    ["/a/b", docPath, /empty segment/],
    ["a/b/", docPath, /empty segment/],
    ["a/..", docPath, /not allowed/],
    ["../a", collectionPath, /not allowed/],
    [".", collectionPath, /not allowed/],
    ["a b", collectionPath, /letters, digits/],
    ["tâsks", collectionPath, /letters, digits/],
    [Array.from({ length: 17 }, (_, i) => `s${i}`).join("/"), collectionPath, /17 segments/],
    ["a".repeat(201), collectionPath, /200 bytes/],
    [`${"a".repeat(200)}/${"b".repeat(200)}/${"c".repeat(200)}/${"d".repeat(200)}/${"e".repeat(200)}/f`, docPath, /1000 bytes/],
    ["tasks", docPath, /even number of segments.*has 1/],
    ["tasks/t1", collectionPath, /odd number of segments.*has 2/],
  ] as const)("%j is refused with the rule named", (path, build, rule) => {
    expect(codeOf(() => build(path))).toBe("invalid_argument");
    try {
      build(path);
    } catch (e) {
      expect((e as Error).message).toMatch(rule);
    }
  });

  test("a segment of exactly 200 bytes is fine; pathProblem is null for a good path", () => {
    expect(pathProblem("a".repeat(200), "collection")).toBeNull();
    expect(pathProblem(5, "document")).toMatch(/string/);
  });
});

describe("documents", () => {
  test("get of a missing document says exists: false", () => {
    const a = newArtifact();
    expect(getDoc(db, a, "tasks/none")).toEqual({ id: "none", exists: false });
  });

  test("set replaces, update merges", () => {
    const a = newArtifact();
    setDoc(db, a, "tasks/t1", { title: "x", nested: { a: 1, b: 2 }, tags: ["p", "q"], n: 1 }, "bob");
    expect(getDoc(db, a, "tasks/t1")).toEqual({ id: "t1", exists: true, version: 1, data: { title: "x", nested: { a: 1, b: 2 }, tags: ["p", "q"], n: 1 } });
    updateDoc(db, a, "tasks/t1", { nested: { b: 3, c: { d: 4 } }, tags: ["z"], n: null }, "bob");
    expect(getDoc(db, a, "tasks/t1")).toEqual({ id: "t1", exists: true, version: 2, data: { title: "x", nested: { a: 1, b: 3, c: { d: 4 } }, tags: ["z"], n: null } });
    setDoc(db, a, "tasks/t1", { only: true }, "alice");
    expect(getDoc(db, a, "tasks/t1")).toEqual({ id: "t1", exists: true, version: 3, data: { only: true } });
    const row = db.query("SELECT updated_by, parent FROM db_docs WHERE artifact_id = ? AND path = 'tasks/t1'").get(a);
    expect(row).toEqual({ updated_by: "alice", parent: "tasks" });
  });

  test("a __proto__ key stays an ordinary key through merge", () => {
    const a = newArtifact();
    setDoc(db, a, "c/d", JSON.parse('{"__proto__": {"x": 1}, "k": 1}'), "bob");
    updateDoc(db, a, "c/d", JSON.parse('{"__proto__": {"y": 2}}'), "bob");
    const data = getDoc(db, a, "c/d").data!;
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
    expect(JSON.stringify(data)).toBe('{"__proto__":{"x":1,"y":2},"k":1}');
  });

  test("update on missing rejects invalid_argument and creates nothing", () => {
    const a = newArtifact();
    expect(codeOf(() => updateDoc(db, a, "tasks/ghost", { a: 1 }, "bob"))).toBe("invalid_argument");
    expect(getDoc(db, a, "tasks/ghost").exists).toBe(false);
  });

  test("delete is idempotent and keeps nested docs", () => {
    const a = newArtifact();
    setDoc(db, a, "boards/b1", { n: 1 }, "bob");
    setDoc(db, a, "boards/b1/columns/c1", { n: 2 }, "bob");
    deleteDoc(db, a, "boards/b1");
    deleteDoc(db, a, "boards/b1");
    deleteDoc(db, a, "boards/never");
    expect(getDoc(db, a, "boards/b1").exists).toBe(false);
    expect(getDoc(db, a, "boards/b1/columns/c1").exists).toBe(true);
    setDoc(db, a, "boards/b1", { again: true }, "bob");
    expect(getDoc(db, a, "boards/b1").version).toBe(1);
  });

  test("bad bodies are refused", () => {
    const a = newArtifact();
    for (const bad of [[1], "s", null, 5, undefined, { f: () => 1 }, { n: NaN }, { n: undefined }, { d: new Date() }]) {
      expect(codeOf(() => setDoc(db, a, "c/d", bad, "bob"))).toBe("invalid_argument");
    }
    expect(codeOf(() => setDoc(db, a, "c", { a: 1 }, "bob"))).toBe("invalid_argument");
    expect(getDoc(db, a, "c/d").exists).toBe(false);
  });

  test("body over 256 KiB rejects; exactly 256 KiB is fine", () => {
    const a = newArtifact();
    const wrapper = JSON.stringify({ s: "" }).length;
    const limit = 256 * 1024;
    setDoc(db, a, "c/fits", { s: "x".repeat(limit - wrapper) }, "bob");
    expect(getDoc(db, a, "c/fits").exists).toBe(true);
    expect(codeOf(() => setDoc(db, a, "c/big", { s: "x".repeat(limit - wrapper + 1) }, "bob"))).toBe("invalid_argument");
    expect(getDoc(db, a, "c/big").exists).toBe(false);
  });

  test("an update that merges past the size limit rejects and keeps the old body", () => {
    const a = newArtifact();
    setDoc(db, a, "c/d", { a: "x".repeat(200 * 1024) }, "bob");
    expect(codeOf(() => updateDoc(db, a, "c/d", { b: "y".repeat(100 * 1024) }, "bob"))).toBe("invalid_argument");
    expect(getDoc(db, a, "c/d").version).toBe(1);
  });

  const nested = (levels: number): Record<string, unknown> => {
    let o: Record<string, unknown> = { leaf: 1 };
    for (let i = 1; i < levels; i++) o = { o };
    return o;
  };

  test("33 levels deep rejects; 32 is fine", () => {
    const a = newArtifact();
    setDoc(db, a, "c/ok", nested(32), "bob");
    expect(codeOf(() => setDoc(db, a, "c/deep", nested(33), "bob"))).toBe("invalid_argument");
    expect(codeOf(() => setDoc(db, a, "c/deeparr", { a: [[[nested(31)]]] }, "bob"))).toBe("invalid_argument");
  });
});

describe("document cap", () => {
  test("25,000th create ok, 25,001st quota_exceeded, update still ok", () => {
    const a = newArtifact();
    const t = "2026-11-25T00:00:00.000Z";
    const insert = db.query("INSERT INTO db_docs (artifact_id, path, parent, body, version, updated_at, updated_by) VALUES (?, ?, 'bulk', '{}', 1, ?, 'bob')");
    db.transaction(() => {
      for (let i = 0; i < 24_999; i++) insert.run(a, `bulk/d${i}`, t);
    })();
    setDoc(db, a, "extra/last", { n: 1 }, "bob");
    expect(codeOf(() => setDoc(db, a, "extra/overflow", { n: 1 }, "bob"))).toBe("quota_exceeded");
    expect(codeOf(() => acquireDoc(db, a, "extra/lease", { holder: "h" }, new Date()))).toBe("quota_exceeded");
    setDoc(db, a, "extra/last", { n: 2 }, "bob");
    updateDoc(db, a, "extra/last", { m: 3 }, "bob");
    expect(getDoc(db, a, "extra/last").data).toEqual({ n: 2, m: 3 });
    deleteDoc(db, a, "extra/last");
    setDoc(db, a, "extra/overflow", { n: 1 }, "bob");
    // another artifact is unaffected
    setDoc(db, newArtifact(), "extra/x", {}, "bob");
  });
});

describe("listDocs", () => {
  test("lists a collection's own documents only", () => {
    const a = newArtifact();
    setDoc(db, a, "tasks/b", { n: 2 }, "bob");
    setDoc(db, a, "tasks/a", { n: 1 }, "bob");
    setDoc(db, a, "tasks/a/notes/n1", { n: 3 }, "bob");
    setDoc(db, a, "other/z", { n: 4 }, "bob");
    const rows = listDocs(db, a, "tasks");
    expect(rows.map((r) => r.id).sort()).toEqual(["a", "b"]);
    expect(rows.find((r) => r.id === "a")).toEqual({ id: "a", path: "tasks/a", data: { n: 1 }, version: 1 });
    expect(listDocs(db, a, "tasks/a/notes").map((r) => r.id)).toEqual(["n1"]);
    expect(codeOf(() => listDocs(db, a, "tasks/a"))).toBe("invalid_argument");
  });
});

describe("queries", () => {
  const row = (id: string, data: Record<string, unknown>): Row => ({ id, data });
  const rows: Row[] = [
    row("d1", { v: 5, tag: "x", arr: [1, "a"] }),
    row("d2", { v: 10, tag: "y", arr: [] }),
    row("d3", { v: "5", tag: "x" }),
    row("d4", { v: null }),
    row("d5", { v: true }),
    row("d6", { other: 1 }),
    row("d7", { v: [5] }),
    row("d8", { v: { a: 1 } }),
  ];
  const ids = (q: Query) => runQuery(rows, q).map((r) => r.id);

  test.each([
    ["==", 5, ["d1"]],
    ["==", "5", ["d3"]],
    ["==", null, ["d4"]],
    ["==", [5], ["d7"]],
    ["==", { a: 1 }, ["d8"]],
    ["!=", 5, ["d2", "d3", "d4", "d5", "d7", "d8"]],
    ["<", 10, ["d1"]],
    ["<=", 10, ["d1", "d2"]],
    [">", 5, ["d2"]],
    [">=", 5, ["d1", "d2"]],
    ["<", "6", ["d3"]],
    [">=", true, ["d5"]],
    [">", false, ["d5"]],
    ["<=", null, ["d4"]],
    ["<", [9], []],
    ["in", [5, "5"], ["d1", "d3"]],
    ["in", [], []],
    ["not-in", [5, 10], ["d3", "d4", "d5", "d7", "d8"]],
    ["not-in", [], ["d1", "d2", "d3", "d4", "d5", "d7", "d8"]],
  ] as const)("v %s %j", (op, value, expected) => {
    expect(ids({ where: [["v", op, value]] })).toEqual([...expected]);
  });

  test("array-contains", () => {
    expect(ids({ where: [["arr", "array-contains", "a"]] })).toEqual(["d1"]);
    expect(ids({ where: [["arr", "array-contains", 1]] })).toEqual(["d1"]);
    expect(ids({ where: [["arr", "array-contains", "1"]] })).toEqual([]);
    expect(ids({ where: [["v", "array-contains", 5]] })).toEqual(["d7"]); // d1's v is the scalar 5, not an array
    expect(ids({ where: [["tag", "array-contains", "x"]] })).toEqual([]); // a scalar field is not an array
  });

  test("filters combine with and", () => {
    expect(ids({ where: [["tag", "==", "x"], ["v", "==", 5]] })).toEqual(["d1"]);
    expect(ids({ where: [] })).toHaveLength(8);
    expect(runQuery(rows)).toHaveLength(8);
  });

  test("a missing field matches no filter, != and not-in included", () => {
    expect(ids({ where: [["missing", "!=", 1]] })).toEqual([]);
    expect(ids({ where: [["missing", "not-in", [1]] ] })).toEqual([]);
  });

  test("missing field sorts last in either direction; id breaks ties", () => {
    const data = [row("b", { n: 2 }), row("a", { n: 2 }), row("c", { n: 1 }), row("e", {}), row("d", {}), row("f", { n: 3 })];
    expect(runQuery(data, { orderBy: ["n", "asc"] }).map((r) => r.id)).toEqual(["c", "a", "b", "f", "d", "e"]);
    expect(runQuery(data, { orderBy: ["n", "desc"] }).map((r) => r.id)).toEqual(["f", "a", "b", "c", "d", "e"]);
  });

  test("a mixed-type order field sorts null, boolean, number, string", () => {
    const data = [row("s", { k: "z" }), row("n", { k: 1 }), row("b", { k: false }), row("z", { k: null })];
    expect(runQuery(data, { orderBy: ["k", "asc"] }).map((r) => r.id)).toEqual(["z", "b", "n", "s"]);
  });

  test("default order by id ascending; limit applies after ordering", () => {
    const data = [row("b", { n: 1 }), row("a", { n: 2 }), row("c", { n: 0 })];
    expect(runQuery(data).map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(runQuery(data, { limit: 2 }).map((r) => r.id)).toEqual(["a", "b"]);
    expect(runQuery(data, { orderBy: ["n", "desc"], limit: 1 }).map((r) => r.id)).toEqual(["a"]);
    expect(data.map((r) => r.id)).toEqual(["b", "a", "c"]); // the input is not reordered
  });

  test("malformed top-level shapes are invalid_argument, never a TypeError", () => {
    const bad: unknown[] = [
      null, 5, "q", [], { orderBy: null }, { orderBy: 5 }, { orderBy: "n" }, { orderBy: [] }, { orderBy: ["n"] },
      { orderBy: ["n", "asc", "x"] }, { orderBy: [5, "asc"] }, { orderBy: ["n", null] },
      { where: null }, { where: 5 }, { where: "v" }, { where: [null] }, { where: [5] }, { where: ["v"] },
      { where: [["v", "=="]] }, { where: [["v", "==", 1, 2]] }, { where: [[5, "==", 1]] }, { where: [["v", 5, 1]] },
      { limit: null }, { limit: "5" },
    ];
    for (const q of bad) expect(codeOf(() => runQuery(rows, q as Query))).toBe("invalid_argument");
    expect(runQuery(rows, undefined)).toHaveLength(8);
    expect(runQuery(rows, {})).toHaveLength(8);
  });

  test("limits and shapes: limit 1001, 11 filters, 31 in-values, bad ops reject", () => {
    expect(codeOf(() => runQuery(rows, { limit: 1001 }))).toBe("invalid_argument");
    expect(codeOf(() => runQuery(rows, { limit: 0 }))).toBe("invalid_argument");
    expect(codeOf(() => runQuery(rows, { limit: 1.5 }))).toBe("invalid_argument");
    expect(runQuery(rows, { limit: 1000 })).toHaveLength(8);
    const f = (i: number) => ["v", "==", i] as [string, "==", number];
    expect(codeOf(() => runQuery(rows, { where: Array.from({ length: 11 }, (_, i) => f(i)) }))).toBe("invalid_argument");
    expect(codeOf(() => runQuery(rows, { where: Array.from({ length: 10 }, (_, i) => f(i)) }))).toBe("no error");
    expect(codeOf(() => runQuery(rows, { where: [["v", "in", Array.from({ length: 31 }, (_, i) => i)]] }))).toBe("invalid_argument");
    expect(codeOf(() => runQuery(rows, { where: [["v", "not-in", Array.from({ length: 30 }, (_, i) => i)]] }))).toBe("no error");
    expect(codeOf(() => runQuery(rows, { where: [["v", "in", 5]] }))).toBe("invalid_argument");
    expect(codeOf(() => runQuery(rows, { where: [["v", "like" as never, 5]] }))).toBe("invalid_argument");
    expect(codeOf(() => runQuery(rows, { where: [["", "==", 5]] }))).toBe("invalid_argument");
    expect(codeOf(() => runQuery(rows, { orderBy: ["v", "up" as never] }))).toBe("invalid_argument");
  });
});

describe("acquire", () => {
  const T0 = new Date("2026-11-25T12:00:00.000Z");
  const at = (ms: number) => new Date(T0.getTime() + ms);

  test("free is acquired and creates the document", () => {
    const a = newArtifact();
    const r = acquireDoc(db, a, "locks/l1", { holder: "h1", ttlMs: 5000 }, T0);
    expect(r).toEqual({ acquired: true, version: 1, expiresAt: "2026-11-25T12:00:05.000Z", holder: "h1" });
    expect(getDoc(db, a, "locks/l1")).toEqual({ id: "l1", exists: true, data: {}, version: 1 });
  });

  test("another holder is busy, told only the expiry", () => {
    const a = newArtifact();
    acquireDoc(db, a, "locks/l1", { holder: "h1", ttlMs: 5000 }, T0);
    const r = acquireDoc(db, a, "locks/l1", { holder: "h2", data: { stolen: true } }, at(1000));
    expect(r).toEqual({ acquired: false, expiresAt: "2026-11-25T12:00:05.000Z" });
    expect(getDoc(db, a, "locks/l1").data).toEqual({});
  });

  test("the same holder renews; a bare renewal leaves the version alone", () => {
    const a = newArtifact();
    acquireDoc(db, a, "locks/l1", { holder: "h1", ttlMs: 5000 }, T0);
    const r = acquireDoc(db, a, "locks/l1", { holder: "h1", ttlMs: 5000 }, at(2000));
    expect(r).toEqual({ acquired: true, version: 1, expiresAt: "2026-11-25T12:00:07.000Z", holder: "h1" });
    const busy = acquireDoc(db, a, "locks/l1", { holder: "h2" }, at(6000));
    expect(busy.expiresAt).toBe("2026-11-25T12:00:07.000Z");
  });

  test("an expired lease is taken over", () => {
    const a = newArtifact();
    acquireDoc(db, a, "locks/l1", { holder: "h1", ttlMs: 5000 }, T0);
    expect(acquireDoc(db, a, "locks/l1", { holder: "h2" }, at(5000)).acquired).toBe(true); // expiry instant is free
    expect(acquireDoc(db, a, "locks/l1", { holder: "h1" }, at(5001)).acquired).toBe(false);
  });

  test("ttlMs clamps to [1000, 600000]; absent or 0 means 30000", () => {
    const a = newArtifact();
    const ttl = (ttlMs: number | undefined, p: string) =>
      Date.parse(acquireDoc(db, a, p, { holder: "h", ttlMs }, T0).expiresAt!) - T0.getTime();
    expect(ttl(5, "l/a")).toBe(1000);
    expect(ttl(-7, "l/b")).toBe(1000);
    expect(ttl(10_000_000, "l/c")).toBe(600_000);
    expect(ttl(undefined, "l/d")).toBe(30_000);
    expect(ttl(0, "l/e")).toBe(30_000);
    expect(ttl(null as never, "l/g")).toBe(30_000);
    expect(ttl(2500, "l/f")).toBe(2500);
  });

  test("data merges on a grant, bumps the version, and is created with the document", () => {
    const a = newArtifact();
    setDoc(db, a, "locks/l1", { a: { x: 1 }, keep: true }, "bob");
    const r = acquireDoc(db, a, "locks/l1", { holder: "h1", data: { a: { y: 2 } } }, T0);
    expect(r.version).toBe(2);
    expect(getDoc(db, a, "locks/l1").data).toEqual({ a: { x: 1, y: 2 }, keep: true });
    const fresh = acquireDoc(db, a, "locks/l2", { holder: "h1", data: { owner: "h1" } }, T0);
    expect(fresh.version).toBe(1);
    expect(getDoc(db, a, "locks/l2").data).toEqual({ owner: "h1" });
  });

  test("a set keeps the lease; bad arguments reject", () => {
    const a = newArtifact();
    acquireDoc(db, a, "locks/l1", { holder: "h1", ttlMs: 5000 }, T0);
    setDoc(db, a, "locks/l1", { replaced: true }, "bob");
    expect(acquireDoc(db, a, "locks/l1", { holder: "h2" }, at(100)).acquired).toBe(false);
    expect(codeOf(() => acquireDoc(db, a, "locks/l1", { holder: "" }, T0))).toBe("invalid_argument");
    expect(codeOf(() => acquireDoc(db, a, "locks/l1", { holder: "h", data: [] as never }, T0))).toBe("invalid_argument");
    expect(codeOf(() => acquireDoc(db, a, "locks/l1", { holder: "h", ttlMs: "5" as never }, T0))).toBe("invalid_argument");
    expect(codeOf(() => acquireDoc(db, a, "locks", { holder: "h" }, T0))).toBe("invalid_argument");
  });
});

describe("change feed", () => {
  test("writes emit a db change after commit, and only for what changed", () => {
    const a = newArtifact();
    const seen: { artifactId: string; e: ChangeEvent; versionInDb: number | undefined }[] = [];
    const off = onChange((artifactId, e) => {
      seen.push({ artifactId, e, versionInDb: getDoc(db, a, "tasks/t1").version });
    });
    try {
      setDoc(db, a, "tasks/t1", { n: 1 }, "bob");
      updateDoc(db, a, "tasks/t1", { n: 2 }, "bob");
      acquireDoc(db, a, "tasks/t1", { holder: "h" }, new Date()); // bare grant: lease only
      acquireDoc(db, a, "tasks/t1", { holder: "h", data: { m: 1 } }, new Date());
      deleteDoc(db, a, "tasks/t1");
      deleteDoc(db, a, "tasks/t1"); // nothing to remove
      expect(codeOf(() => setDoc(db, a, "tasks/t1", [], "bob"))).toBe("invalid_argument");
      expect(codeOf(() => updateDoc(db, a, "tasks/ghost", {}, "bob"))).toBe("invalid_argument");
    } finally {
      off();
    }
    expect(seen.map((s) => s.artifactId)).toEqual([a, a, a, a]);
    expect(seen.every((s) => s.e.type === "db" && s.e.paths.join() === "tasks/t1")).toBe(true);
    expect(seen.map((s) => s.versionInDb)).toEqual([1, 2, 3, undefined]); // each saw its own committed write
    setDoc(db, a, "tasks/t1", { n: 9 }, "bob");
    expect(seen).toHaveLength(4); // unsubscribed
  });

  test("a failing listener neither breaks the write nor starves the others", () => {
    const a = newArtifact();
    const got: string[] = [];
    const offBad = onChange(() => {
      throw new Error("boom");
    });
    const offGood = onChange((id) => got.push(id));
    const log = console.error;
    console.error = () => {};
    try {
      setDoc(db, a, "c/d", { n: 1 }, "bob");
      emitChange(a, { type: "version", n: 2, author: "bob" });
    } finally {
      console.error = log;
      offBad();
      offGood();
    }
    expect(getDoc(db, a, "c/d").exists).toBe(true);
    expect(got).toEqual([a, a]);
  });
});

describe("lifetime", () => {
  test("deleting the artifact erases its documents", () => {
    const a = newArtifact();
    setDoc(db, a, "c/d", { n: 1 }, "bob");
    db.query("DELETE FROM artifacts WHERE id = ?").run(a);
    expect(db.query("SELECT COUNT(*) AS n FROM db_docs WHERE artifact_id = ?").get(a)).toEqual({ n: 0 });
  });
});
