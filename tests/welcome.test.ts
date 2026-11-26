// The first-admin setup link, invites and resets: POST /api/welcome (and /api/welcome/check, which looks
// without using the link up), the welcome page, and the setup link a starting server issues. Each test
// has a server of its own where it needs "no admin yet", since that is the state a setup link exists for.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anyAdmin, checkPassword, createAccount, getAccount, issueLink, listAccounts, setPassword, updateAccount } from "../src/domain/accounts";
import { sessionUser } from "../src/domain/signins";
import { createAgentToken } from "../src/domain/tokens";
import { loadConfig } from "../src/config";
import { startServer } from "../src/server";
import { openDb } from "../src/store/db";
import { withoutFolioNames } from "./support/cli-env";
import { GATEWAY, freePort, start, startupOutput, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

const PASSWORD = "correct horse battery";
const LINK_INVALID = { code: "link_invalid", message: "this link is not valid any more; ask for a new one" };
const DAY = 24 * 60 * 60 * 1000;

const running: Running[] = [];
afterEach(async () => {
  while (running.length > 0) await stop(running.pop());
});

type Server = Running & { base: string };

async function fresh(env: Record<string, string> = {}): Promise<Server> {
  const r = await start({ FOLIO_AUTH: "builtin", ...env });
  running.push(r);
  return { ...r, base: `http://127.0.0.1:${r.srv.app.port}` };
}

const tokenOf = (link: string): string => link.slice(link.indexOf("#") + 1);

function post(r: Server, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${r.base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}
const welcome = (r: Server, body: unknown, headers?: Record<string, string>) => post(r, "/api/welcome", body, headers);
const check = (r: Server, token: string, headers?: Record<string, string>) => post(r, "/api/welcome/check", { token }, headers);

async function errorOf(res: Response, status: number): Promise<{ code: string; message: string }> {
  expect(res.status).toBe(status);
  return ((await res.json()) as { error: { code: string; message: string } }).error;
}

const cookiePair = (res: Response): string => (res.headers.get("set-cookie") ?? "").split(";")[0]!;
const asCookie = (r: Server, pair: string) => fetch(`${r.base}/api/artifacts`, { headers: { Cookie: pair } });

// The setup link the starting server printed (here: returned).
function setupToken(r: Server): string {
  expect(r.srv.setupLink).not.toBeNull();
  return tokenOf(r.srv.setupLink!);
}

describe("the setup link", () => {
  test("makes the first admin, with a display name, and signs them in", async () => {
    const r = await fresh();
    const res = await welcome(r, { token: setupToken(r), name: "Alice", displayName: "Alice A.", password: PASSWORD });
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const pair = cookiePair(res);
    expect(pair).toMatch(/^folio_session=[A-Za-z0-9_-]{43}$/);
    expect((res.headers.get("set-cookie") ?? "").toLowerCase()).toContain("httponly");
    expect(getAccount(r.srv.db, "alice")).toMatchObject({ name: "alice", displayName: "Alice A.", role: "admin", disabled: false, hasPassword: true });
    expect((await asCookie(r, pair)).status).toBe(200);
    expect(await checkPassword(r.srv.db, "alice", PASSWORD)).not.toBeNull();
  });

  test("a second use is link_invalid, and so is one made after an admin exists some other way", async () => {
    const r = await fresh();
    const token = setupToken(r);
    expect((await welcome(r, { token, name: "alice", password: PASSWORD })).status).toBe(204);
    expect(await errorOf(await welcome(r, { token, name: "bob", password: PASSWORD }), 400)).toEqual(LINK_INVALID);
    expect(getAccount(r.srv.db, "bob")).toBeNull();

    const other = await fresh();
    const unused = setupToken(other);
    createAccount(other.srv.db, { name: "carol", role: "admin" }); // as `folio-admin user add carol --admin`
    expect(await errorOf(await welcome(other, { token: unused, name: "bob", password: PASSWORD }), 400)).toEqual(LINK_INVALID);
    expect(await errorOf(await check(other, unused), 400)).toEqual(LINK_INVALID);
    expect(getAccount(other.srv.db, "bob")).toBeNull();
  });

  test("two concurrent setups with one token: one 204, one 400, exactly one admin", async () => {
    for (let round = 0; round < 3; round++) {
      const r = await fresh();
      const token = setupToken(r);
      const [a, b] = await Promise.all([
        welcome(r, { token, name: "alice", password: PASSWORD }),
        welcome(r, { token, name: "bob", password: PASSWORD }),
      ]);
      expect([a.status, b.status].sort()).toEqual([204, 400]);
      const loser = a.status === 400 ? a : b;
      expect((await errorOf(loser, 400)).code).toBe("link_invalid");
      expect(listAccounts(r.srv.db).filter((x) => x.role === "admin").length).toBe(1);
      expect(listAccounts(r.srv.db).length).toBe(1);
    }
  });

  test("a name that is invalid, taken or already owns data answers its code and uses nothing up", async () => {
    const r = await fresh();
    const token = setupToken(r);
    createAccount(r.srv.db, { name: "bob", role: "member" });
    createAgentToken(r.srv.db, "carols-bot", "carol"); // carol owns an agent token, so the name is not free

    const refusals = [["Not A Name!", "invalid_name", 400], ["bob", "taken", 409], ["carol", "owns_data", 409], [undefined, "invalid_name", 400]] as const;
    for (const [name, code, status] of refusals) {
      const res = await welcome(r, { token, name, password: PASSWORD });
      expect((await errorOf(res, status)).code).toBe(code);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect(anyAdmin(r.srv.db)).toBe(false);
    expect(await check(r, token).then((c) => c.status)).toBe(200); // still there
    expect((await welcome(r, { token, name: "dana", password: PASSWORD })).status).toBe(204);
  });

  test("a weak password is refused first and the link stays usable", async () => {
    const r = await fresh();
    const token = setupToken(r);
    for (const password of ["short", "x".repeat(1025), ""]) {
      const res = await welcome(r, { token, name: "alice", password });
      expect((await errorOf(res, 400)).code).toBe("weak_password");
    }
    expect(getAccount(r.srv.db, "alice")).toBeNull();
    expect((await welcome(r, { token, name: "alice", password: PASSWORD })).status).toBe(204);
  });

  test("a new setup link voids the older one", async () => {
    const r = await fresh();
    const older = setupToken(r);
    const newer = issueLink(r.srv.db, "setup", null, new Date());
    expect(await errorOf(await welcome(r, { token: older, name: "alice", password: PASSWORD }), 400)).toEqual(LINK_INVALID);
    expect((await welcome(r, { token: newer, name: "alice", password: PASSWORD })).status).toBe(204);
  });
});

describe("invite and reset links", () => {
  test("an invite sets the password, signs the person in, and is used up", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "alice", role: "admin" });
    createAccount(r.srv.db, { name: "bob", role: "member" });
    const token = issueLink(r.srv.db, "invite", "bob", new Date());
    const res = await welcome(r, { token, password: PASSWORD });
    expect(res.status).toBe(204);
    const pair = cookiePair(res);
    expect(sessionUser(r.srv.db, pair.split("=")[1]!, new Date())).toBe("bob");
    expect((await asCookie(r, pair)).status).toBe(200);
    expect(await checkPassword(r.srv.db, "bob", PASSWORD)).not.toBeNull();
    expect(await errorOf(await welcome(r, { token, password: PASSWORD }), 400)).toEqual(LINK_INVALID);
    expect(getAccount(r.srv.db, "bob")!.role).toBe("member"); // an invite never changes the role
  });

  test("a reset ends the person's other sessions but not the new one", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "alice", role: "admin" });
    createAccount(r.srv.db, { name: "bob", role: "member" });
    await setPassword(r.srv.db, "bob", "an old password!");
    const old = await post(r, "/api/signin", { name: "bob", password: "an old password!" });
    expect(old.status).toBe(204);
    const oldPair = cookiePair(old);
    expect((await asCookie(r, oldPair)).status).toBe(200);

    const reset = await welcome(r, { token: issueLink(r.srv.db, "reset", "bob", new Date()), password: PASSWORD });
    expect(reset.status).toBe(204);
    expect((await asCookie(r, oldPair)).status).toBe(401);
    expect((await asCookie(r, cookiePair(reset))).status).toBe(200);
    expect(await checkPassword(r.srv.db, "bob", "an old password!")).toBeNull();
    expect(await checkPassword(r.srv.db, "bob", PASSWORD)).not.toBeNull();
  });

  test("the browser's own earlier session ends when it comes in through a link", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "alice", role: "admin" });
    await setPassword(r.srv.db, "alice", PASSWORD);
    createAccount(r.srv.db, { name: "bob", role: "member" });
    const alices = cookiePair(await post(r, "/api/signin", { name: "alice", password: PASSWORD }));
    const res = await welcome(r, { token: issueLink(r.srv.db, "invite", "bob", new Date()), password: PASSWORD }, { Cookie: alices });
    expect(res.status).toBe(204);
    expect((await asCookie(r, alices)).status).toBe(401);
  });

  test("a weak password is refused first and the link stays usable", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "bob", role: "member" });
    const token = issueLink(r.srv.db, "invite", "bob", new Date());
    expect((await errorOf(await welcome(r, { token, password: "short" }), 400)).code).toBe("weak_password");
    expect((await check(r, token)).status).toBe(200);
    expect((await welcome(r, { token, password: PASSWORD })).status).toBe(204);
  });

  test("a link for a disabled account is link_invalid and is not used up", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "alice", role: "admin" });
    for (const [kind, name] of [["invite", "bob"], ["reset", "carol"]] as const) {
      createAccount(r.srv.db, { name, role: "member" });
      const token = issueLink(r.srv.db, kind, name, new Date());
      updateAccount(r.srv.db, name, { disabled: true });
      expect(await errorOf(await welcome(r, { token, password: PASSWORD }), 400)).toEqual(LINK_INVALID);
      expect(await errorOf(await check(r, token), 400)).toEqual(LINK_INVALID);
      expect(getAccount(r.srv.db, name)!.hasPassword).toBe(false);
      updateAccount(r.srv.db, name, { disabled: false });
      expect(await check(r, token).then((c) => c.json())).toEqual({ kind, name }); // still there
      expect((await welcome(r, { token, password: PASSWORD })).status).toBe(204);
    }
  });

  test("an expired link is link_invalid", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "bob", role: "member" });
    const token = issueLink(r.srv.db, "invite", "bob", new Date(Date.now() - 8 * DAY));
    expect(await errorOf(await welcome(r, { token, password: PASSWORD }), 400)).toEqual(LINK_INVALID);
    expect(await errorOf(await check(r, token), 400)).toEqual(LINK_INVALID);
  });

  test("an invite or reset takes no name: it is for the account it was made for", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "bob", role: "member" });
    const token = issueLink(r.srv.db, "invite", "bob", new Date());
    expect((await errorOf(await welcome(r, { token, name: "carol", password: PASSWORD }), 400)).code).toBe("invalid_name");
    expect((await check(r, token)).status).toBe(200);
  });
});

