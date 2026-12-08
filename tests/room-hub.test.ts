// Unit tests for in-memory RoomHub: lobby & named rooms, presence, topic-level enforcement, `by`
// privacy when `user` is undeclared, reconnect token peer stability, rate budget, and live revocation.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { setGrants } from "../src/domain/access";
import { createAccount, updateAccount } from "../src/domain/accounts";
import { createArtifact, publishVersion } from "../src/domain/artifacts";
import { emitPersonChange } from "../src/domain/changes";
import type { Viewer } from "../src/domain/identity";
import { viewerId } from "../src/domain/people";
import { createRoomHub, type RoomHub, type RoomSocket } from "../src/domain/room/hub";
import { openDb } from "../src/store/db";

type FakeSock = RoomSocket & { sent: any[]; closed: boolean; closeCode?: number };
function makeSock(): FakeSock {
  const sock: FakeSock = {
    sent: [],
    closed: false,
    send(data: string) {
      sock.sent.push(JSON.parse(data));
    },
    close(code?: number) {
      sock.closed = true;
      sock.closeCode = code;
    },
  };
  return sock;
}

const user = (name: string, session?: string): Extract<Viewer, { kind: "user" }> => ({ kind: "user", name, groups: [], ...(session ? { session } : {}) });
const bob = user("bob", "sess-bob");
const alice = user("alice", "sess-alice");
const carol = user("carol", "sess-carol");

let dir: string;
let db: Database;
let cfg: Config;
let hub: RoomHub;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-room-hub-"));
  cfg = loadConfig({ FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
  hub = createRoomHub(db, cfg);
});

