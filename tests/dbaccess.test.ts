// The db capability's server half, reached through the runtime route the viewer shell relays to: the
// access rules applied around the store for each viewer, the arguments checked at the edge, the level
// an owner or an agent may act at, and `user.can("data.write")`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch } from "../src/bridge/dispatch";
import { CallError } from "../src/bridge/errors";
import { loadConfig, type Config } from "../src/config";
import { getDoc, setDoc } from "../src/domain/db/store";
import type { Viewer } from "../src/domain/identity";
import { viewerId } from "../src/domain/people";
import { createAgentToken } from "../src/domain/tokens";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

let dir: string;
let cfg: Config;
let srv: RunningServer;
let base: string;

const gateway = (user: string): Record<string, string> => ({ "Folio-Gateway-Key": "gw-key", "Remote-User": user });
const bob = gateway("bob");
const alice = gateway("alice");

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-dbaccess-"));
  cfg = loadConfig({
    FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "gw-key", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir,
    FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0",
  });
  srv = startQuietServer(cfg);
  base = `http://127.0.0.1:${srv.app.port}`;
});

afterAll(async () => {
  await srv.stop();
  await rm(dir, { recursive: true, force: true });
});

async function publishWith(capabilities: unknown = { db: {} }): Promise<string> {
  const form = new FormData();
  form.set("page", "<title>Db</title><p>hi</p>");
  form.set("capabilities", JSON.stringify(capabilities));
  const res = await fetch(`${base}/api/artifacts`, { method: "POST", headers: bob, body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

// A new version of the page with these capabilities, as the owner publishes it.
async function republishWith(id: string, baseVersion: number, capabilities: unknown): Promise<void> {
  const form = new FormData();
  form.set("page", `<title>Db</title><p>v${baseVersion + 1}</p>`);
  form.set("base_version", String(baseVersion));
  form.set("capabilities", JSON.stringify(capabilities));
  const res = await fetch(`${base}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: form });
  expect(res.status).toBe(200);
}

async function share(id: string, grants: { principal: string; level: string }[]): Promise<void> {
  const res = await fetch(`${base}/api/artifacts/${id}/grants`, {
    method: "PUT", headers: { ...bob, "Content-Type": "application/json" }, body: JSON.stringify({ grants }),
  });
  expect(res.status).toBe(200);
}

const getDocData = (id: string, path: string) => getDoc(srv.db, id, path).data;

const agentOf = (user: string) => ({ Authorization: `Bearer ${createAgentToken(srv.db, `bot-${user}-${Math.random().toString(36).slice(2, 8)}`, user)}` });

type Answer = { status: number; value?: unknown; error?: { code: string; message: string } };

async function call(id: string, cap: string, method: string, args: unknown[], headers: Record<string, string> = bob): Promise<Answer> {
  const res = await fetch(`${base}/api/artifacts/${id}/runtime`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ v: 1, cap, method, args }),
  });
  return { status: res.status, ...((await res.json()) as object) };
}

const db = (id: string, method: string, arg: unknown, headers?: Record<string, string>) => call(id, "db", method, [arg], headers);

async function value(answer: Promise<Answer>): Promise<unknown> {
  const a = await answer;
  if (a.status !== 200) throw new Error(`expected a value, got ${JSON.stringify(a)}`);
  return a.value;
}

async function refusal(answer: Promise<Answer>, code = "invalid_argument"): Promise<string> {
  const a = await answer;
  expect(a.status).toBe(400);
  expect(a.error?.code).toBe(code);
  return a.error!.message;
}

describe("reads and writes", () => {
  test("set, get, update, query and delete round-trip for the owner", async () => {
    const id = await publishWith();
    expect(await value(db(id, "set", { path: "tasks/t1", data: { done: false, n: 1 } }))).toBeNull();
    expect(await value(db(id, "update", { path: "tasks/t1", data: { done: true } }))).toBeNull();
    expect(await value(db(id, "set", { path: "tasks/t2", data: { done: false, n: 2 } }))).toBeNull();
    expect(await value(db(id, "get", { path: "tasks/t1" }))).toEqual({ id: "t1", exists: true, data: { done: true, n: 1 } });
    expect(await value(db(id, "query", { path: "tasks", where: [["done", "==", false]] }))).toEqual([{ id: "t2", data: { done: false, n: 2 } }]);
    expect(await value(db(id, "query", { path: "tasks", orderBy: ["n", "desc"], limit: 1 }))).toEqual([{ id: "t2", data: { done: false, n: 2 } }]);
    expect(await value(db(id, "delete", { path: "tasks/t1" }))).toBeNull();
    expect(await value(db(id, "get", { path: "tasks/t1" }))).toEqual({ id: "t1", exists: false });
    const lease = (await value(db(id, "acquire", { path: "locks/l1", holder: "tab-1", ttlMs: 5000 }))) as Record<string, unknown>;
    expect(lease).toMatchObject({ acquired: true, version: 1, holder: "tab-1" });
    expect(await value(db(id, "acquire", { path: "locks/l1", holder: "tab-2" }))).toEqual({ acquired: false, expiresAt: lease.expiresAt });
  });

  test("a view-level viewer reads shared documents and cannot write them", async () => {
    const id = await publishWith();
    await share(id, [{ principal: "user:alice", level: "comment" }]);
    await value(db(id, "set", { path: "tasks/t1", data: { a: 1 } }));
    expect(await value(db(id, "get", { path: "tasks/t1" }, alice))).toEqual({ id: "t1", exists: true, data: { a: 1 } });
    await refusal(db(id, "set", { path: "tasks/t1", data: { a: 2 } }, alice));
    await refusal(db(id, "update", { path: "tasks/t1", data: { a: 2 } }, alice));
    await refusal(db(id, "delete", { path: "tasks/t1" }, alice));
    await refusal(db(id, "acquire", { path: "tasks/t1", holder: "k" }, alice));
    expect(await value(db(id, "get", { path: "tasks/t1" }))).toEqual({ id: "t1", exists: true, data: { a: 1 } });
  });

  test("another viewer's private path is invisible and unwritable, and no answer names it", async () => {
    const id = await publishWith();
    await share(id, [{ principal: "user:alice", level: "admin" }]);
    const bobId = viewerId(cfg, id, "bob");
    const secret = `data/users/${bobId}/x`;
    setDoc(srv.db, id, secret, { diary: "private" }, "bob");
    const missing = await value(db(id, "get", { path: `data/users/${bobId}/never` }, alice));
    expect(await value(db(id, "get", { path: secret }, alice))).toEqual({ id: "x", exists: false });
    expect(missing).toEqual({ id: "never", exists: false }); // the same shape as a document that does not exist
    expect(await value(db(id, "query", { path: `data/users/${bobId}` }, alice))).toEqual([]);
    const messages = [
      await refusal(db(id, "set", { path: secret, data: { diary: "mine now" } }, alice)),
      await refusal(db(id, "update", { path: secret, data: { diary: "mine now" } }, alice)),
      await refusal(db(id, "delete", { path: secret }, alice)),
      await refusal(db(id, "acquire", { path: secret, holder: "k", data: { x: 1 } }, alice)),
    ];
    for (const m of messages) {
      expect(m).not.toContain(bobId);
      expect(m).not.toContain("data/users");
    }
    // The refusal is the same whether or not a document is there.
    expect(await refusal(db(id, "set", { path: `data/users/${bobId}/never`, data: {} }, alice))).toBe(messages[0]!);
    expect(await value(db(id, "get", { path: secret }))).toEqual({ id: "x", exists: true, data: { diary: "private" } });
    // Her own subtree is hers.
    const own = `data/users/${viewerId(cfg, id, "alice")}/p`;
    await value(db(id, "set", { path: own, data: { k: 1 } }, alice));
    expect(await value(db(id, "get", { path: own }, alice))).toEqual({ id: "p", exists: true, data: { k: 1 } });
    expect(await value(db(id, "get", { path: own }))).toEqual({ id: "p", exists: false }); // the owner included
  });

  test("query results are filtered per document, not gated on the collection", async () => {
    // The journal: nobody else reads journal, yet each viewer reads their own journal/<id> from a query on journal.
    const id = await publishWith({ db: { rules: [{ path: "journal", read: "self", write: "self" }, { path: "journal/{self}", read: "view", write: "interact" }] } });
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    const [bobId, kId] = [viewerId(cfg, id, "bob"), viewerId(cfg, id, "alice")];
    await value(db(id, "set", { path: `journal/${bobId}`, data: { by: "bob" } }));
    await value(db(id, "set", { path: `journal/${kId}`, data: { by: "alice" } }, alice));
    expect(await value(db(id, "query", { path: "journal" }, alice))).toEqual([{ id: kId, data: { by: "alice" } }]);
    expect(await value(db(id, "query", { path: "journal" }))).toEqual([{ id: bobId, data: { by: "bob" } }]);
    // The filter runs before the limit: the hidden document takes no slot.
    expect(await value(db(id, "query", { path: "journal", limit: 1 }, alice))).toEqual([{ id: kId, data: { by: "alice" } }]);
  });

  test("a read admin rule hides the document below admin", async () => {
    const id = await publishWith({ db: { rules: [{ path: "data/staff-only", read: "admin" }] } });
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    await value(db(id, "set", { path: "data/staff-only/memos/m1", data: { a: 1 } }));
    expect(await value(db(id, "get", { path: "data/staff-only/memos/m1" }, alice))).toEqual({ id: "m1", exists: false });
    expect(await value(db(id, "query", { path: "data/staff-only/memos" }, alice))).toEqual([]);
    expect(await value(db(id, "query", { path: "data/staff-only/memos" }))).toEqual([{ id: "m1", data: { a: 1 } }]);
  });

  test("an agent acts as its user", async () => {
    const id = await publishWith();
    const agent = agentOf("bob");
    await value(db(id, "set", { path: `data/users/${viewerId(cfg, id, "bob")}/p`, data: { a: 1 } }, agent));
    expect(await value(db(id, "get", { path: `data/users/${viewerId(cfg, id, "bob")}/p` }))).toEqual({ id: "p", exists: true, data: { a: 1 } });
  });
});

describe("asLevel", () => {
  test("an agent or the owner may lower the level", async () => {
    const id = await publishWith({ db: { rules: [{ path: "data/staff-only", read: "admin" }] } });
    await value(db(id, "set", { path: "data/staff-only/memos/m1", data: { a: 1 } }));
    const agent = agentOf("bob");
    expect(await value(db(id, "query", { path: "data/staff-only/memos", asLevel: "interact" }, agent))).toEqual([]);
    expect(await value(db(id, "query", { path: "data/staff-only/memos", asLevel: "admin" }, agent))).toHaveLength(1);
    expect(await value(db(id, "get", { path: "data/staff-only/memos/m1", asLevel: "interact" }))).toEqual({ id: "m1", exists: false });
    await refusal(db(id, "set", { path: "tasks/t1", data: {}, asLevel: "view" }, agent));
    expect(await value(db(id, "set", { path: "tasks/t1", data: {}, asLevel: "interact" }, agent))).toBeNull();
  });

  test("asLevel never raises, and a page viewer below owner may not pass it", async () => {
    const id = await publishWith();
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    await refusal(db(id, "get", { path: "tasks/t1", asLevel: "view" }, alice)); // a page viewer, even lowering
    await refusal(db(id, "get", { path: "tasks/t1", asLevel: "admin" }, agentOf("alice"))); // raising
    expect(await value(db(id, "get", { path: "tasks/t1", asLevel: "interact" }, agentOf("alice")))).toEqual({ id: "t1", exists: false });
    await refusal(db(id, "get", { path: "tasks/t1", asLevel: "comment" })); // a Folio level, not a db one
  });
});

describe("arguments are checked at the edge", () => {
  const bad: [method: string, args: unknown[]][] = [
    ["get", []], ["get", [1]], ["get", [null]], ["get", [[]]], ["get", [{}]], ["get", [{ path: "tasks/t1" }, {}]],
    ["get", [{ path: 5 }]], ["get", [{ path: "tasks" }]], ["get", [{ path: "a//b" }]], ["get", [{ path: "tasks/a b" }]],
    ["get", [{ path: "tasks/t1", extra: 1 }]], ["get", [{ path: "tasks/t1", asLevel: 3 }]], ["get", [{ path: "tasks/t1", asLevel: "god" }]],
    ["query", [{ path: "tasks/t1" }]], ["query", [{ path: "tasks", where: "x" }]], ["query", [{ path: "tasks", where: [["a", "~", 1]] }]],
    ["query", [{ path: "tasks", where: [["a", "=="]] }]], ["query", [{ path: "tasks", where: Array.from({ length: 11 }, () => ["a", "==", 1]) }]],
    ["query", [{ path: "tasks", where: [["a", "in", Array.from({ length: 31 }, (_, i) => i)]] }]], ["query", [{ path: "tasks", where: [["a", "in", 1]] }]],
    ["query", [{ path: "tasks", limit: 0 }]], ["query", [{ path: "tasks", limit: 1001 }]], ["query", [{ path: "tasks", limit: 1.5 }]],
    ["query", [{ path: "tasks", limit: "5" }]], ["query", [{ path: "tasks", orderBy: ["n"] }]], ["query", [{ path: "tasks", orderBy: "n" }]],
    ["set", [{ path: "tasks/t1" }]], ["set", [{ path: "tasks/t1", data: [1] }]], ["set", [{ path: "tasks/t1", data: "x" }]],
    ["update", [{ path: "tasks/t1", data: null }]], ["delete", [{ path: "tasks" }]],
    ["acquire", [{ path: "locks/l1" }]], ["acquire", [{ path: "locks/l1", holder: "" }]], ["acquire", [{ path: "locks/l1", holder: 7 }]],
    ["acquire", [{ path: "locks/l1", holder: null }]], ["acquire", [{ path: "locks/l1", holder: ["x"] }]], ["acquire", [{ path: "locks/l1", holder: { length: 1 } }]],
    ["acquire", [{ path: "locks/l1", holder: "h", ttlMs: true }]],
    ["acquire", [{ path: "locks/l1", holder: "h".repeat(201) }]], ["acquire", [{ path: "locks/l1", holder: "é".repeat(101) }]],
    ["acquire", [{ path: "locks/l1", holder: "h", ttlMs: "5" }]], ["acquire", [{ path: "locks/l1", holder: "h", data: [1] }]],
    ["nope", [{ path: "tasks/t1" }]], ["__proto__", [{ path: "tasks/t1" }]],
  ];
  test.each(bad)("%s %j is invalid_argument", async (method, args) => {
    const id = await publishWith();
    await refusal(call(id, "db", method, args));
  });

  test("a holder of exactly 200 bytes is accepted", async () => {
    const id = await publishWith();
    expect(await value(db(id, "acquire", { path: "locks/l1", holder: "é".repeat(100) }))).toMatchObject({ acquired: true });
  });

  test("the domain error codes pass through unchanged", async () => {
    const id = await publishWith();
    await refusal(db(id, "update", { path: "tasks/none", data: { a: 1 } })); // update needs the document
  });
});

describe("failures that are the server's", () => {
  test("stored rules that no longer parse are an internal error, not a 400", async () => {
    const id = await publishWith();
    srv.db.query("UPDATE versions SET capabilities = ? WHERE artifact_id = ?").run(JSON.stringify({ db: { rules: [{ path: "{self}" }] } }), id);
    const origError = console.error;
    console.error = () => {}; // the 500 is logged; keep the test output clean
    try {
      const a = await db(id, "get", { path: "tasks/t1" });
      expect(a.status).toBe(500);
      expect(a.error?.code).toBe("internal");
      expect((await call(id, "user", "can", ["data.write"])).status).toBe(500);
    } finally {
      console.error = origError;
    }
  });

  test("a read-only caller cannot write", async () => {
    const id = await publishWith();
    const viewer: Viewer = { kind: "user", name: "bob", groups: [] };
    const run = (method: string, arg: unknown) => dispatch(srv.db, cfg, viewer, id, 1, { cap: "db", method, args: [arg] }, { readOnly: true });
    expect(await run("get", { path: "tasks/t1" })).toEqual({ id: "t1", exists: false });
    for (const [method, arg] of [["set", { path: "tasks/t1", data: {} }], ["update", { path: "tasks/t1", data: {} }], ["delete", { path: "tasks/t1" }], ["acquire", { path: "tasks/t1", holder: "h" }]] as const) {
      const err = await run(method, arg).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(CallError);
      expect((err as CallError).code).toBe("not_granted");
    }
  });
});

describe("access lost between the route's check and the call", () => {
  // dispatch trusts the route's level check, so a viewer with no access here is that race.
  test("db calls and can(\"data.write\") reject revoked, not internal", async () => {
    const id = await publishWith();
    const stranger: Viewer = { kind: "user", name: "nobody", groups: [] };
    const run = (cap: string, method: string, args: unknown[]) =>
      dispatch(srv.db, cfg, stranger, id, 1, { cap, method, args }, { readOnly: false }).then(() => null, (e: unknown) => e);
    for (const err of [await run("db", "get", [{ path: "tasks/t1" }]), await run("user", "can", ["data.write"])]) {
      expect(err).toBeInstanceOf(CallError);
      expect((err as CallError).code).toBe("revoked");
    }
    expect(await run("user", "can", ["files.write"])).toBeNull(); // resolved false: no error to map
  });
});

describe("user.can", () => {
  test("every name is answered: the action table at its boundary level, false for any other", async () => {
    const id = await publishWith();
    const can = async (name: string, headers: Record<string, string>) => value(call(id, "user", "can", [name], headers));
    await share(id, [{ principal: "user:alice", level: "view" }]);
    for (const name of ["comments.read", "comments.write"]) expect([name, await can(name, alice)]).toEqual([name, false]);
    await share(id, [{ principal: "user:alice", level: "comment" }]);
    for (const name of ["comments.read", "comments.write"]) expect([name, await can(name, alice)]).toEqual([name, true]);
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    for (const name of ["files.write", "assets.write", "people.add", "comments.moderate", "nope", "", "data.read"]) expect([name, await can(name, alice)]).toEqual([name, false]);
    await share(id, [{ principal: "user:alice", level: "admin" }]);
    expect(await can("files.write", alice)).toBe(true);
    expect(await can("assets.write", alice)).toBe(true);
    expect(await can("comments.moderate", alice)).toBe(true);
    expect(await can("people.add", alice)).toBe(false);
    expect(await can("nope", alice)).toBe(false);
    expect(await can("people.add", bob)).toBe(true);
    expect(await can("nope", bob)).toBe(false);
    expect(await can("people.add", agentOf("bob"))).toBe(true); // an agent acts as its user
  });

  test("data.write follows the root rule for the viewer's db level", async () => {
    const id = await publishWith();
    await share(id, [{ principal: "user:alice", level: "comment" }]);
    expect(await value(call(id, "user", "can", ["data.write"]))).toBe(true);
    expect(await value(call(id, "user", "can", ["data.write"], alice))).toBe(false);
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    expect(await value(call(id, "user", "can", ["data.write"], alice))).toBe(true);

    const locked = await publishWith({ db: { rules: [{ path: "", write: "admin" }] } });
    await share(locked, [{ principal: "user:alice", level: "interact" }]);
    expect(await value(call(locked, "user", "can", ["data.write"], alice))).toBe(false);
    expect(await value(call(locked, "user", "can", ["data.write"]))).toBe(true);
  });
});

// Any viewer can open an older version (the picker, ?v=), and the shell sends that version with every
// call. What the owner retired in a newer version stays retired there: the declaration in force is the
// current version's, and an old page's code meets the new rules.
describe("an older version follows the current declaration", () => {
  test("a rule tightened in v2 keeps a v1 view out", async () => {
    const id = await publishWith({ db: {} });
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    setDoc(srv.db, id, "feedback/s1", { note: "alice may read this in v1" }, "bob");
    expect(await value(db(id, "get", { path: "feedback/s1" }, alice))).toMatchObject({ exists: true });
    await republishWith(id, 1, { db: { rules: [{ path: "feedback", read: "admin", write: "admin" }] } });
    expect(await value(db(id, "get", { path: "feedback/s1" }, alice))).toEqual({ id: "s1", exists: false });
    expect(await value(db(id, "query", { path: "feedback" }, alice))).toEqual([]);
    await refusal(db(id, "set", { path: "feedback/s2", data: { note: "x" } }, alice));
    expect(await value(call(id, "user", "can", ["data.write"], alice))).toBe(true); // the root rule is unchanged
  });

  // v1 declares db with write open to View; v2 declares none. v1 still serves db (what a version serves
  // is its own declaration), but the rules in force are the current version's, and it has none: refused.
  test("when the current version declares no db, every db call from an older version is unavailable", async () => {
    const id = await publishWith({ db: { rules: [{ path: "", write: "view" }] } });
    await share(id, [{ principal: "user:alice", level: "view" }]);
    await value(db(id, "set", { path: "feedback/s1", data: { a: 1 } }));
    expect(await value(db(id, "get", { path: "feedback/s1" }, alice))).toMatchObject({ exists: true });
    expect(await value(call(id, "user", "can", ["data.write"], alice))).toBe(true);
    await republishWith(id, 1, { sample: {} });
    for (const headers of [alice, bob, agentOf("bob")]) {
      await refusal(db(id, "get", { path: "feedback/s1" }, headers), "unavailable");
      await refusal(db(id, "query", { path: "feedback" }, headers), "unavailable");
      await refusal(db(id, "set", { path: "feedback/s2", data: { a: 2 } }, headers), "unavailable");
      await refusal(db(id, "update", { path: "feedback/s1", data: { a: 2 } }, headers), "unavailable");
      await refusal(db(id, "delete", { path: "feedback/s1" }, headers), "unavailable");
      await refusal(db(id, "acquire", { path: "feedback/s1", holder: "h" }, headers), "unavailable");
      expect(await value(call(id, "user", "can", ["data.write"], headers))).toBe(false);
    }
    expect(await value(call(id, "user", "can", ["files.write"]))).toBe(true); // other names are unaffected
    expect(getDocData(id, "feedback/s1")).toEqual({ a: 1 }); // nothing was written, changed or deleted
  });

  test("a later version that declares db again puts the current rules back in force", async () => {
    const id = await publishWith({ db: { rules: [{ path: "", write: "view" }] } });
    await share(id, [{ principal: "user:alice", level: "view" }]);
    await republishWith(id, 1, { sample: {} });
    await refusal(db(id, "get", { path: "feedback/s1" }, alice), "unavailable");
    await republishWith(id, 2, { db: { rules: [{ path: "", write: "admin" }] } });
    expect(await value(db(id, "get", { path: "feedback/s1" }, alice))).toEqual({ id: "s1", exists: false });
    await refusal(db(id, "set", { path: "feedback/s1", data: { a: 1 } }, alice)); // v3's rule: admin writes, not View
    expect(await value(db(id, "set", { path: "feedback/s1", data: { a: 1 } }))).toBeNull();
    expect(await value(call(id, "user", "can", ["data.write"], alice))).toBe(false);
  });

  test("a scope dropped in v2 stops a v1 view showing it", async () => {
    const id = await publishWith({ db: {}, user: { scopes: ["profile", "email"] } });
    await share(id, [{ principal: "user:alice", level: "view" }]);
    const asAlice = { ...alice, "Remote-Name": "Alice", "Remote-Email": "alice@example.com" };
    expect(await value(call(id, "user", "me", [], asAlice))).toMatchObject({ name: "Alice", email: "alice@example.com" });
    await republishWith(id, 1, { db: {}, user: { scopes: ["profile"] } });
    expect(await value(call(id, "user", "me", [], asAlice))).toMatchObject({ name: "Alice", email: null });
    const aliceId = viewerId(cfg, id, "alice");
    expect((await value(call(id, "user", "profiles", [[aliceId]], bob)) as Record<string, { email: string | null }>)[aliceId]!.email).toBeNull();
    await republishWith(id, 2, { db: {} }); // no user at all: no identity either
    expect(await value(call(id, "user", "me", [], asAlice))).toMatchObject({ id: null, name: "", email: null });
  });
});