describe("what a bad token reveals", () => {
  test("check answers what a good token is for, without using it, and link_invalid with one body for every bad one", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "bob", role: "member" });
    createAccount(r.srv.db, { name: "carol", role: "member" });
    const setup = setupToken(r);
    const invite = issueLink(r.srv.db, "invite", "bob", new Date());
    const reset = issueLink(r.srv.db, "reset", "carol", new Date());
    expect(await check(r, setup).then((c) => c.json())).toEqual({ kind: "setup" });
    expect(await check(r, setup).then((c) => c.json())).toEqual({ kind: "setup" }); // looking uses nothing up
    expect(await check(r, invite).then((c) => c.json())).toEqual({ kind: "invite", name: "bob" });
    expect(await check(r, reset).then((c) => c.json())).toEqual({ kind: "reset", name: "carol" });
  });

  test("an unknown, used, expired, or wrong-shaped token all answer the same link_invalid", async () => {
    const r = await fresh();
    createAccount(r.srv.db, { name: "bob", role: "member" });
    const used = issueLink(r.srv.db, "invite", "bob", new Date());
    expect((await welcome(r, { token: used, password: PASSWORD })).status).toBe(204);
    const expired = issueLink(r.srv.db, "reset", "bob", new Date(Date.now() - 8 * DAY));
    const bodies = new Set<string>();
    for (const token of [used, expired, "nope", "", "x".repeat(10_000)]) {
      for (const res of [await welcome(r, { token, password: PASSWORD }), await check(r, token)]) {
        expect(res.status).toBe(400);
        bodies.add(await res.text());
      }
    }
    expect([...bodies]).toEqual([JSON.stringify({ error: LINK_INVALID })]);
  });

  test("a body that is not the shape is a plain 400 bad_request", async () => {
    const r = await fresh();
    const token = setupToken(r);
    for (const body of [{}, { token }, { token, password: 7 }, { token: 7, password: PASSWORD }, { token, password: PASSWORD, name: 7 }, { token, password: PASSWORD, displayName: 7 }, []]) {
      expect((await errorOf(await welcome(r, body), 400)).code).toBe("bad_request");
    }
    expect((await errorOf(await check(r, 7 as unknown as string), 400)).code).toBe("bad_request");
    const notJson = await fetch(`${r.base}/api/welcome`, { method: "POST", body: "nope" });
    expect((await errorOf(notJson, 400)).code).toBe("bad_request");
    const big = await post(r, "/api/welcome", { token, password: "x".repeat(70_000) });
    expect((await errorOf(big, 413)).code).toBe("too_large");
    expect((await fetch(`${r.base}/api/welcome`)).status).toBe(405);
    expect((await fetch(`${r.base}/api/welcome/check`)).status).toBe(405);
  });
});

