// The update checker: release tags and versions, the one request it makes, when the weekly check is
// due, the notice an admin sees (and dismisses), the admin-only routes, the account view's notice,
// the server's check at start, and folio-admin's update commands. Nothing here reaches the network:
// the check gets a fake fetch, and the servers ask a local fake release server.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/admin";
import { createAccount, setPassword } from "../src/domain/accounts";
import { createAgentToken } from "../src/domain/tokens";
import {
  CHECK_TIMEOUT_MS, UpdateError, checkIfDue, checkNow, clearInstalledVersion, compareVersions, currentVersion, dismiss, fetchLatest, noticeFor,
  parseVersion, recordUpdate, setChecksEnabled, updateStatus,
} from "../src/domain/updates";
import { openDb } from "../src/store/db";
import { GATEWAY, start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-11-26T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

// Versions relative to the one this checkout runs, so the tests hold whatever package.json says.
const [major, minor] = parseVersion(currentVersion());
const NEXT = `${major}.${minor + 1}.0`;
const AFTER_NEXT = `${major}.${minor + 2}.0`;

const release = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag, html_url: `https://example.com/releases/${tag}`, published_at: "2026-11-20T00:00:00Z", body: "What changed.", ...extra,
});

type Seen = { url: string; init: RequestInit | undefined };

// A fake fetch that answers every request with `answer` and remembers what it was asked.
function fakeFetch(answer: () => Response | Promise<Response>): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return answer();
  }) as typeof fetch;
  return { fetch: f, seen };
}

const answering = (body: unknown, status = 200) => fakeFetch(() => Response.json(body, { status }));
const URL_CFG = { updateUrl: "https://updates.example.com/releases/latest" };

async function updateErrorOf(p: Promise<unknown>): Promise<UpdateError> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(UpdateError);
  return err as UpdateError;
}

describe("versions", () => {
  test("a release tag is vX.Y.Z or X.Y.Z, nothing else", () => {
    expect(parseVersion("v1.2.3")).toEqual([1, 2, 3]);
    expect(parseVersion("1.2.3")).toEqual([1, 2, 3]);
    expect(parseVersion("v0.10.0")).toEqual([0, 10, 0]);
    for (const bad of ["v1.2", "v1.2.3-beta", "latest", "v01.2.3", "", "V1.2.3", " 1.2.3", "1.2.3.4", "v1.2.99999999999999999999"]) {
      let code: string | null = null;
      try {
        parseVersion(bad);
      } catch (e) {
        code = (e as UpdateError).code;
      }
      expect(code).toBe("bad_release_tag");
    }
  });

  test("versions compare by number, not as text", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("0.9.9", "0.10.0")).toBeLessThan(0);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("2.0.0", "1.99.99")).toBeGreaterThan(0);
  });

  test("the running version is package.json's", async () => {
    const pkg = (await Bun.file(join(import.meta.dir, "..", "package.json")).json()) as { version: string };
    expect(currentVersion()).toBe(pkg.version);
  });
});