afterEach(async () => {
  hub.stop();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

async function makeArtifact(capabilities: Record<string, unknown> = { room: { topics: { chat: "interact" } }, user: {} }) {
  const { id } = await createArtifact(db, cfg, {
    owner: "bob", author: "bob", page: new TextEncoder().encode("<p>room</p>"), files: [], capabilities,
  });
  setGrants(db, id, [
    { principal: "user:alice", level: "interact" },
    { principal: "user:carol", level: "view" },
  ], () => true);
  return id;
}

describe("RoomHub", () => {
  test("lobby join, sender stamping (isMe/sameTab/by), presence updates, and disconnect cleanup", async () => {
    const id = await makeArtifact();
    const sBob1 = makeSock();
    const sBob2 = makeSock();
    const sAlice = makeSock();

    hub.open(sBob1, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    const wBob1 = sBob1.sent[0];
    expect(wBob1.type).toBe("welcome");
    expect(wBob1.peers).toHaveLength(1);
    expect(wBob1.peers[0]).toMatchObject({
      peer: wBob1.peer,
      by: viewerId(cfg, id, "bob"),
      isMe: true,
      sameTab: true,
      kind: "viewer",
      guest: false,
      presence: {},
    });

    // Second tab for bob: isMe true, sameTab false on tab 1.
    hub.open(sBob2, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    const wBob2 = sBob2.sent[0];
    expect(wBob2.peer).not.toBe(wBob1.peer);
    expect(sBob1.sent.at(-1)).toMatchObject({ type: "peer_joined", room: null, peer: { peer: wBob2.peer, isMe: true, sameTab: false } });

    // Alice joins: isMe false.
    hub.open(sAlice, { artifactId: id, version: 1, viewer: alice, level: "interact" });
    const wAlice = sAlice.sent[0];
    expect(wAlice.peers).toHaveLength(3);
    expect(sBob1.sent.at(-1)).toMatchObject({ type: "peer_joined", room: null, peer: { peer: wAlice.peer, by: viewerId(cfg, id, "alice"), isMe: false, sameTab: false } });

    // Alice updates presence.
    hub.message(sAlice, JSON.stringify({ type: "presence", reqId: "p1", patch: { x: 42, y: 99 } }));
    expect(sBob1.sent.at(-1)).toEqual({
      type: "peer_updated",
      room: null,
      peer: { peer: wAlice.peer, by: viewerId(cfg, id, "alice"), isMe: false, sameTab: false, kind: "viewer", guest: false, presence: { x: 42, y: 99 } },
    });
    expect(sAlice.sent.at(-1)).toEqual({ type: "ack", reqId: "p1" });

    // Alice disconnects -> bob tabs receive peer_left.
    hub.close(sAlice);
    expect(sBob1.sent.at(-1)).toEqual({ type: "peer_left", room: null, peer: wAlice.peer });
    expect(hub.peerCount(id)).toBe(2);
  });

  test("`by` is strictly null when the artifact does not declare `user`", async () => {
    const id = await makeArtifact({ room: true });
    const sBob = makeSock();
    hub.open(sBob, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    expect(sBob.sent[0].peers[0].by).toBeNull();
  });

  test("topic permissions: interact topic allows interact+, unlisted topic requires admin", async () => {
    const id = await makeArtifact();
    const sBob = makeSock();
    const sAlice = makeSock();
    const sCarol = makeSock();
    hub.open(sBob, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    hub.open(sAlice, { artifactId: id, version: 1, viewer: alice, level: "interact" });
    hub.open(sCarol, { artifactId: id, version: 1, viewer: carol, level: "view" });

    // Carol (view) cannot emit on chat (interact).
    hub.message(sCarol, JSON.stringify({ type: "emit", reqId: "e1", topic: "chat", data: { text: "hi" } }));
    expect(sCarol.sent.at(-1)).toMatchObject({ type: "error", reqId: "e1", code: "not_permitted" });

    // Alice (interact) CAN emit on chat, delivered to all 3 including carol (view).
    hub.message(sAlice, JSON.stringify({ type: "emit", reqId: "e2", topic: "chat", data: { text: "hello" } }));
    expect(sCarol.sent.at(-1)).toMatchObject({ type: "event", room: null, topic: "chat", data: { text: "hello" }, isMe: false, sameTab: false });
    expect(sAlice.sent.find((m) => m.type === "event" && m.topic === "chat")).toMatchObject({ isMe: true, sameTab: true });

    // Alice (interact) CANNOT emit on unlisted admin topic "reset".
    hub.message(sAlice, JSON.stringify({ type: "emit", reqId: "e3", topic: "reset" }));
    expect(sAlice.sent.at(-1)).toMatchObject({ type: "error", reqId: "e3", code: "not_permitted" });

    // Bob (owner) CAN emit on "reset".
    hub.message(sBob, JSON.stringify({ type: "emit", reqId: "e4", topic: "reset", data: { round: 2 } }));
    expect(sAlice.sent.at(-1)).toMatchObject({ type: "event", room: null, topic: "reset", data: { round: 2 } });
  });

  test("named rooms isolate events and presence, enforce 16-room cap, and clean up on disconnect", async () => {
    const id = await makeArtifact();
    const sBob = makeSock();
    const sAlice = makeSock();
    hub.open(sBob, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    hub.open(sAlice, { artifactId: id, version: 1, viewer: alice, level: "interact" });

    hub.message(sBob, JSON.stringify({ type: "join", reqId: "j1", name: "table-1" }));
    expect(sBob.sent.at(-1)).toMatchObject({ type: "joined", reqId: "j1", name: "table-1" });
    expect(sBob.sent.at(-1).peers).toHaveLength(1);

    // Bob emits in table-1 -> Alice (not in table-1) does NOT hear it.
    const aliceCountBefore = sAlice.sent.length;
    hub.message(sBob, JSON.stringify({ type: "emit", reqId: "e1", room: "table-1", topic: "chat", data: { secret: 1 } }));
    expect(sAlice.sent.length).toBe(aliceCountBefore);

    // Alice joins table-1 -> Bob gets peer_joined for table-1, Alice gets snapshot of 2.
    hub.message(sAlice, JSON.stringify({ type: "join", reqId: "j2", name: "table-1" }));
    expect(sBob.sent.at(-1)).toMatchObject({ type: "peer_joined", room: "table-1" });
    expect(sAlice.sent.at(-1)).toMatchObject({ type: "joined", reqId: "j2", name: "table-1" });
    expect(sAlice.sent.at(-1).peers).toHaveLength(2);

    // Alice joins 15 more rooms (total 16 OK), 17th rejected with limit_reached.
    for (let i = 2; i <= 16; i++) {
      hub.message(sAlice, JSON.stringify({ type: "join", reqId: `j${i}`, name: `r${i}` }));
      expect(sAlice.sent.at(-1)).toMatchObject({ type: "joined", name: `r${i}` });
    }
    hub.message(sAlice, JSON.stringify({ type: "join", reqId: "j17", name: "r17" }));
    expect(sAlice.sent.at(-1)).toMatchObject({ type: "error", reqId: "j17", code: "limit_reached" });

    // Alice closes -> Bob gets peer_left in both table-1 and lobby.
    const bobBeforeClose = sBob.sent.length;
    hub.close(sAlice);
    const bobAfter = sBob.sent.slice(bobBeforeClose);
    expect(bobAfter.map((m) => [m.type, m.room])).toEqual([["peer_left", "table-1"], ["peer_left", null]]);
  });

  test("reconnectToken preserves peer id across reconnects for the same person and artifact", async () => {
    const id = await makeArtifact();
    const s1 = makeSock();
    hub.open(s1, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    const { peer, reconnectToken } = s1.sent[0];
    hub.close(s1);

    const s2 = makeSock();
    hub.open(s2, { artifactId: id, version: 1, viewer: bob, level: "owner", reconnectToken });
    expect(s2.sent[0].peer).toBe(peer);

    // Another person cannot hijack bob's reconnectToken.
    const sAlice = makeSock();
    hub.open(sAlice, { artifactId: id, version: 1, viewer: alice, level: "interact", reconnectToken });
    expect(sAlice.sent[0].peer).not.toBe(peer);
  });

  test("live revocation closes socket on grant removal, account disable, session end, or republish without room", async () => {
    const id = await makeArtifact();
    createAccount(db, { name: "alice", role: "member", adopt: true });
    const sBob = makeSock();
    const sAlice = makeSock();
    const sCarol = makeSock();
    hub.open(sBob, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    hub.open(sAlice, { artifactId: id, version: 1, viewer: alice, level: "interact" });
    hub.open(sCarol, { artifactId: id, version: 1, viewer: carol, level: "view" });

    // 1. Removing carol's grant revokes carol immediately and notifies bob.
    setGrants(db, id, [{ principal: "user:alice", level: "interact" }], () => true);
    expect(sCarol.closed).toBe(true);
    expect(sCarol.sent.at(-1)).toMatchObject({ type: "revoked", code: "revoked" });
    expect(sBob.sent.at(-1)).toMatchObject({ type: "peer_left", room: null, peer: sCarol.sent[0].peer });

    // 2. Disabling alice revokes alice immediately.
    updateAccount(db, "alice", { disabled: true });
    expect(sAlice.closed).toBe(true);
    expect(sAlice.sent.at(-1)).toMatchObject({ type: "revoked", code: "revoked" });

    // 3. Ending bob's session revokes bob immediately.
    emitPersonChange({ type: "session-ended", session: "sess-bob" });
    expect(sBob.closed).toBe(true);
    expect(sBob.sent.at(-1)).toMatchObject({ type: "revoked", code: "revoked" });

    // 4. Republishing without room revokes active connections.
    const sBob2 = makeSock();
    hub.open(sBob2, { artifactId: id, version: 1, viewer: user("bob", "sess-bob-2"), level: "owner" });
    await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, page: new TextEncoder().encode("<p>no room</p>"), files: [], capabilities: {} });
    expect(sBob2.closed).toBe(true);
    expect(sBob2.sent.at(-1)).toMatchObject({ type: "revoked", code: "revoked" });
  });

  test("throwing peer socket during open or join never orphans the room set or bypasses revocation", async () => {
    const id = await makeArtifact();
    let throwNow = false;
    const flaky: RoomSocket = {
      send() {
        if (throwNow) throw new Error("broken pipe");
      },
      close() {},
    };
    hub.open(flaky, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    throwNow = true;

    // Joining peer triggers send() on the sole existing flaky peer, which throws and removes flaky.
    const sAlice = makeSock();
    hub.open(sAlice, { artifactId: id, version: 1, viewer: alice, level: "interact" });
    expect(hub.peerCount(id)).toBe(1);
    expect(sAlice.sent[0].peers).toHaveLength(1);

    // Revoking alice's grant must still find and close sAlice (lobby Set was not orphaned).
    setGrants(db, id, [], () => true);
    expect(sAlice.closed).toBe(true);
    expect(sAlice.sent.at(-1)).toMatchObject({ type: "revoked", code: "revoked" });
  });

  test("republishing with user capability updates peer.by live via peer_updated", async () => {
    const id = await makeArtifact({ room: true }); // no `user` initially
    const sBob = makeSock();
    hub.open(sBob, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    expect(sBob.sent[0].peers[0].by).toBeNull();

    await publishVersion(db, cfg, id, {
      author: "bob",
      baseVersion: 1,
      page: new TextEncoder().encode("<p>with user</p>"),
      files: [],
      capabilities: { room: true, user: {} },
    });
    const updated = sBob.sent.find((m) => m.type === "peer_updated");
    expect(updated).toBeDefined();
    expect(typeof updated.peer.by).toBe("string");
  });

  test("rate-limited presence flushes the final presence state without permanent drift", async () => {
    const id = await makeArtifact();
    const sBob = makeSock();
    const sAlice = makeSock();
    hub.open(sBob, { artifactId: id, version: 1, viewer: bob, level: "owner" });
    hub.open(sAlice, { artifactId: id, version: 1, viewer: alice, level: "interact" });

    // Exhaust the 80-burst presence bucket and send a final position 100.
    for (let i = 1; i <= 100; i++) {
      hub.message(sBob, JSON.stringify({ type: "presence", reqId: `p${i}`, room: null, patch: { x: i } }));
    }
    await Bun.sleep(60);
    const lastUpdate = [...sAlice.sent].reverse().find((m) => m.type === "peer_updated");
    expect(lastUpdate?.peer?.presence).toEqual({ x: 100 });
  });
});