describe("the cross-site check covers the welcome routes", () => {
  test("a cross-site welcome or check is refused and uses nothing up", async () => {
    const r = await fresh();
    const token = setupToken(r);
    for (const headers of [{ Origin: "https://evil.example" }, { "Sec-Fetch-Site": "cross-site" }] as Record<string, string>[]) {
      const res = await welcome(r, { token, name: "alice", password: PASSWORD }, headers);
      expect((await errorOf(res, 403)).code).toBe("cross_site");
      expect(res.headers.get("set-cookie")).toBeNull();
      expect((await errorOf(await check(r, token, headers), 403)).code).toBe("cross_site");
    }
    expect(anyAdmin(r.srv.db)).toBe(false);
    expect((await welcome(r, { token, name: "alice", password: PASSWORD }, { Origin: r.app, "Sec-Fetch-Site": "same-origin" })).status).toBe(204);
  });
});

describe("the welcome page", () => {
  test("is served to anyone, with no inline code, and its script too", async () => {
    const r = await fresh();
    const res = await fetch(`${r.base}/welcome`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await res.text();
    expect(html).toContain("<title>Welcome · TraceFolio</title>");
    expect(html).toContain('src="/ui/welcome.js"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/); // no inline script
    expect(html).not.toMatch(/\son[a-z]+=/); // no inline handler
    expect((await fetch(`${r.base}/ui/welcome.js`)).status).toBe(200);
    expect((await fetch(`${r.base}/welcome`, { method: "POST" })).status).toBe(405);
  });
});

describe("gateway mode", () => {
  test("the welcome page and API answer 404", async () => {
    const r = await start();
    running.push(r);
    const base = `http://127.0.0.1:${r.srv.app.port}`;
    expect(r.srv.setupLink).toBeNull();
    for (const headers of [{}, GATEWAY]) {
      expect((await fetch(`${base}/welcome`, { headers })).status).toBe(404);
      for (const path of ["/api/welcome", "/api/welcome/check"]) {
        const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ token: "x", password: PASSWORD }) });
        expect(res.status).toBe(404);
      }
    }
  });
});