describe("fetchLatest", () => {
  test("sends a plain GET with exactly two headers of its own, and no token or install data", async () => {
    const f = answering(release("v1.2.3"));
    await fetchLatest("https://updates.example.com/releases/latest", f.fetch);
    expect(f.seen).toHaveLength(1);
    const { url, init } = f.seen[0]!;
    expect(url).toBe("https://updates.example.com/releases/latest");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(Object.fromEntries(new Headers(init?.headers).entries())).toEqual({
      accept: "application/vnd.github+json", "user-agent": "TraceFolio",
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal); // the timeout
    expect(CHECK_TIMEOUT_MS).toBe(10_000);
  });

  test("200 gives the release, its notes capped at 4000 characters", async () => {
    const notes = "é".repeat(5000);
    const got = await fetchLatest("u", answering(release("v1.2.3", { body: notes })).fetch);
    expect(got).toEqual({ version: "1.2.3", tag: "v1.2.3", url: "https://example.com/releases/v1.2.3", publishedAt: "2026-11-20T00:00:00Z", notes: "é".repeat(4000) });
    const bare = await fetchLatest("u", answering(release("2.0.0", { body: null, published_at: null })).fetch);
    expect(bare).toEqual({ version: "2.0.0", tag: "2.0.0", url: "https://example.com/releases/2.0.0", publishedAt: null, notes: "" });
  });

  test("a published_at that is not a readable date is dropped (null), not the release", async () => {
    for (const published_at of ["yesterday", "", "2026-13-45T99:00:00Z"]) {
      const got = await fetchLatest("u", answering(release("v1.2.3", { published_at })).fetch);
      expect(got).toMatchObject({ version: "1.2.3", publishedAt: null });
    }
  });

  test("404 means no release yet: null", async () => {
    expect(await fetchLatest("u", answering({ message: "Not Found" }, 404).fetch)).toBeNull();
  });

  test("403, 500 and a timeout are check_failed, carrying the status", async () => {
    for (const status of [403, 500]) {
      const err = await updateErrorOf(fetchLatest("u", answering({ message: "no" }, status).fetch));
      expect(err.code).toBe("check_failed");
      expect(err.status).toBe(status);
      expect(err.message).toContain(String(status));
    }
    const timedOut = fakeFetch(() => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")));
    const err = await updateErrorOf(fetchLatest("u", timedOut.fetch));
    expect(err.code).toBe("check_failed");
    expect(err.status).toBeNull();
  });

  test("a bad tag is bad_release_tag; an answer that is not a release, or a page link that is not http(s), is check_failed", async () => {
    expect((await updateErrorOf(fetchLatest("u", answering(release("v0.3.0-beta")).fetch))).code).toBe("bad_release_tag");
    expect((await updateErrorOf(fetchLatest("u", answering(release("latest")).fetch))).code).toBe("bad_release_tag");
    for (const body of [[], { tag_name: 1 }, release("v1.0.0", { html_url: "javascript:alert(1)" }), release("v1.0.0", { body: 5 })]) {
      expect((await updateErrorOf(fetchLatest("u", answering(body).fetch))).code).toBe("check_failed");
    }
    const notJson = fakeFetch(() => new Response("<html>", { status: 200 }));
    expect((await updateErrorOf(fetchLatest("u", notJson.fetch))).code).toBe("check_failed");
  });
});

describe("the update state", () => {
  let dir: string;
  let db: Database;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-updates-"));
    db = openDb(dir);
  });
  afterEach(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const setState = (columns: Record<string, string | number | null>) => {
    const names = Object.keys(columns);
    db.query(`UPDATE update_state SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = 1`).run(...Object.values(columns));
  };

  test("a new install: checks on, never checked, nothing known", () => {
    expect(updateStatus(db, "bob")).toEqual({
      current: currentVersion(), latest: null, state: "not_checked", available: false, dismissed: false, checksEnabled: true,
      lastCheckedAt: null, lastAttemptAt: null, lastError: null, installedVersion: null, failure: null, lastUpdate: null,
    });
  });

  test("checkIfDue: never checked checks; a good check under 7 days old does not; 7 days does", async () => {
    const f = answering(release(`v${NEXT}`));
    await checkIfDue(db, URL_CFG, NOW, f.fetch);
    expect(f.seen).toHaveLength(1);
    expect(updateStatus(db, null)).toMatchObject({ lastCheckedAt: NOW.toISOString(), lastAttemptAt: NOW.toISOString(), available: true });

    setState({ last_checked_at: ago(6 * DAY).toISOString(), last_attempt_at: ago(6 * DAY).toISOString() });
    await checkIfDue(db, URL_CFG, NOW, f.fetch);
    expect(f.seen).toHaveLength(1);

    setState({ last_checked_at: ago(7 * DAY).toISOString(), last_attempt_at: ago(7 * DAY).toISOString() });
    await checkIfDue(db, URL_CFG, NOW, f.fetch);
    expect(f.seen).toHaveLength(2);
  });

  test("checkIfDue does nothing while checks are off", async () => {
    const f = answering(release(`v${NEXT}`));
    setChecksEnabled(db, false);
    await checkIfDue(db, URL_CFG, NOW, f.fetch);
    expect(f.seen).toHaveLength(0);
    expect(updateStatus(db, null).checksEnabled).toBe(false);
    setChecksEnabled(db, true);
    await checkIfDue(db, URL_CFG, NOW, f.fetch);
    expect(f.seen).toHaveLength(1);
  });

  test("a failed check is recorded and retried no sooner than a day later", async () => {
    const failing = answering({ message: "rate limited" }, 403);
    await checkIfDue(db, URL_CFG, ago(25 * HOUR), failing.fetch);
    expect(updateStatus(db, null)).toMatchObject({ lastCheckedAt: null, lastAttemptAt: ago(25 * HOUR).toISOString() });
    expect(updateStatus(db, null).lastError).toContain("403");

    const f = answering(release(`v${NEXT}`));
    setState({ last_attempt_at: ago(23 * HOUR).toISOString() });
    await checkIfDue(db, URL_CFG, NOW, f.fetch);
    expect(f.seen).toHaveLength(0);

    setState({ last_attempt_at: ago(25 * HOUR).toISOString() });
    await checkIfDue(db, URL_CFG, NOW, f.fetch);
    expect(f.seen).toHaveLength(1);
    expect(updateStatus(db, null)).toMatchObject({ lastError: null, lastCheckedAt: NOW.toISOString() });
  });

  test("checkNow works with checks off, and records a bad tag as an error without a notice", async () => {
    setChecksEnabled(db, false);
    const status = await checkNow(db, URL_CFG, answering(release(`v${NEXT}`)).fetch);
    expect(status).toMatchObject({ checksEnabled: false, available: true, latest: { version: NEXT } });
    expect(status.lastCheckedAt).not.toBeNull();

    const bad = await checkNow(db, URL_CFG, answering(release(`v${AFTER_NEXT}-beta`)).fetch);
    expect(bad.lastError).toContain("-beta");
    expect(bad.latest?.version).toBe(NEXT); // what was last seen stays
  });

  test("404 is 'no releases yet', not an error", async () => {
    await checkNow(db, URL_CFG, answering(release(`v${NEXT}`)).fetch);
    const status = await checkNow(db, URL_CFG, answering({ message: "Not Found" }, 404).fetch);
    expect(status).toMatchObject({ state: "no_releases", latest: null, available: false, lastError: null });
    expect(status.lastCheckedAt).not.toBeNull();
  });

  test("noticeFor: an available version not dismissed by this admin; a newer one shows again; none when current", async () => {
    await checkNow(db, URL_CFG, answering(release(`v${NEXT}`)).fetch);
    expect(noticeFor(db, "bob")).toEqual({ version: NEXT, current: currentVersion(), url: `https://example.com/releases/v${NEXT}` });
    dismiss(db, "bob", NEXT);
    expect(noticeFor(db, "bob")).toBeNull();
    expect(updateStatus(db, "bob")).toMatchObject({ available: true, dismissed: true });
    expect(noticeFor(db, "alice")).not.toBeNull(); // per admin

    await checkNow(db, URL_CFG, answering(release(`v${AFTER_NEXT}`)).fetch);
    expect(noticeFor(db, "bob")).toEqual({ version: AFTER_NEXT, current: currentVersion(), url: `https://example.com/releases/v${AFTER_NEXT}` });

    await checkNow(db, URL_CFG, answering(release(`v${currentVersion()}`)).fetch);
    expect(noticeFor(db, "alice")).toBeNull();
    expect(updateStatus(db, "alice")).toMatchObject({ state: "up_to_date", available: false });
  });

  test("installed but not restarted: the latest is not offered again and there is no notice; a newer release is", async () => {
    await checkNow(db, URL_CFG, answering(release(`v${NEXT}`)).fetch);
    expect(updateStatus(db, "bob")).toMatchObject({ state: "available", available: true });
    recordUpdate(db, { from: currentVersion(), to: NEXT, at: NOW, error: null });
    expect(updateStatus(db, "bob")).toMatchObject({
      current: currentVersion(), state: "restart_needed", installedVersion: NEXT, available: false, failure: null, lastUpdate: { to: NEXT },
    });
    expect(noticeFor(db, "bob")).toBeNull();

    await checkNow(db, URL_CFG, answering(release(`v${AFTER_NEXT}`)).fetch);
    expect(updateStatus(db, "bob")).toMatchObject({ state: "restart_needed", installedVersion: NEXT, available: true });
    expect(noticeFor(db, "bob")).toMatchObject({ version: AFTER_NEXT });
  });

  test("a failed install still offers the release", async () => {
    await checkNow(db, URL_CFG, answering(release(`v${NEXT}`)).fetch);
    recordUpdate(db, { from: currentVersion(), to: NEXT, at: NOW, error: "bun install failed" });
    expect(updateStatus(db, "bob")).toMatchObject({
      state: "install_failed", available: true, installedVersion: null, failure: { to: NEXT, error: "bun install failed" },
    });
    expect(noticeFor(db, "bob")).toMatchObject({ version: NEXT });
  });

  test("A installed, then B failed, no restart between: A still waits for the restart, and B is still offered", async () => {
    await checkNow(db, URL_CFG, answering(release(`v${NEXT}`)).fetch);
    recordUpdate(db, { from: currentVersion(), to: NEXT, at: NOW, error: null });
    await checkNow(db, URL_CFG, answering(release(`v${AFTER_NEXT}`)).fetch);
    recordUpdate(db, { from: NEXT, to: AFTER_NEXT, at: NOW, error: "bun install failed" });
    expect(updateStatus(db, "bob")).toMatchObject({
      state: "restart_needed", installedVersion: NEXT, available: true, failure: { to: AFTER_NEXT, error: "bun install failed" },
      lastUpdate: { from: NEXT, to: AFTER_NEXT, error: "bun install failed" },
    });
    expect(noticeFor(db, "bob")).toMatchObject({ version: AFTER_NEXT });

    clearInstalledVersion(db); // restarted on A: the failure to reach B still matters
    expect(updateStatus(db, "bob")).toMatchObject({ state: "install_failed", installedVersion: null, available: true });
  });

  test("a failed install stops mattering once the running version has caught up with it", async () => {
    // As after updating by hand to the release whose install failed, then restarting: the failure is
    // recorded for an older version than the one running.
    await checkNow(db, URL_CFG, answering(release(`v${currentVersion()}`)).fetch);
    recordUpdate(db, { from: "0.0.1", to: currentVersion(), at: NOW, error: "bun install failed" });
    expect(updateStatus(db, "bob")).toMatchObject({
      state: "up_to_date", available: false, failure: null, lastUpdate: { to: currentVersion(), error: "bun install failed" },
    });
    expect(noticeFor(db, "bob")).toBeNull();
  });

  test("the tag is kept exactly as the release gave it; the version is X.Y.Z either way", async () => {
    for (const tag of ["0.3.0", "v0.3.0"]) {
      const status = await checkNow(db, URL_CFG, answering(release(tag)).fetch);
      expect(status.latest).toMatchObject({ version: "0.3.0", tag });
      expect(db.query("SELECT latest_tag, latest_version FROM update_state").get()).toEqual({ latest_tag: tag, latest_version: "0.3.0" });
    }
  });

  test("a check cut short by the server stopping records nothing; a real timeout records check_failed", async () => {
    setState({ last_attempt_at: ago(2 * DAY).toISOString(), last_error: "earlier failure" });
    const before = updateStatus(db, null);
    const hanging = fakeFetch(() => new Promise<Response>(() => {}));
    const waitsForAbort = (async (input: string | URL | Request, init?: RequestInit) => {
      void hanging.fetch(input, init);
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    }) as typeof fetch;
    const stopping = new AbortController();
    const checking = checkIfDue(db, URL_CFG, NOW, waitsForAbort, stopping.signal);
    await until(() => hanging.seen.length === 1);
    stopping.abort();
    await checking;
    expect(updateStatus(db, null)).toEqual(before);

    const timedOut = fakeFetch(() => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")));
    await checkIfDue(db, URL_CFG, NOW, timedOut.fetch, new AbortController().signal);
    expect(updateStatus(db, null)).toMatchObject({ lastAttemptAt: NOW.toISOString() });
    expect(updateStatus(db, null).lastError).toContain("timed out");
  });

  test("dismiss takes a version, not anything", () => {
    expect(() => dismiss(db, "bob", "latest")).toThrow(UpdateError);
  });
});

// ---- over HTTP ----

type FakeReleases = { url: string; seen: Headers[]; answer: { status: number; body: unknown }; stop: () => void };

function fakeReleaseServer(): FakeReleases {
  const fake: FakeReleases = { url: "", seen: [], answer: { status: 200, body: release(`v${NEXT}`) }, stop: () => {} };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      fake.seen.push(req.headers);
      return Response.json(fake.answer.body, { status: fake.answer.status });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}/releases/latest`;
  fake.stop = () => void server.stop(true);
  return fake;
}

const PASSWORD = "correct horse battery";

async function signedIn(r: Running, name: string): Promise<Record<string, string>> {
  const res = await fetch(`${r.app}/api/signin`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, password: PASSWORD }),
  });
  expect(res.status).toBe(204);
  return { Cookie: (res.headers.get("set-cookie") ?? "").split(";")[0]! };
}

function call(r: Running, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
  return fetch(`${r.app}${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function errorCode(res: Response, status: number): Promise<string> {
  expect(res.status).toBe(status);
  return ((await res.json()) as { error: { code: string } }).error.code;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

describe("the update routes behind a gateway", () => {
  let fake: FakeReleases;
  let r: Running;
  const as = (name: string) => ({ ...GATEWAY, "Remote-User": name });
  beforeAll(async () => {
    fake = fakeReleaseServer();
    r = await start({ FOLIO_ADMINS: "bob,alice", FOLIO_UPDATE_URL: fake.url });
    await until(() => fake.seen.length >= 1); // the check at start
  });
  afterAll(async () => {
    await stop(r);
    fake.stop();
  });

  test("the server checks once at start, sending only the two headers", async () => {
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]!.get("user-agent")).toBe("TraceFolio");
    expect(fake.seen[0]!.get("accept")).toBe("application/vnd.github+json");
    expect(fake.seen[0]!.get("authorization")).toBeNull();
  });

  test("an admin named in FOLIO_ADMINS gets the status; anyone else gets 403 not_admin; an agent 403 needs_person", async () => {
    const res = await call(r, "GET", "/api/updates", as("bob"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ current: currentVersion(), available: true, latest: { version: NEXT }, checksEnabled: true });
    expect(await errorCode(await call(r, "GET", "/api/updates", as("carol")), 403)).toBe("not_admin");
    const agent = { Authorization: `Bearer ${createAgentToken(r.srv.db, "bobs-bot", "bob")}` };
    expect(await errorCode(await call(r, "GET", "/api/updates", agent), 403)).toBe("needs_person");
    expect(await errorCode(await call(r, "POST", "/api/updates/check", agent), 403)).toBe("needs_person");
    expect(await errorCode(await call(r, "POST", "/api/updates/check", as("carol")), 403)).toBe("not_admin");
  });

  test("check, dismiss and the weekly switch", async () => {
    fake.answer = { status: 200, body: release(`v${AFTER_NEXT}`) };
    const checked = await call(r, "POST", "/api/updates/check", as("alice"));
    expect(await checked.json()).toMatchObject({ latest: { version: AFTER_NEXT }, available: true, dismissed: false });

    const dismissed = await call(r, "POST", "/api/updates/dismiss", as("alice"), { version: AFTER_NEXT });
    expect(await dismissed.json()).toMatchObject({ dismissed: true });
    expect(await (await call(r, "GET", "/api/updates", as("bob"))).json()).toMatchObject({ dismissed: false });
    expect(await errorCode(await call(r, "POST", "/api/updates/dismiss", as("alice"), { version: "latest" }), 400)).toBe("bad_release_tag");
    expect(await errorCode(await call(r, "POST", "/api/updates/dismiss", as("alice"), {}), 400)).toBe("bad_request");

    const off = await call(r, "PUT", "/api/updates/settings", as("alice"), { checksEnabled: false });
    expect(await off.json()).toMatchObject({ checksEnabled: false });
    for (const body of [{ checksEnabled: "no" }, { checksEnabled: 0 }, {}, { checksEnabled: true, other: 1 }]) {
      expect(await errorCode(await call(r, "PUT", "/api/updates/settings", as("alice"), body), 400)).toBe("bad_request");
    }
    expect(await (await call(r, "PUT", "/api/updates/settings", as("alice"), { checksEnabled: true })).json()).toMatchObject({ checksEnabled: true });
    expect((await call(r, "GET", "/api/updates/nope", as("alice"))).status).toBe(404);
    expect((await call(r, "DELETE", "/api/updates", as("alice"))).status).toBe(405);
  });

  test("the account view says who is an admin, and gives an admin the notice", async () => {
    fake.answer = { status: 200, body: release(`v${NEXT}`) };
    await call(r, "POST", "/api/updates/check", as("bob"));
    expect(await (await call(r, "GET", "/api/account", as("bob"))).json()).toMatchObject({
      role: null, isAdmin: true, updateNotice: { version: NEXT, current: currentVersion(), url: `https://example.com/releases/v${NEXT}` },
    });
    expect(await (await call(r, "GET", "/api/account", as("carol"))).json()).toMatchObject({ isAdmin: false, updateNotice: null });
  });
});

describe("the update routes with built-in accounts", () => {
  let fake: FakeReleases;
  let r: Running;
  beforeAll(async () => {
    fake = fakeReleaseServer();
    // bob is named in FOLIO_ADMINS, but with built-in accounts only the admin role counts.
    r = await start({ FOLIO_AUTH: "builtin", FOLIO_ADMINS: "bob", FOLIO_UPDATE_URL: fake.url });
    for (const [name, role] of [["alice", "admin"], ["bob", "member"]] as const) {
      createAccount(r.srv.db, { name, role });
      await setPassword(r.srv.db, name, PASSWORD);
    }
    await until(() => fake.seen.length >= 1);
  });
  afterAll(async () => {
    await stop(r);
    fake.stop();
  });

  test("an admin account sees the status and the notice; a member, even one in FOLIO_ADMINS, does not", async () => {
    const alice = await signedIn(r, "alice");
    const bob = await signedIn(r, "bob");
    await call(r, "POST", "/api/updates/check", alice);
    expect((await call(r, "GET", "/api/updates", alice)).status).toBe(200);
    expect(await errorCode(await call(r, "GET", "/api/updates", bob), 403)).toBe("not_admin");
    expect(await (await call(r, "GET", "/api/account", alice)).json()).toMatchObject({
      role: "admin", isAdmin: true, updateNotice: { version: NEXT },
    });
    expect(await (await call(r, "GET", "/api/account", bob)).json()).toMatchObject({ role: "member", isAdmin: false, updateNotice: null });
  });
});

describe("the server's check", () => {
  test("stop does not wait out a check that hangs, and the cut-short check is not recorded", async () => {
    let asked = 0;
    const hanging = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (asked++, new Promise<Response>(() => {})) });
    const r = await start({ FOLIO_UPDATE_URL: `http://127.0.0.1:${hanging.port}/releases/latest` });
    try {
      await until(() => asked === 1);
      const began = Date.now();
      await r.srv.stop();
      expect(Date.now() - began).toBeLessThan(2000);
      // The check was cut short by the stop, so it left no attempt and no error behind.
      const db = openDb(r.dir);
      try {
        expect(updateStatus(db, null)).toMatchObject({ lastAttemptAt: null, lastError: null, lastCheckedAt: null });
      } finally {
        db.close();
      }
    } finally {
      await stop(r);
      void hanging.stop(true);
    }
  });
});

