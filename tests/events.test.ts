// The event stream a viewer shell follows (GET /api/artifacts/:id/events), read as raw SSE over HTTP:
// new versions, db writes filtered to what the stream's viewer may read, comment changes for a viewer
// who may read comments, the ping, and the revoke.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import * as changes from "../src/domain/changes";
import { setDoc } from "../src/domain/db/store";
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
const WAIT_MS = 5_000;
setDefaultTimeout(15_000);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-events-"));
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

async function publishWith(capabilities?: unknown): Promise<string> {
  const form = new FormData();
  form.set("page", "<title>Events</title><p>v1</p>");
  if (capabilities !== undefined) form.set("capabilities", JSON.stringify(capabilities));
  const res = await fetch(`${base}/api/artifacts`, { method: "POST", headers: bob, body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function republish(id: string, baseVersion: number, headers: Record<string, string>): Promise<void> {
  const form = new FormData();
  form.set("page", `<title>Events</title><p>v${baseVersion + 1}</p>`);
  form.set("base_version", String(baseVersion));
  const res = await fetch(`${base}/api/artifacts/${id}/versions`, { method: "POST", headers, body: form });
  expect(res.status).toBe(200);
}

async function setGrants(id: string, grants: { principal: string; level: string }[]): Promise<void> {
  const res = await fetch(`${base}/api/artifacts/${id}/grants`, {
    method: "PUT", headers: { ...bob, "Content-Type": "application/json" }, body: JSON.stringify({ grants }),
  });
  expect(res.status).toBe(200);
}

type Stream = {
  res: Response;
  events: { event: string; data: unknown }[];
  comments: string[];
  done: boolean;
  close: () => void;
};

// Reads the stream in the background, block by block, until the server ends it or the test closes it.
async function openStream(id: string, headers: Record<string, string>, query = ""): Promise<Stream> {
  const abort = new AbortController();
  const res = await fetch(`${base}/api/artifacts/${id}/events${query}`, { headers, signal: abort.signal });
  const stream: Stream = { res, events: [], comments: [], done: false, close: () => abort.abort() };
  if (!res.ok || !res.body) {
    stream.done = true;
    return stream;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = "message";
          let data: string | null = null;
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) stream.comments.push(line.slice(1).trim());
            else if (line.startsWith("event: ")) event = line.slice("event: ".length);
            else if (line.startsWith("data: ")) data = line.slice("data: ".length);
          }
          if (data !== null) stream.events.push({ event, data: JSON.parse(data) });
        }
      }
    } catch {
      // closed by the test
    }
    stream.done = true;
  })();
  return stream;
}

