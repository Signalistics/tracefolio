// Browser storage for opaque pages, without a browser: the domain rules (one JSON object per viewer,
// artifact, area and tab; the 5 MiB count; the 24 h session expiry), the snapshot the content port
// puts in a page, and the bridge's one write call.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallError } from "../src/bridge/errors";
import { dispatch, serveList } from "../src/bridge/dispatch";
import { loadConfig, type Config } from "../src/config";
import { createArtifact } from "../src/domain/artifacts";
import type { Viewer } from "../src/domain/identity";
import {
  MAX_STORAGE_OPS, STORAGE_QUOTA_BYTES, StorageError, applyStorageOps, parseStorageOps, purgeSessions, readStorage, areaBytes, entryBytes, type StorageArea, type StorageData, type StorageOp,
} from "../src/domain/storage";
import { createAgentToken } from "../src/domain/tokens";
import { mintViewToken } from "../src/domain/viewtoken";
import { contentHandler } from "../src/http/content";
import { uiPages } from "../src/http/ui";
import { openDb } from "../src/store/db";

let dir: string;
let db: Database;
let cfg: Config;
let handle: (req: Request) => Promise<Response>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-storage-"));
  cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
  handle = contentHandler(db, cfg);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const TAB = "A".repeat(22);
const OTHER_TAB = "B".repeat(22);
const enc = (s: string) => new TextEncoder().encode(s);

// Leaves the area exactly `data` (a clear, then a set for each item), as a page that holds that state would.
const sets = (data: StorageData): StorageOp[] => Object.entries(data).map(([k, v]) => ["set", k, v]);
function put(viewer: string, id: string, area: StorageArea, tab: string | null, data: StorageData, now?: Date): void {
  applyStorageOps(db, viewer, id, area, tab, [["clear"], ...sets(data)], now);
}

async function newArtifact(page = "<!doctype html><html><head><title>S</title></head><body>x</body></html>"): Promise<string> {
  return (await createArtifact(db, cfg, { owner: "bob", author: "bob", page: enc(page), files: [] })).id;
}

