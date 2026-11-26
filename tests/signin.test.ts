// Built-in sign-in: sessions (domain/signins), the throttle (domain/throttle), and the HTTP routes and
// redirects that use them. Times the domain reads are passed in, so a 31-day-old session and a passing
// throttle window are tested by naming the moment, not by waiting.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, setPassword, updateAccount } from "../src/domain/accounts";
import { onPersonChange, type PersonEvent } from "../src/domain/changes";
import { endSession, endSessionsOf, listSessions, purgeSignins, sessionId, sessionUser, startSession } from "../src/domain/signins";
import { createThrottle, signinKeys, type Throttle } from "../src/domain/throttle";
import { createAgentToken } from "../src/domain/tokens";
import { openDb } from "../src/store/db";
import { GATEWAY, start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

const PASSWORD = "correct horse battery";
const WRONG = { code: "bad_credentials", message: "wrong name or password" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = new Date("2026-11-26T12:00:00.000Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
const META = { address: "203.0.113.7", agent: "test-agent" };

describe("sessions (domain)", () => {
  let dir: string;
  let db: Database;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-signins-"));
    db = openDb(dir);
  });
  afterEach(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("a session names its user; the cookie is 32 random bytes and only its SHA-256 is stored", () => {
    const cookie = startSession(db, "alice", NOW, META);
    expect(cookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sessionUser(db, cookie, NOW)).toBe("alice");
    expect(sessionUser(db, cookie + "x", NOW)).toBeNull();
    expect(sessionUser(db, "", NOW)).toBeNull();
    const rows = db.query("SELECT hash FROM signins").all() as { hash: string }[];
    expect(rows).toEqual([{ hash: sessionId(cookie) }]);
    expect(rows[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(startSession(db, "alice", NOW, META)).not.toBe(cookie);
  });

  test("a session lasts 30 days from last use; use is written at most once an hour", () => {
    const cookie = startSession(db, "alice", NOW, META);
    const lastUsed = () => listSessions(db, "alice")[0]!.lastUsedAt;
    expect(sessionUser(db, cookie, later(30 * MINUTE))).toBe("alice");
    expect(lastUsed()).toBe(NOW.toISOString()); // under an hour: not written
    expect(sessionUser(db, cookie, later(29 * DAY))).toBe("alice");
    expect(lastUsed()).toBe(later(29 * DAY).toISOString());
    expect(sessionUser(db, cookie, later(58 * DAY))).toBe("alice"); // 29 days after the last use

    const idle = startSession(db, "bob", NOW, META);
    expect(sessionUser(db, idle, later(31 * DAY))).toBeNull();
    expect(sessionUser(db, idle, later(30 * DAY))).toBeNull(); // exactly 30 days: over
  });

  test("ending one session, or all of a person's but one, emits session-ended for each", () => {
    const seen: PersonEvent[] = [];
    const off = onPersonChange((e) => seen.push(e));
    try {
      const a1 = startSession(db, "alice", NOW, META);
      const a2 = startSession(db, "alice", NOW, META);
      const a3 = startSession(db, "alice", NOW, META);
      const b1 = startSession(db, "bob", NOW, META);
      endSession(db, a1);
      expect(sessionUser(db, a1, NOW)).toBeNull();
      expect(seen).toEqual([{ type: "session-ended", session: sessionId(a1) }]);
      endSession(db, a1); // already gone: nothing to announce
      expect(seen.length).toBe(1);

      endSessionsOf(db, "alice", sessionId(a3));
      expect(sessionUser(db, a2, NOW)).toBeNull();
      expect(sessionUser(db, a3, NOW)).toBe("alice");
      expect(sessionUser(db, b1, NOW)).toBe("bob");
      expect(seen.slice(1)).toEqual([{ type: "session-ended", session: sessionId(a2) }]);
      endSessionsOf(db, "alice");
      expect(sessionUser(db, a3, NOW)).toBeNull();
    } finally {
      off();
    }
  });

  test("listSessions shows a person's sessions; purgeSignins removes the expired ones", () => {
    const a = startSession(db, "alice", NOW, META);
    startSession(db, "alice", later(20 * DAY), { address: "198.51.100.1", agent: "other" });
    startSession(db, "bob", NOW, META);
    const list = listSessions(db, "alice", sessionId(a));
    expect(list.map((s) => s.address).sort()).toEqual(["198.51.100.1", "203.0.113.7"]);
    expect(list.find((s) => s.id === sessionId(a))).toEqual({
      id: sessionId(a), createdAt: NOW.toISOString(), lastUsedAt: NOW.toISOString(), agent: "test-agent", address: "203.0.113.7", current: true,
    });
    expect(list.filter((s) => s.current).length).toBe(1);
    expect(purgeSignins(db, later(31 * DAY))).toBe(2);
    expect(listSessions(db, "alice").length).toBe(1);
    expect(listSessions(db, "bob")).toEqual([]);
  });

  test("a password change ends the person's other sessions; disabling ends all and says so", async () => {
    createAccount(db, { name: "alice", role: "admin" });
    createAccount(db, { name: "bob", role: "member" });
    const keep = startSession(db, "bob", NOW, META);
    const other = startSession(db, "bob", NOW, META);
    await setPassword(db, "bob", PASSWORD, sessionId(keep));
    expect(sessionUser(db, keep, NOW)).toBe("bob");
    expect(sessionUser(db, other, NOW)).toBeNull();
    await setPassword(db, "bob", PASSWORD);
    expect(sessionUser(db, keep, NOW)).toBeNull();

    const seen: PersonEvent[] = [];
    const off = onPersonChange((e) => seen.push(e));
    try {
      const s = startSession(db, "bob", NOW, META);
      updateAccount(db, "bob", { displayName: "Bob" }); // not a disable: nothing ends
      expect(sessionUser(db, s, NOW)).toBe("bob");
      updateAccount(db, "bob", { disabled: true });
      expect(sessionUser(db, s, NOW)).toBeNull();
      expect(seen).toEqual([{ type: "session-ended", session: sessionId(s) }, { type: "disabled", name: "bob" }]);
      updateAccount(db, "bob", { disabled: true }); // already disabled: nothing new
      expect(seen.length).toBe(2);
    } finally {
      off();
    }
  });
});

describe("throttle (domain)", () => {
  // A throttle of its own for each test, as each server has.
  let allowAttempt: Throttle["allowAttempt"];
  let recordFailure: Throttle["recordFailure"];
  let clear: Throttle["clear"];
  let queueCheck: Throttle["queueCheck"];
  beforeEach(() => {
    ({ allowAttempt, recordFailure, clear, queueCheck } = createThrottle());
  });

  test("five failures for a name at an address close that pair for the rest of the 15 minutes", () => {
    const key = "pair:t1";
    const t = NOW.getTime();
    for (let i = 0; i < 5; i++) {
      expect(allowAttempt(key, t + i)).toBe(true);
      recordFailure(key, t + i);
    }
    expect(allowAttempt(key, t + 5)).toBe(false);
    expect(allowAttempt(key, t + 15 * MINUTE - 1)).toBe(false);
    expect(allowAttempt(key, t + 15 * MINUTE)).toBe(true); // the window started at the first failure
    recordFailure(key, t + 15 * MINUTE);
    expect(allowAttempt(key, t + 15 * MINUTE + 1)).toBe(true); // a new window, one failure in it
  });

  test("an address takes twenty failures; clear forgets a key", () => {
    const t = NOW.getTime();
    for (let i = 0; i < 20; i++) {
      expect(allowAttempt("addr:t2", t)).toBe(true);
      recordFailure("addr:t2", t);
    }
    expect(allowAttempt("addr:t2", t)).toBe(false);
    clear("addr:t2");
    expect(allowAttempt("addr:t2", t)).toBe(true);
  });

  test("two throttles share nothing", () => {
    const other = createThrottle();
    for (let i = 0; i < 5; i++) recordFailure("pair:t3", 0);
    expect(allowAttempt("pair:t3", 0)).toBe(false);
    expect(other.allowAttempt("pair:t3", 0)).toBe(true);
  });

  test("a key that is not a pair or an address is a programming error", () => {
    expect(() => allowAttempt("name:alice", 0)).toThrow();
    expect(() => recordFailure("alice", 0)).toThrow();
  });

  test("an IPv6 address counts by its /64, so rotating addresses inside one network shares one budget", () => {
    const addr = (address: string) => signinKeys("alice", address).addr;
    const pair = (address: string) => signinKeys("alice", address).pair;
    expect(addr("2001:db8:1:2::1")).toBe(addr("2001:db8:1:2:ffff:ffff:ffff:fffe"));
    expect(pair("2001:db8:1:2::1")).toBe(pair("2001:0db8:0001:0002:0:0:0:99"));
    expect(addr("2001:db8:1:2::1")).toBe(addr("[2001:DB8:1:2::7]")); // brackets, upper case
    expect(addr("2001:db8:1:2::1%eth0")).toBe(addr("2001:db8:1:2::2")); // a zone id is not part of the network
    expect(addr("2001:db8:1:2::1")).not.toBe(addr("2001:db8:1:3::1"));
    expect(addr("::1")).not.toBe(addr("2001:db8::1"));
    expect(addr("2001:db8:1:2:3:4:192.0.2.1")).toBe(addr("2001:db8:1:2::")); // an embedded IPv4 tail is still the host part
    // A budget spent from one /64 is spent for the whole /64, and only for it.
    const t = NOW.getTime();
    for (let i = 0; i < 20; i++) recordFailure(addr(`2001:db8:1:2::${i.toString(16)}`), t);
    expect(allowAttempt(addr("2001:db8:1:2:aaaa::1"), t)).toBe(false);
    expect(allowAttempt(addr("2001:db8:1:3::1"), t)).toBe(true);
  });

  test("an IPv4 address counts in full, written either way", () => {
    const addr = (address: string) => signinKeys("alice", address).addr;
    expect(addr("::ffff:192.0.2.1")).toBe(addr("192.0.2.1"));
    expect(addr("[::FFFF:192.0.2.1]")).toBe(addr("192.0.2.1"));
    expect(addr("::ffff:c000:201")).toBe(addr("192.0.2.1"));
    expect(signinKeys("alice", "::ffff:192.0.2.1").pair).toBe(signinKeys("alice", "192.0.2.1").pair);
    expect(addr("192.0.2.1")).not.toBe(addr("192.0.2.2"));
    expect(addr("192.0.2.1")).toBe("addr:192.0.2.1");
  });

  test("an address that is not one, or is empty or huge, still makes usable keys of a bounded size", () => {
    for (const odd of ["", "not an address", ":::", "1:2:3:4:5:6:7:8:9", "2001:db8::1::2", "[", "%", "x".repeat(10_000), "1.2.3.4.5"]) {
      const { pair, addr } = signinKeys("alice", odd);
      expect(addr.length).toBeLessThanOrEqual("addr:".length + 128);
      expect(pair.length).toBeLessThanOrEqual("pair:".length + 64 + 1 + 128);
      expect(allowAttempt(addr, 0)).toBe(true);
      recordFailure(pair, 0);
    }
    expect(signinKeys("alice", "x".repeat(200)).addr).toBe(signinKeys("alice", "x".repeat(300)).addr);
  });

  test("at most four password checks run at once; a fifth waits its turn and is not refused", async () => {
    const releases: (() => void)[] = [];
    let running = 0;
    let most = 0;
    const check = () => queueCheck(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running--;
      return "done";
    });
    const all = Array.from({ length: 6 }, check);
    await Bun.sleep(10);
    expect(running).toBe(4);
    releases.shift()!();
    await Bun.sleep(10);
    expect(running).toBe(4); // the fifth took the freed turn
    while (releases.length > 0) {
      releases.shift()!();
      await Bun.sleep(5);
    }
    expect(await Promise.all(all)).toEqual(Array(6).fill("done"));
    expect(most).toBe(4);
  });
});

describe("group changes (domain)", () => {
  let dir: string;
  let db: Database;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-groups-"));
    db = openDb(dir);
  });
  afterEach(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("changing an account's groups announces it for that name; anything else does not", () => {
    createAccount(db, { name: "alice", role: "admin" });
    createAccount(db, { name: "carol", role: "member" });
    const seen: PersonEvent[] = [];
    const off = onPersonChange((e) => seen.push(e));
    try {
      updateAccount(db, "carol", { groups: ["team"] });
      expect(seen).toEqual([{ type: "groups-changed", name: "carol" }]);
      updateAccount(db, "carol", { groups: ["team"] }); // the same groups: nothing changed
      updateAccount(db, "carol", { displayName: "Carol", role: "admin" });
      expect(seen).toHaveLength(1);
      updateAccount(db, "carol", { groups: [] });
      expect(seen).toEqual([{ type: "groups-changed", name: "carol" }, { type: "groups-changed", name: "carol" }]);
    } finally {
      off();
    }
  });
});

// ---- over HTTP, builtin mode ----

type Server = Running & { base: string; contentBase: string };

async function builtin(env: Record<string, string> = {}): Promise<Server> {
  const r = await start({ FOLIO_AUTH: "builtin", ...env });
  return { ...r, base: `http://127.0.0.1:${r.srv.app.port}`, contentBase: `http://127.0.0.1:${r.srv.content.port}` };
}

async function addUser(r: Running, name: string, role: "admin" | "member" = "member"): Promise<void> {
  createAccount(r.srv.db, { name, role });
  await setPassword(r.srv.db, name, PASSWORD);
}

const signIn = (r: Server, name: string, password: string, headers: Record<string, string> = {}) =>
  fetch(`${r.base}/api/signin`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ name, password }) });