async function until(what: string, ok: () => boolean, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

const dbPaths = (s: Stream) => s.events.filter((e) => e.event === "db").map((e) => (e.data as { paths: string[] }).paths);
const commentEvents = (s: Stream) => s.events.filter((e) => e.event === "comments").map((e) => e.data);

async function comment(method: string, path: string, body?: unknown): Promise<{ thread?: { id: string; comments: { id: string }[] } }> {
  const res = await fetch(`${base}${path}`, {
    method, headers: { ...bob, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(res.status).toBeLessThan(300);
  return (await res.json()) as { thread?: { id: string; comments: { id: string }[] } };
}

describe("event stream", () => {
  test("version event on publish", async () => {
    const id = await publishWith();
    const token = createAgentToken(srv.db, "events-helper", "bob");
    const stream = await openStream(id, bob);
    try {
      expect(stream.res.status).toBe(200);
      expect(stream.res.headers.get("content-type")).toStartWith("text/event-stream");
      expect(stream.res.headers.get("cache-control")).toBe("no-store");
      await republish(id, 1, { Authorization: `Bearer ${token}` });
      await until("the version event", () => stream.events.length > 0);
      expect(stream.events).toEqual([{ event: "version", data: { n: 2, author: "agent:events-helper" } }]);
    } finally {
      stream.close();
    }
  });

  test("events name only readable paths", async () => {
    const id = await publishWith({ db: {} });
    await setGrants(id, [{ principal: "user:alice", level: "interact" }]);
    const bobId = viewerId(cfg, id, "bob");
    const asBob = await openStream(id, bob);
    const asAlice = await openStream(id, alice);
    try {
      setDoc(srv.db, id, `data/users/${bobId}/x`, { secret: true }, "bob");
      setDoc(srv.db, id, "tasks/t1", { done: false }, "alice");
      await until("the shared write on both streams", () => dbPaths(asBob).length === 2 && dbPaths(asAlice).length === 1);
      expect(dbPaths(asBob)).toEqual([[`data/users/${bobId}/x`], ["tasks/t1"]]);
      expect(dbPaths(asAlice)).toEqual([["tasks/t1"]]);
      expect(JSON.stringify(asAlice.events)).not.toContain(bobId);
    } finally {
      asBob.close();
      asAlice.close();
    }
  });

  test("a stream opened for an older version filters with the current version's rules", async () => {
    const id = await publishWith({ db: {} });
    await setGrants(id, [{ principal: "user:alice", level: "interact" }]);
    const asAlice = await openStream(id, alice, "?v=1");
    try {
      setDoc(srv.db, id, "feedback/s1", { note: "one" }, "bob");
      await until("the open write", () => dbPaths(asAlice).length === 1);
      // The owner closes feedback to Editors in v2; Alice's stream is still for v1.
      const form = new FormData();
      form.set("page", "<title>Events</title><p>v2</p>");
      form.set("base_version", "1");
      form.set("capabilities", JSON.stringify({ db: { rules: [{ path: "feedback", read: "admin", write: "admin" }] } }));
      expect((await fetch(`${base}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: form })).status).toBe(200);
      setDoc(srv.db, id, "feedback/s2", { note: "two" }, "bob");
      setDoc(srv.db, id, "tasks/t1", { done: false }, "bob");
      await until("the shared write", () => dbPaths(asAlice).length === 2);
      await Bun.sleep(200);
      expect(dbPaths(asAlice)).toEqual([["feedback/s1"], ["tasks/t1"]]);
    } finally {
      asAlice.close();
    }
  });

  test("when the current version declares no db, a stream sends no db event, and stays open", async () => {
    const id = await publishWith({ db: {} });
    const asV1 = await openStream(id, bob, "?v=1");
    try {
      setDoc(srv.db, id, "tasks/t1", { n: 1 }, "bob");
      await until("the write while db is declared", () => dbPaths(asV1).length === 1);
      const form = new FormData();
      form.set("page", "<title>Events</title><p>v2</p>");
      form.set("base_version", "1");
      form.set("capabilities", JSON.stringify({ sample: {} }));
      expect((await fetch(`${base}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: form })).status).toBe(200);
      await until("the version event", () => asV1.events.some((e) => e.event === "version"));
      setDoc(srv.db, id, "tasks/t2", { n: 2 }, "bob"); // a direct write: the db domain would refuse it, the store does not
      await Bun.sleep(300);
      expect(dbPaths(asV1)).toEqual([["tasks/t1"]]);
      expect(asV1.done).toBe(false); // the filter reads nothing; it does not end the stream

      // A stream opened now is not refused either, and hears nothing of db.
      const later = await openStream(id, bob, "?v=1");
      try {
        expect(later.res.status).toBe(200);
        setDoc(srv.db, id, "tasks/t3", { n: 3 }, "bob");
        await Bun.sleep(300);
        expect(dbPaths(later)).toEqual([]);
        expect(later.done).toBe(false);
      } finally {
        later.close();
      }

      // v3 declares db again: the current rules apply, and the same stream hears db again.
      const form3 = new FormData();
      form3.set("page", "<title>Events</title><p>v3</p>");
      form3.set("base_version", "2");
      form3.set("capabilities", JSON.stringify({ db: {} }));
      expect((await fetch(`${base}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: form3 })).status).toBe(200);
      await until("the second version event", () => asV1.events.filter((e) => e.event === "version").length === 2);
      setDoc(srv.db, id, "tasks/t4", { n: 4 }, "bob");
      await until("db events again", () => dbPaths(asV1).length === 2);
      expect(dbPaths(asV1)).toEqual([["tasks/t1"], ["tasks/t4"]]);
    } finally {
      asV1.close();
    }
  });

  test("under a read:self prefix each viewer hears only their own documents", async () => {
    // The collection `journal` is unreadable to both; each one's own document in it is readable.
    const id = await publishWith({ db: { rules: [{ path: "journal", read: "self", write: "self" }, { path: "journal/{self}", read: "view", write: "interact" }] } });
    await setGrants(id, [{ principal: "user:alice", level: "interact" }]);
    const [bobId, aliceId] = [viewerId(cfg, id, "bob"), viewerId(cfg, id, "alice")];
    const asBob = await openStream(id, bob);
    const asAlice = await openStream(id, alice);
    try {
      setDoc(srv.db, id, `journal/${bobId}`, { note: "bob's" }, "bob");
      setDoc(srv.db, id, `journal/${aliceId}`, { note: "alice's" }, "alice");
      await until("each one's own write", () => dbPaths(asBob).length === 1 && dbPaths(asAlice).length === 1);
      await Bun.sleep(200);
      expect(dbPaths(asBob)).toEqual([[`journal/${bobId}`]]);
      expect(dbPaths(asAlice)).toEqual([[`journal/${aliceId}`]]);
    } finally {
      asBob.close();
      asAlice.close();
    }
  });

  test("a commenter hears comments for a new thread, a reply and a delete", async () => {
    const id = await publishWith();
    await setGrants(id, [{ principal: "user:alice", level: "comment" }]);
    const asAlice = await openStream(id, alice);
    try {
      const { thread } = await comment("POST", `/api/artifacts/${id}/comments`, { text: "hello", version: 1 });
      const replied = await comment("POST", `/api/artifacts/${id}/comments/${thread!.id}/replies`, { text: "more" });
      await comment("DELETE", `/api/artifacts/${id}/comments/${thread!.id}/replies/${replied.thread!.comments[1]!.id}`);
      await comment("DELETE", `/api/artifacts/${id}/comments/${thread!.id}`);
      await until("four comments events", () => commentEvents(asAlice).length === 4);
      expect(commentEvents(asAlice)).toEqual([
        { thread: thread!.id }, { thread: thread!.id }, { thread: thread!.id }, { thread: thread!.id, gone: true },
      ]);
    } finally {
      asAlice.close();
    }
  });

  test("a model's answer text goes out as comment-text, under the rule for comments", async () => {
    const id = await publishWith();
    await setGrants(id, [{ principal: "user:alice", level: "comment" }]);
    const asAlice = await openStream(id, alice);
    try {
      const piece = { type: "comment-text", thread: "t1", comment: "c1", at: 0, text: "Hel" } as const;
      changes.emitChange(id, piece);
      await until("the text on her stream", () => asAlice.events.some((e) => e.event === "comment-text"));
      expect(asAlice.events.find((e) => e.event === "comment-text")!.data).toEqual({ thread: "t1", comment: "c1", at: 0, text: "Hel" });

      await setGrants(id, [{ principal: "user:alice", level: "view" }]);
      changes.emitChange(id, { ...piece, at: 3, text: "lo" });
      await republish(id, 1, bob);
      await until("the version event on her stream", () => asAlice.events.some((e) => e.event === "version"));
      expect(asAlice.events.map((e) => e.event)).toEqual(["comment-text", "version"]);
    } finally {
      asAlice.close();
    }
  });

  // RF1: her view stays open at view, but comments are no longer hers to see.
  test("lowered from comment to view, a viewer hears no more comments and is told the comments are not there", async () => {
    const id = await publishWith();
    await setGrants(id, [{ principal: "user:alice", level: "comment" }]);
    const asBob = await openStream(id, bob);
    const asAlice = await openStream(id, alice);
    try {
      await comment("POST", `/api/artifacts/${id}/comments`, { text: "one", version: 1 });
      await until("the first thread on both streams", () => commentEvents(asBob).length === 1 && commentEvents(asAlice).length === 1);

      await setGrants(id, [{ principal: "user:alice", level: "view" }]);
      await comment("POST", `/api/artifacts/${id}/comments`, { text: "two", version: 1 });
      await until("the second thread on bob's stream", () => commentEvents(asBob).length === 2);
      await Bun.sleep(200);
      expect(commentEvents(asAlice)).toHaveLength(1);
      expect(asAlice.done).toBe(false);
      const res = await fetch(`${base}/api/artifacts/${id}/comments`, { headers: alice });
      expect(res.status).toBe(404);

      await republish(id, 1, bob);
      await until("the version event on her stream", () => asAlice.events.some((e) => e.event === "version"));
      expect(asAlice.events.map((e) => e.event)).toEqual(["comments", "version"]);
    } finally {
      asBob.close();
      asAlice.close();
    }
  });

  test("revoked after grant removed", async () => {
    const id = await publishWith();
    await setGrants(id, [{ principal: "user:alice", level: "view" }]);
    const asBob = await openStream(id, bob);
    const asAlice = await openStream(id, alice);
    try {
      await setGrants(id, [{ principal: "user:alice", level: "interact" }]); // she keeps access: no revoke
      await setGrants(id, []);
      await until("her stream to end", () => asAlice.done);
      expect(asAlice.events).toEqual([{ event: "revoked", data: {} }]);
      await Bun.sleep(200);
      expect(asBob.done).toBe(false);
      expect(asBob.events).toEqual([]);

      const res = await fetch(`${base}/api/artifacts/${id}`, { method: "DELETE", headers: bob }); // the trash takes the owner's view too
      expect(res.status).toBe(200);
      await until("the owner's stream to end", () => asBob.done);
      expect(asBob.events).toEqual([{ event: "revoked", data: {} }]);
    } finally {
      asBob.close();
      asAlice.close();
    }
  });

  test("behind a gateway, a group grant re-checks with the groups the stream's request carried", async () => {
    const id = await publishWith();
    await setGrants(id, [{ principal: "group:team", level: "view" }]);
    const asCarol = await openStream(id, { ...gateway("carol"), "Remote-Groups": "team" });
    try {
      expect(asCarol.res.status).toBe(200);
      await setGrants(id, [{ principal: "group:team", level: "interact" }]); // still in team: no revoke
      await Bun.sleep(200);
      expect(asCarol.done).toBe(false);
      await setGrants(id, [{ principal: "group:staff", level: "view" }]);
      await until("her stream to end", () => asCarol.done);
      expect(asCarol.events).toEqual([{ event: "revoked", data: {} }]);
    } finally {
      asCarol.close();
    }
  });

  test("a stream that ends, or whose client goes, leaves no listener behind", async () => {
    const id = await publishWith();
    // Each stream follows the feed through onChange; count the subscriptions it hands out that are not yet undone.
    const real = changes.onChange;
    let live = 0;
    const spy = spyOn(changes, "onChange").mockImplementation((fn) => {
      const off = real(fn);
      live++;
      return () => {
        live--;
        off();
      };
    });
    const first = await openStream(id, bob);
    const second = await openStream(id, bob);
    try {
      await until("both listening", () => live === 2);
      first.close();
      await until("the closed one to unsubscribe", () => live === 1);
      expect((await fetch(`${base}/api/artifacts/${id}`, { method: "DELETE", headers: bob })).status).toBe(200);
      await until("the revoked one to unsubscribe", () => live === 0);
      expect(second.done).toBe(true);
    } finally {
      spy.mockRestore();
      first.close();
      second.close();
    }
  });

  test("the stream is refused like the artifact itself", async () => {
    const id = await publishWith();
    expect((await openStream(id, bob, "?v=abc")).res.status).toBe(400);
    expect((await openStream(id, bob, "?v=9")).res.status).toBe(404);
    expect((await openStream(id, alice)).res.status).toBe(404); // no access looks like no artifact
    expect((await openStream(id, {})).res.status).toBe(401);
    const ok = await openStream(id, bob, "?v=1");
    expect(ok.res.status).toBe(200);
    ok.close();
  });

  // The production interval (25 s), not a shortened one: the ping must arrive and keep the stream open.
  test("stream survives 30 s idle", async () => {
    const id = await publishWith();
    const stream = await openStream(id, bob);
    try {
      await Bun.sleep(30_000);
      expect(stream.done).toBe(false);
      expect(stream.comments).toContain("ping");
      await republish(id, 1, bob);
      await until("the version event after the idle spell", () => stream.events.length === 1);
      expect(stream.events[0]).toEqual({ event: "version", data: { n: 2, author: "bob" } });
    } finally {
      stream.close();
    }
  }, 45_000);
});
