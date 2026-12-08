// End-to-end: the room capability in real headless Chrome across two live browser contexts (tabs).
// Covers lazy WebSocket connection, lobby presence + rAF onPeers coalescing + === peer identity,
// topic authorization (interact vs admin), named sub-rooms (join/leave isolation), tab close
// cleanup, live grant revocation, by-privacy without `user`, and exported-copy exclusion.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Frame, type Page } from "puppeteer-core";
import { dispatch, initFor } from "../../src/bridge/dispatch";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { createAgentToken } from "../../src/domain/tokens";
import { publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(45_000);

let r: Running;
let browser: Browser;
let ownerToken: string;
let bobCookie: string;
let aliceCookie: string;

async function signInCookie(name: string): Promise<string> {
  const res = await fetch(`${r.app}/api/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: r.app },
    body: JSON.stringify({ name, password: PASSWORD }),
  });
  expect(res.status).toBe(204);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = setCookie.match(/folio_session=([^;]+)/);
  if (!match) throw new Error(`no session cookie returned for ${name}`);
  return match[1]!;
}

async function contextFor(cookieValue: string): Promise<BrowserContext> {
  const ctx = await browser.createBrowserContext();
  const url = new URL(r.app);
  await ctx.setCookie({
    name: "folio_session",
    value: cookieValue,
    domain: url.hostname,
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
  });
  return ctx;
}

async function share(id: string, grants: { principal: string; level: string }[]): Promise<void> {
  const res = await fetch(`${r.app}/api/artifacts/${id}/grants`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ grants }),
  });
  expect(res.status).toBe(200);
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const ROOM_PAGE = `<!doctype html><title>Room</title><script>
  window.__ready = false;
  window.__room = null;
  window.__user = null;
  Promise.all([claude.use("room"), claude.use("user")]).then(([room, user]) => {
    window.__room = room;
    window.__user = user;
    window.__ready = true;
  });
</script>`;

async function openRoomFrame(ctx: BrowserContext, id: string): Promise<{ page: Page; frame: Frame }> {
  const page = await ctx.newPage();
  await page.goto(`${r.app}/a/${id}`);
  let frame: Frame | null = null;
  await until("page ready", async () => {
    const el = await page.$("#folio-frame");
    frame = el ? await el.contentFrame() : null;
    if (!frame) return false;
    try {
      return await frame.evaluate(() => Boolean((window as any).__ready));
    } catch {
      return false;
    }
  });
  return { page, frame: frame! };
}

beforeAll(async () => {
  r = await start({ FOLIO_AUTH: "builtin" });
  createAccount(r.srv.db, { name: "bob", role: "admin" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  createAccount(r.srv.db, { name: "alice", role: "member" });
  await setPassword(r.srv.db, "alice", PASSWORD);
  ownerToken = createAgentToken(r.srv.db, "bob-bot", "bob");
  bobCookie = await signInCookie("bob");
  aliceCookie = await signInCookie("alice");
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
});

describe("room E2E", () => {
  test("undeclared room resolves null", async () => {
    const id = await publish(r, ROOM_PAGE, {}, {}, { Authorization: `Bearer ${ownerToken}` });
    const ctx = await contextFor(bobCookie);
    try {
      const { frame } = await openRoomFrame(ctx, id);
      const isNull = await frame.evaluate(() => (window as any).__room === null);
      expect(isNull).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  test("two live viewers exchange presence, topic events, named rooms, and clean up on close", async () => {
    const id = await publish(
      r,
      ROOM_PAGE,
      { capabilities: JSON.stringify({ room: { topics: { chat: "interact" } }, user: {} }) },
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    await share(id, [{ principal: "user:alice", level: "interact" }]);

    const bobCtx = await contextFor(bobCookie);
    const aliceCtx = await contextFor(aliceCookie);
    try {
      const bobTab = await openRoomFrame(bobCtx, id);
      const aliceTab = await openRoomFrame(aliceCtx, id);

      // Wait for both tabs to connect and see each other in the lobby.
      await until("both connected and see 2 peers", async () => {
        const b = await bobTab.frame.evaluate(() => ({
          c: (window as any).__room?.connected(),
          n: (window as any).__room?.peers().length ?? 0,
        }));
        const a = await aliceTab.frame.evaluate(() => ({
          c: (window as any).__room?.connected(),
          n: (window as any).__room?.peers().length ?? 0,
        }));
        return b.c && a.c && b.n === 2 && a.n === 2;
      });

      // Verify by matches user.id(), isMe / sameTab flags, and claude session stubs.
      const bobUid = await bobTab.frame.evaluate(() => (window as any).__user.id());
      const aliceUid = await aliceTab.frame.evaluate(() => (window as any).__user.id());
      const bobPeers = await bobTab.frame.evaluate(() => (window as any).__room.peers());
      expect(bobPeers.find((p: any) => p.sameTab)).toMatchObject({ by: bobUid, isMe: true, sameTab: true, kind: "viewer", guest: false });
      expect(bobPeers.find((p: any) => !p.sameTab)).toMatchObject({ by: aliceUid, isMe: false, sameTab: false, kind: "viewer", guest: false });

      const claudeStub = await bobTab.frame.evaluate(async () => {
        const can = await (window as any).__room.canSendToClaudeSession();
        let sendErr: any = null;
        try {
          await (window as any).__room.sendToClaudeSession({ hi: 1 });
        } catch (e) {
          sendErr = e;
        }
        return { can, sendErr };
      });
      expect(claudeStub.can).toBe("off");
      expect(claudeStub.sendErr?.code).toBe("claude_unavailable");

      // Attach listeners on both tabs for presence (tracking === identity) and events.
      await aliceTab.frame.evaluate(() => {
        const room = (window as any).__room;
        (window as any).__peerChanges = [];
        (window as any).__selfRefBefore = room.peers().find((p: any) => p.sameTab);
        (window as any).__sameSelfRefCount = 0;
        (window as any).__events = [];
        room.onPeers((change: any) => {
          const selfNow = change.peers.find((p: any) => p.sameTab);
          if (selfNow === (window as any).__selfRefBefore) (window as any).__sameSelfRefCount++;
          (window as any).__peerChanges.push({
            peersLen: change.peers.length,
            sameSnapshotRef: change.peers === room.peers(),
            joined: change.joined.length,
            left: change.left.length,
            updated: change.updated.map((p: any) => p.presence),
          });
        });
        room.on("chat", (msg: any) => (window as any).__events.push({ topic: msg.topic, data: msg.data, isMe: msg.isMe, sameTab: msg.sameTab, frozen: Object.isFrozen(msg) }));
        room.on("announce", (msg: any) => (window as any).__events.push({ topic: msg.topic, data: msg.data, isMe: msg.isMe, sameTab: msg.sameTab }));
      });

      // Bob sends a rapid burst of presence patches; alice sees coalesced update and keeps === self ref.
      await bobTab.frame.evaluate(async () => {
        const room = (window as any).__room;
        const ps = [];
        for (let i = 1; i <= 10; i++) ps.push(room.presence({ x: i, y: i * 2 }));
        await Promise.all(ps);
      });

      await until("alice sees bob presence x=10", async () => {
        return await aliceTab.frame.evaluate(() => {
          const other = (window as any).__room.peers().find((p: any) => !p.sameTab);
          return other?.presence?.x === 10 && other?.presence?.y === 20;
        });
      });

      // Verify === identity preserved for unchanged self peer and null removes a key.
      const refCheck = await aliceTab.frame.evaluate(() => ({
        sameSelfRef: (window as any).__room.peers().find((p: any) => p.sameTab) === (window as any).__selfRefBefore,
        allSameSnapshot: (window as any).__peerChanges.every((c: any) => c.sameSnapshotRef),
      }));
      expect(refCheck.sameSelfRef).toBe(true);
      expect(refCheck.allSameSnapshot).toBe(true);

      await bobTab.frame.evaluate(() => (window as any).__room.presence({ x: null }));
      await until("alice sees bob presence x removed", async () => {
        return await aliceTab.frame.evaluate(() => {
          const other = (window as any).__room.peers().find((p: any) => !p.sameTab);
          return other && !("x" in other.presence) && other.presence.y === 20;
        });
      });

      // Topic authorization: alice (interact) can emit "chat", refused on "announce" (admin default); bob can emit "announce".
      const alicePerm = await aliceTab.frame.evaluate(async () => {
        const room = (window as any).__room;
        await room.emit("chat", { text: "hello from alice" });
        let adminErr: any = null;
        try {
          await room.emit("announce", { text: "nope" });
        } catch (e) {
          adminErr = e;
        }
        return adminErr;
      });
      expect(alicePerm?.code).toBe("not_permitted");

      await bobTab.frame.evaluate(() => (window as any).__room.emit("announce", { text: "from owner" }));
      await until("alice heard both chat and announce", async () => {
        return await aliceTab.frame.evaluate(() => (window as any).__events.length >= 2);
      });
      const aliceEvents = await aliceTab.frame.evaluate(() => (window as any).__events);
      expect(aliceEvents).toEqual([
        { topic: "chat", data: { text: "hello from alice" }, isMe: true, sameTab: true, frozen: true },
        { topic: "announce", data: { text: "from owner" }, isMe: false, sameTab: false },
      ]);

      // Named room isolation: join("table-1"), emit in table-1 does not leak to lobby, leave() notifies peer without leaver onError.
      await bobTab.frame.evaluate(async () => {
        const sub = await (window as any).__room.join("table-1");
        (window as any).__sub = sub;
        (window as any).__subEvents = [];
        (window as any).__subJoinedMax = 0;
        (window as any).__subLeftCount = 0;
        sub.on("chat", (m: any) => (window as any).__subEvents.push(m.data));
        sub.onPeers((c: any) => {
          if (c.peers.length > (window as any).__subJoinedMax) (window as any).__subJoinedMax = c.peers.length;
          if (c.left.length > 0) (window as any).__subLeftCount += c.left.length;
        });
      });
      await aliceTab.frame.evaluate(async () => {
        const sub = await (window as any).__room.join("table-1");
        (window as any).__sub = sub;
        (window as any).__subErrors = [];
        sub.on("chat", () => {}, (e: any) => (window as any).__subErrors.push(e));
        await sub.emit("chat", { room: "table-1" });
      });

      await until("bob receives table-1 chat and observes alice joined", async () => {
        return await bobTab.frame.evaluate(() => (window as any).__subEvents.length === 1 && (window as any).__subJoinedMax === 2);
      });
      expect(await bobTab.frame.evaluate(() => (window as any).__subEvents)).toEqual([{ room: "table-1" }]);
      // Lobby listener on alice must still have only the 2 lobby events.
      expect(await aliceTab.frame.evaluate(() => (window as any).__events.length)).toBe(2);

      const leaveRes = await aliceTab.frame.evaluate(async () => {
        await (window as any).__sub.leave();
        let afterLeaveErr: any = null;
        try {
          await (window as any).__sub.emit("chat", { late: true });
        } catch (e) {
          afterLeaveErr = e;
        }
        return { errorsOnLeave: (window as any).__subErrors, afterLeaveErr };
      });
      expect(leaveRes.errorsOnLeave).toEqual([]);
      expect(leaveRes.afterLeaveErr?.code).toBe("invalid_argument");

      await until("bob sees alice leave table-1", async () => {
        return await bobTab.frame.evaluate(() => (window as any).__subLeftCount === 1 && (window as any).__sub.peers().length === 1);
      });

      // Second tab for bob: same user (isMe: true) but different tab (sameTab: false).
      const bobTab2 = await openRoomFrame(bobCtx, id);
      await until("bobTab sees 3 peers including same-user other-tab", async () => {
        return await bobTab.frame.evaluate(() => {
          const ps = (window as any).__room.peers();
          return ps.length === 3 && ps.some((p: any) => p.isMe && !p.sameTab);
        });
      });
      await bobTab2.page.close();

      // Closing alice's tab removes alice from bob's lobby promptly.
      await aliceTab.page.close();
      await until("bob lobby back to 1 peer after alice & bobTab2 closed", async () => {
        return await bobTab.frame.evaluate(() => (window as any).__room.peers().length === 1);
      });
    } finally {
      await bobCtx.close();
      await aliceCtx.close();
    }
  });

  test("no `user` declaration keeps `by` null, and removing a grant revokes live", async () => {
    const id = await publish(
      r,
      ROOM_PAGE,
      { capabilities: JSON.stringify({ room: true }) },
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    await share(id, [{ principal: "user:alice", level: "view" }]);

    const aliceCtx = await contextFor(aliceCookie);
    try {
      const aliceTab = await openRoomFrame(aliceCtx, id);
      await until("alice connected", () => aliceTab.frame.evaluate(() => (window as any).__room?.connected()));

      const selfPeer = await aliceTab.frame.evaluate(() => (window as any).__room.peers()[0]);
      expect(selfPeer.by).toBeNull();
      expect(selfPeer.isMe).toBe(true);
      expect(selfPeer.sameTab).toBe(true);

      await aliceTab.frame.evaluate(() => {
        (window as any).__revoked = [];
        (window as any).__room.onPeers(() => {}, (e: any) => (window as any).__revoked.push(e.code));
      });

      // Remove alice's grant -> live revocation.
      await share(id, []);
      await until("alice hears revoked", () =>
        aliceTab.frame.evaluate(() => (window as any).__revoked.includes("revoked") && !(window as any).__room.connected()));

      const emitErr = await aliceTab.frame.evaluate(async () => {
        try {
          await (window as any).__room.emit("ping", {});
          return null;
        } catch (e: any) {
          return e.code;
        }
      });
      expect(emitErr).toBe("revoked");
    } finally {
      await aliceCtx.close();
    }
  });

  test("exported copy serves null for use('room')", async () => {
    const pageHtml = `<!doctype html><title>Export</title><p id="out">pending</p><script>
      Promise.resolve(window.claude ? window.claude.use("room") : null).then((r) => {
        document.getElementById("out").textContent = r === null ? "room:null" : "room:live";
      });
    </script>`;
    const id = await publish(
      r,
      pageHtml,
      { capabilities: JSON.stringify({ room: true }) },
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    // Export init and permissions.state both exclude room even though the version declares it.
    const bobViewer = { kind: "user" as const, name: "bob", groups: [] };
    const exportInit = initFor(r.srv.db, bobViewer, id, 1, { exported: true });
    expect(exportInit.serve).not.toContain("room");
    const permState = await dispatch(r.srv.db, r.cfg, bobViewer, id, 1, { cap: "permissions", method: "state", args: ["room"] }, { readOnly: true });
    expect(permState).toBe("unavailable");

    // Downloaded single-file HTML export runs standalone without a room.
    const res = await fetch(`${r.app}/api/artifacts/${id}/export?format=html`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    const page = await browser.newPage();
    try {
      await page.setContent(html, { waitUntil: "load" });
      await until("exported page settled", () => page.evaluate(() => document.getElementById("out")?.textContent !== "pending"));
      expect(await page.evaluate(() => document.getElementById("out")?.textContent)).toBe("room:null");
    } finally {
      await page.close();
    }
  });

  test("republishing without room revokes only room on a pinned older view while user keeps working", async () => {
    const id = await publish(
      r,
      ROOM_PAGE,
      { capabilities: JSON.stringify({ room: true, user: {} }) },
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    const bobCtx = await contextFor(bobCookie);
    try {
      // Pin to v=1 so republishing v2 does not auto-reload the frame.
      const page = await bobCtx.newPage();
      await page.goto(`${r.app}/a/${id}?v=1`);
      let frame: Frame | null = null;
      await until("pinned v1 ready", async () => {
        const el = await page.$("#folio-frame");
        frame = el ? await el.contentFrame() : null;
        if (!frame) return false;
        try {
          return await frame.evaluate(() => Boolean((window as any).__ready));
        } catch {
          return false;
        }
      });
      await until("pinned v1 room connected", () => frame!.evaluate(() => (window as any).__room?.connected()));
      await frame!.evaluate(() => {
        (window as any).__roomRevoked = [];
        (window as any).__room.onPeers(() => {}, (e: any) => (window as any).__roomRevoked.push(e.code));
      });

      // Republish v2 without `room` (still declaring `user`).
      const form = new FormData();
      form.set("base_version", "1");
      form.set("page", ROOM_PAGE);
      form.set("capabilities", JSON.stringify({ user: {} }));
      const pubRes = await fetch(`${r.app}/api/artifacts/${id}/versions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerToken}` },
        body: form,
      });
      expect(pubRes.status).toBe(200);

      await until("room revoked on pinned v1", () =>
        frame!.evaluate(() => (window as any).__roomRevoked.includes("revoked") && !(window as any).__room.connected()));

      // `user` capability on the same pinned v1 view still works (page bridge was NOT globally revoked).
      const uid = await frame!.evaluate(() => (window as any).__user.id());
      expect(typeof uid).toBe("string");
      expect(uid.length).toBeGreaterThan(0);
    } finally {
      await bobCtx.close();
    }
  });
});