async function errorOf(res: Response, status: number): Promise<{ code: string; message: string }> {
  expect(res.status).toBe(status);
  return ((await res.json()) as { error: { code: string; message: string } }).error;
}

// The cookie pair ("name=value") a Set-Cookie header sets.
const cookiePair = (res: Response): string => (res.headers.get("set-cookie") ?? "").split(";")[0]!;
const attributes = (res: Response): string[] => (res.headers.get("set-cookie") ?? "").split(";").slice(1).map((a) => a.trim());

async function signedIn(r: Server, name = "alice"): Promise<string> {
  const res = await signIn(r, name, PASSWORD);
  expect(res.status).toBe(204);
  return cookiePair(res);
}

describe("sign-in over HTTP", () => {
  let r: Server;
  beforeAll(async () => {
    r = await builtin();
    await addUser(r, "alice", "admin");
    await addUser(r, "bob");
    await addUser(r, "carol");
  });
  afterAll(async () => {
    await stop(r);
  });

  test("signing in sets an HttpOnly, SameSite=Lax cookie (not Secure on http) that opens the API", async () => {
    const res = await signIn(r, "alice", PASSWORD);
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const pair = cookiePair(res);
    expect(pair).toMatch(/^folio_session=[A-Za-z0-9_-]{43}$/);
    const attrs = attributes(res).map((a) => a.toLowerCase());
    expect(attrs).toContain("httponly");
    expect(attrs).toContain("samesite=lax");
    expect(attrs).toContain("path=/");
    expect(attrs).not.toContain("secure");
    expect(attrs.some((a) => a.startsWith("domain"))).toBe(false);

    const list = await fetch(`${r.base}/api/artifacts`, { headers: { Cookie: pair } });
    expect(list.status).toBe(200);
    expect((await fetch(`${r.base}/api/artifacts`)).status).toBe(401);
    expect((await fetch(`${r.base}/api/artifacts`, { headers: { Cookie: "folio_session=nope" } })).status).toBe(401);
    // Upper-case letters in the name are the same account.
    expect((await signIn(r, "Alice", PASSWORD)).status).toBe(204);
  });

  test("a wrong password, an unknown name and a bad body", async () => {
    expect(await errorOf(await signIn(r, "carol", "not the password"), 401)).toEqual(WRONG);
    expect(await errorOf(await signIn(r, "nobody-here", PASSWORD), 401)).toEqual(WRONG);
    const bad = await fetch(`${r.base}/api/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect((await errorOf(bad, 400)).code).toBe("bad_request");
    expect((await fetch(`${r.base}/api/signin`)).status).toBe(405);
  });

  test("the sixth wrong try is throttled, even with the right password, without a password check", async () => {
    // From a fresh address, so earlier tests' failures do not count.
    const t = await builtin({ FOLIO_TRUST_PROXY: "1" });
    try {
      await addUser(t, "bob");
      const from = { "X-Forwarded-For": "198.51.100.9" };
      for (let i = 0; i < 5; i++) expect(await errorOf(await signIn(t, "bob", "wrong password!", from), 401)).toEqual(WRONG);
      const verify = spyOn(Bun.password, "verify");
      try {
        const throttled = await errorOf(await signIn(t, "bob", PASSWORD, from), 429);
        expect(throttled).toEqual({ code: "throttled", message: WRONG.message });
        expect(verify).not.toHaveBeenCalled();
      } finally {
        verify.mockRestore();
      }
    } finally {
      await stop(t);
    }
  });

  test("behind a trusted proxy each X-Forwarded-For address throttles on its own; without trust the header is ignored", async () => {
    const trusted = await builtin({ FOLIO_TRUST_PROXY: "1" });
    const untrusted = await builtin();
    try {
      for (const s of [trusted, untrusted]) await addUser(s, "alice");
      for (const s of [trusted, untrusted]) {
        for (let i = 0; i < 5; i++) await signIn(s, "alice", "wrong password!", { "X-Forwarded-For": "198.51.100.9, 192.0.2.1" });
      }
      // The last entry is the one the proxy added: 192.0.2.1 is throttled, 192.0.2.2 is not.
      expect((await signIn(trusted, "alice", PASSWORD, { "X-Forwarded-For": "198.51.100.9, 192.0.2.1" })).status).toBe(429);
      expect((await signIn(trusted, "alice", PASSWORD, { "X-Forwarded-For": "192.0.2.1, 192.0.2.2" })).status).toBe(204);
      // Untrusted: all five came from the socket address, whatever the header said.
      expect((await signIn(untrusted, "alice", PASSWORD, { "X-Forwarded-For": "192.0.2.2" })).status).toBe(429);
      // Each server keeps its own limits: the shared server in this file is not throttled by these.
      expect((await signIn(r, "alice", PASSWORD)).status).toBe(204);
    } finally {
      await stop(trusted);
      await stop(untrusted);
    }
  });

  test("an address is throttled after twenty failures across names, never a name alone", async () => {
    const t = await builtin({ FOLIO_TRUST_PROXY: "1" });
    try {
      await addUser(t, "alice");
      const from = (address: string) => ({ "X-Forwarded-For": address });
      for (let i = 0; i < 20; i++) await signIn(t, `guess-${i}`, "wrong password!", from("192.0.2.50"));
      expect((await signIn(t, "alice", PASSWORD, from("192.0.2.50"))).status).toBe(429);
      expect((await signIn(t, "alice", PASSWORD, from("192.0.2.51"))).status).toBe(204);
      // Five failures for alice from one address do not lock her out of another.
      for (let i = 0; i < 5; i++) await signIn(t, "alice", "wrong password!", from("192.0.2.60"));
      expect((await signIn(t, "alice", PASSWORD, from("192.0.2.60"))).status).toBe(429);
      expect((await signIn(t, "alice", PASSWORD, from("192.0.2.61"))).status).toBe(204);
    } finally {
      await stop(t);
    }
  });

  test("a cross-site sign-in is refused before anything is counted", async () => {
    const t = await builtin();
    try {
      await addUser(t, "bob");
      for (let i = 0; i < 6; i++) {
        const res = await signIn(t, "bob", "wrong password!", i % 2 ? { Origin: "https://evil.example" } : { "Sec-Fetch-Site": "cross-site" });
        expect((await errorOf(res, 403)).code).toBe("cross_site");
      }
      const loginCsrf = await signIn(t, "bob", PASSWORD, { Origin: "https://evil.example" });
      expect((await errorOf(loginCsrf, 403)).code).toBe("cross_site");
      expect(loginCsrf.headers.get("set-cookie")).toBeNull();
      expect((await signIn(t, "bob", PASSWORD, { Origin: t.app, "Sec-Fetch-Site": "same-origin" })).status).toBe(204);
      const out = await fetch(`${t.base}/api/signout`, { method: "POST", headers: { Origin: "https://evil.example" } });
      expect((await errorOf(out, 403)).code).toBe("cross_site");
    } finally {
      await stop(t);
    }
  });

  test("signing out ends the session and clears the cookie", async () => {
    const pair = await signedIn(r, "bob");
    const out = await fetch(`${r.base}/api/signout`, { method: "POST", headers: { Cookie: pair } });
    expect(out.status).toBe(204);
    expect(cookiePair(out)).toBe("folio_session=");
    expect(attributes(out).map((a) => a.toLowerCase())).toContain("max-age=0");
    expect((await fetch(`${r.base}/api/artifacts`, { headers: { Cookie: pair } })).status).toBe(401);
    // Signed out already: still fine.
    expect((await fetch(`${r.base}/api/signout`, { method: "POST" })).status).toBe(204);
  });

  test("signing in again replaces the session the browser had", async () => {
    const first = await signedIn(r, "bob");
    const again = await signIn(r, "carol", PASSWORD, { Cookie: first });
    expect(again.status).toBe(204);
    expect(cookiePair(again)).not.toBe(first);
    expect((await fetch(`${r.base}/api/artifacts`, { headers: { Cookie: first } })).status).toBe(401);
  });

  test("disabling a user refuses their next cookie request and their agent token", async () => {
    const t = await builtin();
    try {
      await addUser(t, "alice", "admin");
      await addUser(t, "carol");
      const pair = await signedIn(t, "carol");
      const token = createAgentToken(t.srv.db, "carols-bot", "carol");
      const bearer = { Authorization: `Bearer ${token}` };
      expect((await fetch(`${t.base}/api/artifacts`, { headers: { Cookie: pair } })).status).toBe(200);
      expect((await fetch(`${t.base}/api/artifacts`, { headers: bearer })).status).toBe(200);
      updateAccount(t.srv.db, "carol", { disabled: true });
      expect((await fetch(`${t.base}/api/artifacts`, { headers: { Cookie: pair } })).status).toBe(401);
      expect((await fetch(`${t.base}/api/artifacts`, { headers: bearer })).status).toBe(401);
      expect(await errorOf(await signIn(t, "carol", PASSWORD), 401)).toEqual(WRONG);
    } finally {
      await stop(t);
    }
  });

  test("a bearer header is the whole identity: a cookie beside a bad token does not sign anyone in", async () => {
    const pair = await signedIn(r, "alice");
    const res = await fetch(`${r.base}/api/artifacts`, { headers: { Cookie: pair, Authorization: "Bearer folio_nope" } });
    expect(res.status).toBe(401);
  });

  test("gateway headers mean nothing in builtin mode", async () => {
    expect((await fetch(`${r.base}/api/artifacts`, { headers: GATEWAY })).status).toBe(401);
    const page = await fetch(`${r.base}/`, { headers: GATEWAY, redirect: "manual" });
    expect(page.status).toBe(303);
  });

  test("an unsigned-in page redirects to /signin?next=<path>; the API answers 401 JSON", async () => {
    for (const [path, next] of [["/", "/"], ["/a/some-id", "/a/some-id"], ["/a/some-id?v=2", "/a/some-id?v=2"]] as const) {
      const res = await fetch(`${r.base}${path}`, { redirect: "manual" });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`/signin?next=${encodeURIComponent(next)}`);
    }
    const api = await fetch(`${r.base}/api/artifacts`);
    expect(api.status).toBe(401);
    expect(api.headers.get("content-type")).toContain("application/json");
    const pair = await signedIn(r, "alice");
    expect((await fetch(`${r.base}/a/some-id`, { headers: { Cookie: pair }, redirect: "manual" })).status).toBe(200);
  });

  test("the sign-in page returns only to a same-origin path", async () => {
    const nextOf = async (raw: string | null) => {
      const res = await fetch(`${r.base}/signin${raw === null ? "" : `?next=${encodeURIComponent(raw)}`}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const html = await res.text();
      expect(html).toContain("<title>Sign in · TraceFolio</title>");
      return /data-next="([^"]*)"/.exec(html)?.[1];
    };
    expect(await nextOf("/a/xyz?v=2")).toBe("/a/xyz?v=2");
    expect(await nextOf("/a/b&c")).toBe("/a/b&amp;c");
    expect(await nextOf(null)).toBe("/");
    for (const bad of ["//evil.example/x", "/\\evil.example", "https://evil.example/", "evil", "", "/\t/evil.example", "/\n/evil.example", "javascript:alert(1)"]) {
      expect(await nextOf(bad)).toBe("/");
    }
    expect(await nextOf('/a"><script>')).toBe("/a&quot;&gt;&lt;script&gt;"); // escaped into the attribute
  });

  test("a view token stops working on the content port once its user is disabled", async () => {
    const t = await builtin();
    try {
      await addUser(t, "alice", "admin");
      await addUser(t, "bob");
      const pair = await signedIn(t, "bob");
      const asBob = { Cookie: pair, Origin: t.app };
      const form = new FormData();
      form.set("page", "<title>Bob's</title><p>hello</p>");
      const made = await fetch(`${t.base}/api/artifacts`, { method: "POST", headers: asBob, body: form });
      expect(made.status).toBe(201);
      const { id } = (await made.json()) as { id: string };
      const minted = await fetch(`${t.base}/api/artifacts/${id}/view-token`, { method: "POST", headers: asBob });
      const { src } = (await minted.json()) as { src: string };
      const page = src.replace(t.content, t.contentBase);
      expect((await fetch(page)).status).toBe(200);
      updateAccount(t.srv.db, "bob", { disabled: true });
      const refused = await fetch(page);
      expect(await errorOf(refused, 401)).toEqual({ code: "token_expired", message: "this view link has expired; reopen the artifact" });
    } finally {
      await stop(t);
    }
  });

  test("signing out or being disabled ends that person's open event streams", async () => {
    const t = await builtin();
    try {
      await addUser(t, "alice", "admin");
      await addUser(t, "bob");
      const first = await signedIn(t, "bob");
      const second = await signedIn(t, "bob");
      const form = new FormData();
      form.set("page", "<p>x</p>");
      const made = await fetch(`${t.base}/api/artifacts`, { method: "POST", headers: { Cookie: first }, body: form });
      const { id } = (await made.json()) as { id: string };
      const bot = createAgentToken(t.srv.db, "bobs-bot", "bob");
      // The response arrives once the stream has subscribed (it sends ": open" from start()), so each
      // is listening before anything ends it; the bodies are read from then on.
      const open = async (headers: Record<string, string>) => {
        const res = await fetch(`${t.base}/api/artifacts/${id}/events`, { headers });
        expect(res.status).toBe(200);
        return res;
      };
      const viaFirst = readAll(await open({ Cookie: first }));
      const viaSecond = readAll(await open({ Cookie: second }));
      const viaBot = readAll(await open({ Authorization: `Bearer ${bot}` }));
      expect((await fetch(`${t.base}/api/signout`, { method: "POST", headers: { Cookie: first } })).status).toBe(204);
      expect(await viaFirst).toContain("event: revoked");
      updateAccount(t.srv.db, "bob", { disabled: true });
      expect(await viaSecond).toContain("event: revoked");
      expect(await viaBot).toContain("event: revoked");
    } finally {
      await stop(t);
    }
  });

  test("leaving the group that grants access ends that person's open streams; keeping another that grants it does not", async () => {
    const t = await builtin();
    try {
      await addUser(t, "alice", "admin");
      for (const name of ["bob", "carol", "dave"]) await addUser(t, name);
      updateAccount(t.srv.db, "carol", { groups: ["team"] });
      updateAccount(t.srv.db, "dave", { groups: ["team", "staff"] });
      const asBob = { Cookie: await signedIn(t, "bob") };
      const form = new FormData();
      form.set("page", "<p>x</p>");
      const made = await fetch(`${t.base}/api/artifacts`, { method: "POST", headers: asBob, body: form });
      const { id } = (await made.json()) as { id: string };
      const grants = await fetch(`${t.base}/api/artifacts/${id}/grants`, {
        method: "PUT", headers: { ...asBob, "Content-Type": "application/json" },
        body: JSON.stringify({ grants: [{ principal: "group:team", level: "view" }, { principal: "group:staff", level: "view" }] }),
      });
      expect(grants.status).toBe(200);
      const carol = await follow(t, id, { Cookie: await signedIn(t, "carol") });
      const dave = await follow(t, id, { Cookie: await signedIn(t, "dave") });
      try {
        updateAccount(t.srv.db, "carol", { groups: [] });
        updateAccount(t.srv.db, "dave", { groups: ["staff"] });
        await untilTrue("carol's stream to end", () => carol.done);
        expect(carol.text).toContain("event: revoked");
        await Bun.sleep(200);
        expect(dave.done).toBe(false);
        expect(dave.text).not.toContain("revoked");
      } finally {
        carol.close();
        dave.close();
      }
    } finally {
      await stop(t);
    }
  });

  test("a sharing change re-checks an open stream with the person's groups as they are now, not as they were when it opened", async () => {
    const t = await builtin();
    try {
      await addUser(t, "alice", "admin");
      await addUser(t, "bob");
      await addUser(t, "carol");
      updateAccount(t.srv.db, "carol", { groups: ["team"] });
      const asBob = { Cookie: await signedIn(t, "bob") };
      const form = new FormData();
      form.set("page", "<p>x</p>");
      const made = await fetch(`${t.base}/api/artifacts`, { method: "POST", headers: asBob, body: form });
      const { id } = (await made.json()) as { id: string };
      const share = async (group: string) => {
        const res = await fetch(`${t.base}/api/artifacts/${id}/grants`, {
          method: "PUT", headers: { ...asBob, "Content-Type": "application/json" },
          body: JSON.stringify({ grants: [{ principal: `group:${group}`, level: "view" }] }),
        });
        expect(res.status).toBe(200);
      };
      await share("team");
      const carol = await follow(t, id, { Cookie: await signedIn(t, "carol") });
      try {
        updateAccount(t.srv.db, "carol", { groups: ["team", "staff"] });
        await share("staff"); // she is in staff now, though she was not when the stream opened
        await Bun.sleep(200);
        expect(carol.done).toBe(false);
        updateAccount(t.srv.db, "carol", { groups: ["team"] });
        await untilTrue("carol's stream to end", () => carol.done);
        expect(carol.text).toContain("event: revoked");
      } finally {
        carol.close();
      }
    } finally {
      await stop(t);
    }
  });
});