// ---- folio-admin ----

describe("folio-admin update", () => {
  let dir: string;
  let fake: FakeReleases;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-admin-update-"));
    fake = fakeReleaseServer();
  });
  afterEach(async () => {
    fake.stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function admin(...argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const env = {
      FOLIO_DATA: dir, FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_UPDATE_URL: fake.url,
      FOLIO_PUBLIC_APP_ORIGIN: "https://folio.example.org", FOLIO_PUBLIC_CONTENT_ORIGIN: "https://content.example.org", FOLIO_TRUST_PROXY: "1",
    };
    const code = await run(argv, env, { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { code, out, err };
  }

  test("status before any check, then check, then checks off and on", async () => {
    const before = await admin("update", "status");
    expect(before.code).toBe(0);
    expect(before.out).toEqual([
      `current: ${currentVersion()}`, "state: not_checked (not checked yet)", "latest: none", "last check: never", "checks: on", "last update: none",
    ]);
    expect(fake.seen).toHaveLength(0); // status never asks

    const checked = await admin("update", "check");
    expect(checked.code).toBe(0);
    expect(fake.seen).toHaveLength(1);
    expect(checked.out[1]).toBe(`state: available (${NEXT} is available)`);
    expect(checked.out[2]).toBe(`latest: ${NEXT} (offered: https://example.com/releases/v${NEXT})`);
    expect(checked.out[3]).toMatch(/^last check: \d{4}-\d\d-\d\dT/);

    expect(await admin("update", "checks", "off")).toMatchObject({ code: 0, out: ["Weekly update checks are off."] });
    expect((await admin("update", "status")).out[4]).toBe("checks: off");
    expect(await admin("update", "checks", "on")).toMatchObject({ code: 0, out: ["Weekly update checks are on."] });
  });

  test("status shows an install waiting for a restart, and the last update with its error", async () => {
    await admin("update", "check");
    const db = openDb(dir);
    try {
      recordUpdate(db, { from: currentVersion(), to: NEXT, at: NOW, error: null });
      recordUpdate(db, { from: NEXT, to: AFTER_NEXT, at: NOW, error: "bun install failed" });
    } finally {
      db.close();
    }
    const status = await admin("update", "status");
    expect(status.out[1]).toBe(`state: restart_needed (${NEXT} is installed; restart TraceFolio to finish)`);
    expect(status.out[5]).toBe(`last update: ${NEXT} to ${AFTER_NEXT} at ${NOW.toISOString()}, failed: bun install failed`);
  });

  test("a failed check prints the error and exits 1; no releases is said plainly", async () => {
    fake.answer = { status: 500, body: {} };
    const failed = await admin("update", "check");
    expect(failed.code).toBe(1);
    expect(failed.out.at(-1)).toMatch(/^last error: .*500/);

    fake.answer = { status: 404, body: { message: "Not Found" } };
    const none = await admin("update", "check");
    expect(none.code).toBe(0);
    expect(none.out[1]).toBe("state: no_releases (no releases yet)");
  });

  test("usage errors exit 2 and touch nothing", async () => {
    for (const argv of [["update"], ["update", "nope"], ["update", "status", "x"], ["update", "check", "x"], ["update", "checks"], ["update", "checks", "maybe"]]) {
      expect((await admin(...argv)).code).toBe(2);
    }
    expect(fake.seen).toHaveLength(0);
  });
});