describe("the domain", () => {
  test("a write comes back on read, per area", async () => {
    const id = await newArtifact();
    put("bob", id, "local", null, { a: "1" });
    put("bob", id, "session", TAB, { b: "2" });
    expect(readStorage(db, "bob", id, TAB)).toEqual({ local: { a: "1" }, session: { b: "2" } });
    expect(readStorage(db, "bob", id, null)).toEqual({ local: { a: "1" }, session: {} });
  });

  test("ops are applied by key, in order, to what is stored now", async () => {
    const id = await newArtifact();
    put("bob", id, "local", null, { a: "1", b: "2", c: "3" });
    // Another view wrote d meanwhile; this view's ops touch only what it changed.
    applyStorageOps(db, "bob", id, "local", null, [["set", "d", "4"]]);
    applyStorageOps(db, "bob", id, "local", null, [["set", "a", "x"], ["remove", "b"], ["remove", "nope"], ["set", "e", "5"], ["set", "e", "6"]]);
    expect(readStorage(db, "bob", id, null).local).toEqual({ a: "x", c: "3", d: "4", e: "6" });
    applyStorageOps(db, "bob", id, "local", null, [["clear"], ["set", "z", "1"]]); // order matters: the clear comes first
    expect(readStorage(db, "bob", id, null).local).toEqual({ z: "1" });
    applyStorageOps(db, "bob", id, "local", null, [["set", "y", "1"], ["clear"]]);
    expect(readStorage(db, "bob", id, null).local).toEqual({});
  });

  test("two writers' keys both survive, and an item named __proto__ is kept", async () => {
    const id = await newArtifact();
    applyStorageOps(db, "bob", id, "local", null, [["set", "one", "1"], ["set", "__proto__", "p"]]);
    applyStorageOps(db, "bob", id, "local", null, [["set", "two", "2"]]);
    expect(Object.entries(readStorage(db, "bob", id, null).local).sort()).toEqual([["__proto__", "p"], ["one", "1"], ["two", "2"]]);
  });

  test("the quota is checked on the merged result, all or nothing", async () => {
    const id = await newArtifact();
    const half = STORAGE_QUOTA_BYTES / 2;
    put("bob", id, "local", null, { first: "x".repeat(half - 20) });
    // Each op alone would fit, together they do not: nothing at all is applied (the small set before them too).
    const together: StorageOp[] = [["set", "small", "1"], ["set", "more", "y".repeat(8)]];
    expect(() => applyStorageOps(db, "bob", id, "local", null, together)).toThrow(expect.objectContaining({ code: "quota_exceeded" }));
    expect(Object.keys(readStorage(db, "bob", id, null).local)).toEqual(["first"]);
    // The same ops fit once the merged result is smaller: a remove in the same list frees the room.
    applyStorageOps(db, "bob", id, "local", null, [["remove", "first"], ...together]);
    expect(Object.keys(readStorage(db, "bob", id, null).local)).toEqual(["small", "more"]);
  });

  test("ops are checked as a list of well-formed ops, at most MAX_STORAGE_OPS", () => {
    const bad = (x: unknown) => { try { parseStorageOps(x); return "ok"; } catch (e) { return (e as StorageError).code; } };
    expect(bad([["set", "a", "1"], ["remove", "a"], ["clear"]])).toBe("ok");
    expect(bad([])).toBe("ok");
    for (const x of ["set", {}, [["set", "a"]], [["set", "a", 1]], [["set", 1, "a"]], [["remove"]], [["remove", "a", "b"]], [["clear", "a"]], [["wipe"]], ["set"], [null], [[]]]) {
      expect(bad(x)).toBe("invalid_argument");
    }
    expect(bad(Array.from({ length: MAX_STORAGE_OPS }, () => ["clear"]))).toBe("ok");
    expect(bad(Array.from({ length: MAX_STORAGE_OPS + 1 }, () => ["clear"]))).toBe("invalid_argument");
  });

  test("a write to a session area gone idle starts from empty, not from what expired", async () => {
    const id = await newArtifact();
    const t0 = new Date("2026-11-25T00:00:00.000Z");
    put("bob", id, "session", TAB, { old: "1" }, t0);
    applyStorageOps(db, "bob", id, "session", TAB, [["set", "new", "1"]], new Date(t0.getTime() + 25 * 3_600_000));
    expect(readStorage(db, "bob", id, TAB, new Date(t0.getTime() + 25 * 3_600_000)).session).toEqual({ new: "1" });
  });

  test("a write replaces the area, and an empty one leaves nothing", async () => {
    const id = await newArtifact();
    put("bob", id, "local", null, { a: "1", b: "2" });
    put("bob", id, "local", null, { b: "3" });
    expect(readStorage(db, "bob", id, null).local).toEqual({ b: "3" });
    put("bob", id, "local", null, {});
    expect(readStorage(db, "bob", id, null).local).toEqual({});
    expect(db.query("SELECT count(*) AS n FROM page_storage").get()).toEqual({ n: 0 });
  });

  test("viewers, artifacts and tabs are apart", async () => {
    const [one, two] = [await newArtifact(), await newArtifact()];
    put("bob", one, "local", null, { mine: "t" });
    put("bob", one, "session", TAB, { mine: "t" });
    expect(readStorage(db, "alice", one, TAB)).toEqual({ local: {}, session: {} });
    expect(readStorage(db, "bob", two, TAB)).toEqual({ local: {}, session: {} });
    expect(readStorage(db, "bob", one, OTHER_TAB)).toEqual({ local: { mine: "t" }, session: {} });
  });

  test("a session write needs a tab", async () => {
    const id = await newArtifact();
    expect(() => put("bob", id, "session", null, { a: "1" })).toThrow(/names its tab/);
  });

  test("the count is UTF-16 units times two over keys and values, and the limit is 5 MiB", async () => {
    expect(entryBytes("\u{1F600}", "")).toBe(2 * 2); // one character, two UTF-16 units
    expect(areaBytes(Object.entries({ ab: "cde", "\u{1F600}": "" }))).toBe(2 * (2 + 3) + 2 * 2);
    const id = await newArtifact();
    const half = STORAGE_QUOTA_BYTES / 2;
    put("bob", id, "local", null, { k: "x".repeat(half - 1) }); // exactly the limit, kept
    expect(areaBytes(Object.entries(readStorage(db, "bob", id, null).local))).toBe(STORAGE_QUOTA_BYTES);
    expect(() => put("bob", id, "local", null, { k: "x".repeat(half) })).toThrow(expect.objectContaining({ code: "quota_exceeded" })); // one unit over
  });

  test("a write over the quota is refused and changes nothing", async () => {
    const id = await newArtifact();
    put("bob", id, "local", null, { good: "state" });
    const over = () => put("bob", id, "local", null, { k: "x".repeat(STORAGE_QUOTA_BYTES / 2) });
    expect(over).toThrow(expect.objectContaining({ code: "quota_exceeded" }));
    expect(readStorage(db, "bob", id, null).local).toEqual({ good: "state" });
  });

  test("stale session rows purged", async () => {
    const id = await newArtifact();
    const t0 = new Date("2026-11-25T00:00:00.000Z");
    const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);
    put("bob", id, "session", TAB, { old: "1" }, t0);
    put("bob", id, "session", OTHER_TAB, { fresh: "1" }, at(20));
    put("bob", id, "local", null, { keep: "1" }, t0);
    // Idle for 24 h: not read any more, even before the purge runs.
    expect(readStorage(db, "bob", id, TAB, at(25)).session).toEqual({});
    expect(readStorage(db, "bob", id, TAB, at(23)).session).toEqual({ old: "1" });
    expect(purgeSessions(db, at(25))).toBe(1);
    expect(readStorage(db, "bob", id, OTHER_TAB, at(25))).toEqual({ local: { keep: "1" }, session: { fresh: "1" } });
    expect(purgeSessions(db, at(25 * 24))).toBe(1);
    expect(readStorage(db, "bob", id, OTHER_TAB, at(25 * 24)).local).toEqual({ keep: "1" });
  });

  test("deleting the artifact deletes its storage", async () => {
    const id = await newArtifact();
    put("bob", id, "local", null, { a: "1" });
    db.run("DELETE FROM artifacts WHERE id = ?", [id]);
    expect(db.query("SELECT count(*) AS n FROM page_storage").get()).toEqual({ n: 0 });
  });
});