// Follows an event stream in the background until the server ends it or the test closes it.
async function follow(r: Server, id: string, headers: Record<string, string>) {
  const abort = new AbortController();
  const res = await fetch(`${r.base}/api/artifacts/${id}/events`, { headers, signal: abort.signal });
  expect(res.status).toBe(200);
  const state = { text: "", done: false, close: () => abort.abort() };
  void (async () => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        state.text += decoder.decode(value, { stream: true });
      }
    } catch {
      // closed by the test
    }
    state.done = true;
  })();
  return state;
}

async function untilTrue(what: string, ok: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

// The dummy hash an unknown name is checked against, in a fresh process each time (see the probe).
describe("the dummy hash", () => {
  const probe = async (mode: string): Promise<Record<string, unknown>> => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "support", "dummy-hash-probe.ts"), mode], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, err }).toEqual({ code: 0, err: "" });
    return JSON.parse(out.trim()) as Record<string, unknown>;
  };

  test("without a server start, the first unknown name makes it (the probe can see the difference)", async () => {
    expect(await probe("cold")).toEqual({ first: "null", second: null, hashCalls: 1 });
  });

  test("the server makes it at start, so the first unknown-name sign-in hashes nothing", async () => {
    expect(await probe("started")).toEqual({ status: 401, hashCalls: 0 });
  });

  test("a failed dummy hash is not kept: the next check makes it again", async () => {
    expect(await probe("retry")).toEqual({ first: "rejected", second: "null", hashCalls: 2 });
  });
});

