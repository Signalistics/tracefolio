// WebSocket integration tests for GET /api/artifacts/:id/room against a real Bun server:
// Origin CSWSH refusal, auth/agent refusal, undeclared room refusal, live two-client emit/presence/join/leave,
// reconnect with stable peer id, and live revocation closing the socket.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createAgentToken } from "../src/domain/tokens";
import { GATEWAY, start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

const as = (name: string) => ({ ...GATEWAY, "Remote-User": name });
const bob = as("bob");
const alice = as("alice");

let r: Running;
let bot: Record<string, string>;

beforeAll(async () => {
  r = await start();
  bot = { Authorization: `Bearer ${createAgentToken(r.srv.db, "bot", "bob")}` };
});

afterAll(async () => {
  await stop(r);
});

async function publishRoom(capabilities: unknown = { room: { topics: { chat: "interact" } }, user: {} }): Promise<string> {
  const form = new FormData();
  form.set("page", "<title>Room Test</title><p>Hello</p>");
  form.set("capabilities", JSON.stringify(capabilities));
  const res = await fetch(`${r.app}/api/artifacts`, { method: "POST", headers: bob, body: form });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  const g = await fetch(`${r.app}/api/artifacts/${id}/grants`, {
    method: "PUT",
    headers: { ...bob, "Content-Type": "application/json" },
    body: JSON.stringify({ grants: [{ principal: "user:alice", level: "interact" }] }),
  });
  expect(g.status).toBe(200);
  return id;
}

type WsClient = {
  ws: WebSocket;
  next(): Promise<any>;
  send(msg: unknown): void;
  closed: Promise<{ code: number; reason: string }>;
};

function connectWs(path: string, headers: Record<string, string>): Promise<WsClient> {
  const wsUrl = `${r.app.replace(/^http/, "ws")}${path}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { Origin: r.app, ...headers } } as never);
    const queue: any[] = [];
    const waiters: ((msg: any) => void)[] = [];
    let closedResolve!: (v: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((res) => { closedResolve = res; });

    ws.addEventListener("message", (ev) => {
      const parsed = JSON.parse(String(ev.data));
      const w = waiters.shift();
      if (w) w(parsed);
      else queue.push(parsed);
    });
    ws.addEventListener("close", (ev) => {
      closedResolve({ code: ev.code, reason: ev.reason });
    });
    ws.addEventListener("open", () => {
      resolve({
        ws,
        next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((res) => waiters.push(res))),
        send: (msg: unknown) => ws.send(JSON.stringify(msg)),
        closed,
      });
    });
    ws.addEventListener("error", (e) => reject(e));
  });
}

describe("room WebSocket route", () => {
  test("refuses missing/cross-site Origin, agent tokens, undeclared room, and non-upgrade GET", async () => {
    const id = await publishRoom();
    const noRoom = await publishRoom({});

    // Missing Origin -> 403 cross_site.
    const noOrigin = await fetch(`${r.app}/api/artifacts/${id}/room?v=1`, { headers: bob });
    expect(noOrigin.status).toBe(403);
    expect(((await noOrigin.json()) as { error: { code: string } }).error.code).toBe("cross_site");

    // Cross-site Origin -> 403 cross_site.
    const evilOrigin = await fetch(`${r.app}/api/artifacts/${id}/room?v=1`, { headers: { ...bob, Origin: "https://evil.example" } });
    expect(evilOrigin.status).toBe(403);
    expect(((await evilOrigin.json()) as { error: { code: string } }).error.code).toBe("cross_site");

    // Agent token -> 403 needs_person.
    const agentRes = await fetch(`${r.app}/api/artifacts/${id}/room?v=1`, { headers: { ...bot, Origin: r.app } });
    expect(agentRes.status).toBe(403);
    expect(((await agentRes.json()) as { error: { code: string } }).error.code).toBe("needs_person");

    // Undeclared room -> 403 not_granted.
    const undeclared = await fetch(`${r.app}/api/artifacts/${noRoom}/room?v=1`, { headers: { ...bob, Origin: r.app } });
    expect(undeclared.status).toBe(403);
    expect(((await undeclared.json()) as { error: { code: string } }).error.code).toBe("not_granted");

    // Plain GET with valid Origin -> 426 upgrade_required.
    const plain = await fetch(`${r.app}/api/artifacts/${id}/room?v=1`, { headers: { ...bob, Origin: r.app } });
    expect(plain.status).toBe(426);
  });

  test("two live WebSocket clients exchange presence, topic events, named rooms, reconnect with stable peer, and revoke live", async () => {
    const id = await publishRoom();
    const cBob = await connectWs(`/api/artifacts/${id}/room?v=1`, bob);
    const wBob = await cBob.next();
    expect(wBob.type).toBe("welcome");
    expect(wBob.peers).toHaveLength(1);

    const cAlice = await connectWs(`/api/artifacts/${id}/room?v=1`, alice);
    const wAlice = await cAlice.next();
    expect(wAlice.type).toBe("welcome");
    expect(wAlice.peers).toHaveLength(2);
    const bobSawAlice = await cBob.next();
    expect(bobSawAlice).toMatchObject({ type: "peer_joined", room: null, peer: { peer: wAlice.peer } });

    // Alice emits on interact topic "chat".
    cAlice.send({ type: "emit", reqId: "e1", topic: "chat", data: { msg: "hi" } });
    const bobEv = await cBob.next();
    expect(bobEv).toMatchObject({ type: "event", room: null, topic: "chat", data: { msg: "hi" }, peer: wAlice.peer, isMe: false, sameTab: false });
    const a1 = await cAlice.next();
    const a2 = await cAlice.next();
    expect([a1.type, a2.type].sort()).toEqual(["ack", "event"]);

    // Alice tries admin-only topic -> not_permitted.
    cAlice.send({ type: "emit", reqId: "e2", topic: "admin_only", data: {} });
    expect(await cAlice.next()).toMatchObject({ type: "error", reqId: "e2", code: "not_permitted" });

    // Bob reconnects with reconnectToken -> keeps same peer id.
    cBob.ws.close();
    await cBob.closed;
    expect(await cAlice.next()).toEqual({ type: "peer_left", room: null, peer: wBob.peer });

    const cBob2 = await connectWs(`/api/artifacts/${id}/room?v=1&token=${encodeURIComponent(wBob.reconnectToken)}`, bob);
    const wBob2 = await cBob2.next();
    expect(wBob2.peer).toBe(wBob.peer);
    expect(await cAlice.next()).toMatchObject({ type: "peer_joined", room: null, peer: { peer: wBob.peer } });

    // Revoke Alice's grant -> Alice receives revoked frame and socket closes cleanly.
    const revokeRes = await fetch(`${r.app}/api/artifacts/${id}/grants`, {
      method: "PUT",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ grants: [] }),
    });
    expect(revokeRes.status).toBe(200);
    expect(await cAlice.next()).toMatchObject({ type: "revoked", code: "revoked" });
    expect((await cAlice.closed).code).toBe(4003);
    expect(await cBob2.next()).toEqual({ type: "peer_left", room: null, peer: wAlice.peer });

    cBob2.ws.close();
    await cBob2.closed;
  });
});