describe("the snapshot in the page", () => {
  const token = (id: string, viewer = "bob") => mintViewToken(cfg, { artifactId: id, version: 1, user: viewer, epoch: 0 });
  const get = (id: string, query = "", viewer = "bob") => handle(new Request(`http://content.test/v/${token(id, viewer)}/index.html${query}`));
  // The snapshot as the page's own script would see it, taken from the one injected script before the runtime.
  const snapshotOf = async (res: Response) => {
    const html = await res.text();
    const m = /<script>window\.__folioStorage=([^<]*)<\/script><script src="\/_runtime\//.exec(html);
    expect(m).not.toBeNull();
    const { local, session, tab } = new Function(`return ${m![1]}`)() as { local: [string, string][]; session: [string, string][]; tab: string | null };
    return { local: Object.fromEntries(local), session: Object.fromEntries(session), tab };
  };

  test("is the viewer's own, just before the runtime, never cached", async () => {
    const id = await newArtifact();
    put("bob", id, "local", null, { a: "1" });
    put("bob", id, "session", TAB, { b: "2" });
    const res = await get(id, `?tab=${TAB}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await snapshotOf(res)).toEqual({ local: { a: "1" }, session: { b: "2" }, tab: TAB });
  });

  test("another viewer gets none of it, with or without the tab", async () => {
    const id = await newArtifact();
    put("bob", id, "local", null, { secret: "bob's" });
    put("bob", id, "session", TAB, { secret: "bob's" });
    const res = await get(id, `?tab=${TAB}`, "alice");
    const html = await res.text();
    expect(html).not.toContain("bob's");
    expect(await snapshotOf(new Response(html))).toEqual({ local: {}, session: {}, tab: TAB });
  });

  test.each(["", "?tab=short", `?tab=${"A".repeat(23)}`, `?tab=${"A".repeat(21)}!`])("tab %p is ignored", async (query) => {
    const id = await newArtifact();
    put("bob", id, "session", TAB, { b: "2" });
    const snap = await snapshotOf(await get(id, query));
    expect(snap.session).toEqual({});
    expect(snap.tab).toBeNull();
  });

  test("a stored value cannot close the script", async () => {
    const id = await newArtifact();
    const nasty = { ["__proto__"]: "kept", "</script><img src=x onerror=alert(1)>": "<!-- <script>", amp: "&lt; \u2028 \u2029 > café \u{1F600} \ud800 \"\\" };
    put("bob", id, "local", null, nasty);
    const res = await get(id);
    const html = await res.text();
    const script = html.slice(html.indexOf("<script>window.__folioStorage"), html.indexOf('<script src="/_runtime'));
    expect(script.match(/</g)).toHaveLength(2); // its own opening and closing tags only
    expect(script).not.toContain("<!--");
    expect(/^[\x20-\x7e]*$/.test(script)).toBe(true); // ASCII only, so no charset or line terminator can matter
    expect(await snapshotOf(new Response(html))).toEqual({ local: nasty, session: {}, tab: null });
  });

  test("a page that is not UTF-8 gets the same ASCII snapshot", async () => {
    const id = (await createArtifact(db, cfg, {
      owner: "bob", author: "bob", page: Uint8Array.from(Buffer.from("<head><title>\xe9</title></head>", "latin1")), files: [],
    })).id;
    put("bob", id, "local", null, { a: "é" });
    expect((await snapshotOf(await get(id))).local).toEqual({ a: "é" });
  });
});

describe("the bridge's write", () => {
  const bob: Viewer = { kind: "user", name: "bob", groups: [] };
  const alice: Viewer = { kind: "user", name: "alice", groups: [] };
  const write = (viewer: Viewer, id: string, args: unknown[], readOnly = false) =>
    dispatch(db, cfg, viewer, id, 1, { cap: "storage", method: "write", args }, { readOnly });
  async function refused(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (e) {
      expect(e).toBeInstanceOf(CallError);
      return (e as CallError).code;
    }
    return "no error";
  }

  test("needs no declaration, and is not something a page can use()", async () => {
    const id = await newArtifact();
    expect(serveList(db, bob, id, 1)).not.toContain("storage");
    expect(await write(bob, id, ["local", null, [["set", "a", "1"]]])).toBeNull();
    expect(readStorage(db, "bob", id, null).local).toEqual({ a: "1" });
  });

  test("writes as the acting user, and a session write lands on its tab", async () => {
    const id = await newArtifact();
    createAgentToken(db, "bot", "bob");
    await write({ kind: "agent", name: "bot", actsFor: "bob" }, id, ["session", TAB, [["set", "s", "1"]]]);
    await write(alice, id, ["session", TAB, [["set", "s", "k"]]]);
    expect(readStorage(db, "bob", id, TAB).session).toEqual({ s: "1" });
    expect(readStorage(db, "alice", id, TAB).session).toEqual({ s: "k" });
  });

  test.each([
    ["area", ["both", null, []]],
    ["tab", ["session", "short", []]],
    ["missing tab", ["session", null, []]],
    ["ops", ["local", null, { a: "1" }]],
    ["op", ["local", null, [["set", "a", 1]]]],
    ["unknown op", ["local", null, [["wipe"]]]],
    ["op count", ["local", null, Array.from({ length: MAX_STORAGE_OPS + 1 }, () => ["clear"])]],
    ["arity", ["local", null]],
  ])("a bad %s is invalid_argument", async (_, args) => {
    const id = await newArtifact();
    expect(await refused(write(bob, id, args))).toBe("invalid_argument");
  });

  test("over the quota on the merged result is quota_exceeded, and nothing is applied", async () => {
    const id = await newArtifact();
    await write(bob, id, ["local", null, [["set", "good", "1"]]]);
    expect(await refused(write(bob, id, ["local", null, [["set", "k", "x".repeat(STORAGE_QUOTA_BYTES / 2)]]]))).toBe("quota_exceeded");
    expect(readStorage(db, "bob", id, null).local).toEqual({ good: "1" });
  });

  test("a read-only copy cannot write, and an unknown method is refused", async () => {
    const id = await newArtifact();
    expect(await refused(write(bob, id, ["local", null, [["set", "a", "1"]]], true))).toBe("not_granted");
    expect(readStorage(db, "bob", id, null).local).toEqual({});
    expect(await refused(dispatch(db, cfg, bob, id, 1, { cap: "storage", method: "read", args: [] }, { readOnly: false }))).toBe("invalid_argument");
  });
});

describe("the tab id rule the shell imports", () => {
  test("is the domain's own file, served as it is at /ui/tabid.js, with the shell's headers", async () => {
    const res = await uiPages(cfg).file("tabid.js");
    expect(res).not.toBeNull();
    expect(res!.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(res!.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(await res!.text()).toBe(await Bun.file(join(import.meta.dir, "..", "src", "domain", "tabid.js")).text());
    expect(await Bun.file(join(import.meta.dir, "..", "src", "ui", "tabid.js")).exists()).toBe(false); // no copy beside the shell
  });

  test("the shell's import of it is the one name that file is served under", async () => {
    expect(await Bun.file(join(import.meta.dir, "..", "src", "ui", "shell.js")).text()).toContain('from "./tabid.js"');
    expect(await uiPages(cfg).file("nope.js")).toBeNull();
    expect(await uiPages(cfg).file("../domain/tabid.js")).toBeNull();
  });
});