describe("the setup link a starting server issues", () => {
  test("is returned when no admin exists, naming the app origin, and works", async () => {
    const r = await fresh();
    expect(r.srv.setupLink).toMatch(new RegExp(`^${r.app.replaceAll(".", "\\.")}/welcome#[A-Za-z0-9_-]{43}$`));
    expect(await check(r, setupToken(r)).then((c) => c.json())).toEqual({ kind: "setup" });
  });

  test("is null once an admin exists, and a new one is made on every start while none does", async () => {
    const r = await fresh();
    const first = setupToken(r);
    await r.srv.stop();
    const again = startServer(r.cfg); // same data, still no admin
    try {
      expect(again.setupLink).not.toBeNull();
      expect(tokenOf(again.setupLink!)).not.toBe(first);
      expect(await fetch(`http://127.0.0.1:${again.app.port}/api/welcome/check`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: first }) }).then((c) => c.status)).toBe(400);
      createAccount(again.db, { name: "alice", role: "admin" });
    } finally {
      await again.stop();
    }
    const last = startServer(r.cfg);
    try {
      expect(last.setupLink).toBeNull();
    } finally {
      await last.stop();
    }
    r.srv = last; // already stopped; stop() is safe twice
  });

  test("the process prints it as 'Set up TraceFolio: <link>' only when no admin exists, and no test output carries it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "folio-welcome-main-"));
    try {
      const run = async (): Promise<string> => {
        const [appPort, contentPort] = [await freePort(), await freePort()];
        return startupOutput({
          ...withoutFolioNames(), FOLIO_AUTH: "builtin", FOLIO_DATA: dir, FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_APP_PORT: String(appPort),
          FOLIO_CONTENT_PORT: String(contentPort), FOLIO_PUBLIC_APP_ORIGIN: `http://127.0.0.1:${appPort}`,
        }, "folio chrome:"); // the setup line comes after it
      };
      const first = await run();
      expect(first).toMatch(/^Set up TraceFolio: http:\/\/127\.0\.0\.1:\d+\/welcome#[A-Za-z0-9_-]{43}$/m);
      const db = openDb(dir);
      createAccount(db, { name: "alice", role: "admin" });
      db.close();
      expect(await run()).not.toContain("Set up TraceFolio");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a server in gateway mode makes none", async () => {
    const dir = await mkdtemp(join(tmpdir(), "folio-welcome-gw-"));
    try {
      const cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir, FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0" });
      const srv = startServer(cfg);
      try {
        expect(srv.setupLink).toBeNull();
        expect(srv.db.query("SELECT count(*) AS n FROM account_links").get()).toEqual({ n: 0 });
      } finally {
        await srv.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