// Reads a stream to its end (the server closes it after `revoked`), giving up after five seconds.
async function readAll(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = setTimeout(() => void reader.cancel(), 5_000);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(deadline);
  }
}

describe("gateway mode", () => {
  let g: Running;
  beforeAll(async () => {
    g = await start(); // gateway mode
  });
  afterAll(async () => {
    await stop(g);
  });

  test("the sign-in routes and page are not there, and a session cookie means nothing", async () => {
    const base = `http://127.0.0.1:${g.srv.app.port}`;
    expect((await fetch(`${base}/signin`)).status).toBe(404);
    const signin = await fetch(`${base}/api/signin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "alice", password: PASSWORD }) });
    expect(signin.status).toBe(404);
    expect((await fetch(`${base}/api/signout`, { method: "POST" })).status).toBe(404);
    const cookie = startSession(g.srv.db, "alice", new Date(), META);
    expect((await fetch(`${base}/api/artifacts`, { headers: { Cookie: `folio_session=${cookie}` } })).status).toBe(401);
    // A gateway key beside a bearer header makes it a gateway user's request: checked as one.
    const token = createAgentToken(g.srv.db, "gw-bot", "alice");
    const form = new FormData();
    form.set("page", "<p>x</p>");
    const mixed = await fetch(`${base}/api/artifacts`, {
      method: "POST", headers: { ...GATEWAY, Authorization: `Bearer ${token}`, Origin: "https://evil.example" }, body: form,
    });
    expect((await errorOf(mixed, 403)).code).toBe("cross_site");
    const bearerOnly = await fetch(`${base}/api/artifacts`, { method: "POST", headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" }, body: form });
    expect(bearerOnly.status).toBe(201);
    // An unsigned-in page in gateway mode is the plain 401 page, as before.
    expect((await fetch(`${base}/a/x`, { redirect: "manual" })).status).toBe(401);
  });

  test("a gateway user with a disabled account is refused, like their agents; a user with no account is not", async () => {
    const base = `http://127.0.0.1:${g.srv.app.port}`;
    const as = (user: string) => ({ "Folio-Gateway-Key": "gw-key", "Remote-User": user });
    createAccount(g.srv.db, { name: "dave", role: "member" });
    expect((await fetch(`${base}/api/artifacts`, { headers: as("dave") })).status).toBe(200);
    updateAccount(g.srv.db, "dave", { disabled: true });
    expect(await errorOf(await fetch(`${base}/api/artifacts`, { headers: as("dave") }), 401)).toMatchObject({ code: "unauthorized" });
    expect((await fetch(`${base}/api/artifacts`, { headers: as("carol") })).status).toBe(200); // no account: a gateway-mode person
    updateAccount(g.srv.db, "dave", { disabled: false });
    expect((await fetch(`${base}/api/artifacts`, { headers: as("dave") })).status).toBe(200);
  });
});

describe("https app origin", () => {
  test("the cookie is __Host-folio_session and Secure", async () => {
    const t = await builtin({ FOLIO_PUBLIC_APP_ORIGIN: "https://folio.example", FOLIO_PUBLIC_CONTENT_ORIGIN: "https://content.folio.example", FOLIO_TRUST_PROXY: "0" });
    try {
      await addUser(t, "alice", "admin");
      const res = await signIn(t, "alice", PASSWORD);
      expect(res.status).toBe(204);
      expect(cookiePair(res)).toMatch(/^__Host-folio_session=[A-Za-z0-9_-]{43}$/);
      const attrs = attributes(res).map((a) => a.toLowerCase());
      expect(attrs).toContain("secure");
      expect(attrs).toContain("httponly");
      expect(attrs).toContain("samesite=lax");
      expect(attrs).toContain("path=/");
      expect(attrs.some((a) => a.startsWith("domain"))).toBe(false);
      // The plain name is not read on an https origin.
      const value = cookiePair(res).split("=")[1]!;
      expect((await fetch(`${t.base}/api/artifacts`, { headers: { Cookie: `folio_session=${value}` } })).status).toBe(401);
      expect((await fetch(`${t.base}/api/artifacts`, { headers: { Cookie: cookiePair(res) } })).status).toBe(200);
      const out = await fetch(`${t.base}/api/signout`, { method: "POST", headers: { Cookie: cookiePair(res) } });
      expect(cookiePair(out)).toBe("__Host-folio_session=");
      expect(attributes(out).map((a) => a.toLowerCase())).toContain("secure");
    } finally {
      await stop(t);
    }
  });
});
