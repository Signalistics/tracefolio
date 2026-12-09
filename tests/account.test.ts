// The account page's API (/api/account: who I am, my password, my sessions, my agent tokens) and the
// people page's (/api/people: admins add, change and reset people), in builtin and gateway mode; with
// the audit's rules beside them: an agent token's name is never reused, a view link names the user it
// was made for (never a token), and a builtin share names only someone with an account.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountError, changePassword, checkPassword, createAccount, getAccount, setPassword, updateAccount } from "../src/domain/accounts";
import { createThrottle } from "../src/domain/throttle";
import { openDb } from "../src/store/db";
import { applyStorageOps } from "../src/domain/storage";
import { createAgentToken } from "../src/domain/tokens";
import { GATEWAY, start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "a different long one";

type Server = Running & { base: string; contentBase: string };

async function server(env: Record<string, string> = {}): Promise<Server> {
  const r = await start({ FOLIO_AUTH: "builtin", ...env });
  return { ...r, base: `http://127.0.0.1:${r.srv.app.port}`, contentBase: `http://127.0.0.1:${r.srv.content.port}` };
}

async function addUser(r: Running, name: string, role: "admin" | "member" = "member"): Promise<void> {
  createAccount(r.srv.db, { name, role });
  await setPassword(r.srv.db, name, PASSWORD);
}

const cookiePair = (res: Response): string => (res.headers.get("set-cookie") ?? "").split(";")[0]!;

async function signedIn(r: Server, name: string, password = PASSWORD): Promise<Record<string, string>> {
  const res = await fetch(`${r.base}/api/signin`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, password }),
  });
  expect(res.status).toBe(204);
  return { Cookie: cookiePair(res) };
}

function call(r: Server, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
  return fetch(`${r.base}${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function errorOf(res: Response, status: number): Promise<{ code: string; message: string }> {
  expect(res.status).toBe(status);
  return ((await res.json()) as { error: { code: string; message: string } }).error;
}

async function ok<T>(res: Response, status = 200): Promise<T> {
  expect(res.status).toBe(status);
  return (await res.json()) as T;
}

// A gateway request for alice: the shared helper's key, with a name of this file's own.
const ALICE_GW = { ...GATEWAY, "Remote-User": "alice" };
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const tokenOf = (link: string): string => link.slice(link.indexOf("#") + 1);

describe("the account API (builtin)", () => {
  let r: Server;
  beforeAll(async () => {
    r = await server();
    await addUser(r, "alice", "admin");
    await addUser(r, "bob");
    await addUser(r, "carol");
  });
  afterAll(async () => {
    await stop(r);
  });

  test("GET /api/account says who I am, my role, the mode, and whether I may manage people", async () => {
    const asAlice = await signedIn(r, "alice");
    expect(await ok(await call(r, "GET", "/api/account", asAlice))).toEqual({
      name: "alice", displayName: "alice", email: null, role: "admin", mode: "builtin", canManagePeople: true, isAdmin: true, updateNotice: null,
    });
    const asBob = await signedIn(r, "bob");
    expect(await ok(await call(r, "GET", "/api/account", asBob))).toMatchObject({ name: "bob", role: "member", canManagePeople: false });
    // An admin's agent is shown as the admin, but the people routes need the person: it may not manage people.
    const agent = bearer(createAgentToken(r.srv.db, "alices-reader", "alice"));
    expect(await ok(await call(r, "GET", "/api/account", agent))).toMatchObject({ name: "alice", role: "admin", canManagePeople: false });
    expect((await call(r, "GET", "/api/people", agent)).status).toBe(403);
    expect((await call(r, "GET", "/api/account", {})).status).toBe(401);
  });

  test("a password change needs the current password; it ends my other sessions and keeps this one", async () => {
    const t = await server();
    try {
      await addUser(t, "alice", "admin");
      const here = await signedIn(t, "alice");
      const elsewhere = await signedIn(t, "alice");
      const wrong = await call(t, "POST", "/api/account/password", here, { current: "not my password", password: NEW_PASSWORD });
      expect((await errorOf(wrong, 400)).code).toBe("wrong_password");
      const weak = await call(t, "POST", "/api/account/password", here, { current: PASSWORD, password: "short" });
      expect((await errorOf(weak, 400)).code).toBe("weak_password");
      expect((await call(t, "POST", "/api/account/password", here, { current: PASSWORD })).status).toBe(400);

      expect((await call(t, "POST", "/api/account/password", here, { current: PASSWORD, password: NEW_PASSWORD })).status).toBe(204);
      expect((await call(t, "GET", "/api/account", here)).status).toBe(200);
      expect((await call(t, "GET", "/api/account", elsewhere)).status).toBe(401);
      await signedIn(t, "alice", NEW_PASSWORD);
    } finally {
      await stop(t);
    }
  });

  test("sessions: I see mine, which one is this, and can end another; someone else's is not found", async () => {
    const first = await signedIn(r, "carol");
    const second = await signedIn(r, "carol");
    type Session = { id: string; current: boolean; createdAt: string; lastUsedAt: string; agent: string; address: string };
    const { sessions } = await ok<{ sessions: Session[] }>(await call(r, "GET", "/api/account/sessions", second));
    expect(sessions.length).toBe(2);
    expect(sessions.filter((s) => s.current).length).toBe(1);
    const other = sessions.find((s) => !s.current)!;

    const asBob = await signedIn(r, "bob");
    expect((await errorOf(await call(r, "DELETE", `/api/account/sessions/${other.id}`, asBob), 404)).code).toBe("not_found");
    expect((await call(r, "GET", "/api/account", first)).status).toBe(200);

    expect((await call(r, "DELETE", `/api/account/sessions/${other.id}`, second)).status).toBe(204);
    expect((await call(r, "GET", "/api/account", first)).status).toBe(401);
    const after = await ok<{ sessions: Session[] }>(await call(r, "GET", "/api/account/sessions", second));
    expect(after.sessions.map((s) => s.current)).toEqual([true]);
    expect((await call(r, "DELETE", `/api/account/sessions/${other.id}`, second)).status).toBe(404);
  });

  test("tokens made on the account page act for me, and another person cannot revoke them", async () => {
    const asBob = await signedIn(r, "bob");
    const made = await ok<{ token: string }>(await call(r, "POST", "/api/account/tokens", asBob, { name: "bobs-laptop" }), 201);
    expect(made.token).toMatch(/^folio_/);
    expect(await ok(await call(r, "GET", "/api/account", bearer(made.token)))).toMatchObject({ name: "bob", role: "member" });

    const listed = await ok<{ tokens: { name: string; createdAt: string; lastUsedAt: string | null }[] }>(
      await call(r, "GET", "/api/account/tokens", asBob),
    );
    expect(listed.tokens.map((t) => t.name)).toEqual(["bobs-laptop"]);
    expect(JSON.stringify(listed)).not.toContain(made.token);

    const asCarol = await signedIn(r, "carol");
    expect((await ok<{ tokens: unknown[] }>(await call(r, "GET", "/api/account/tokens", asCarol))).tokens).toEqual([]);
    expect((await errorOf(await call(r, "DELETE", "/api/account/tokens/bobs-laptop", asCarol), 404)).code).toBe("not_found");
    expect((await call(r, "DELETE", "/api/account/tokens/no-such-token", asBob)).status).toBe(404);
    expect((await call(r, "GET", "/api/account", bearer(made.token))).status).toBe(200);

    expect((await call(r, "DELETE", "/api/account/tokens/bobs-laptop", asBob)).status).toBe(204);
    expect((await call(r, "GET", "/api/account", bearer(made.token))).status).toBe(401);
    // The name stays taken, for everyone.
    const again = await call(r, "POST", "/api/account/tokens", asCarol, { name: "bobs-laptop" });
    expect((await errorOf(again, 409)).code).toBe("duplicate_token");
    expect((await errorOf(await call(r, "POST", "/api/account/tokens", asBob, { name: "Bad Name" }), 400)).code).toBe("invalid_name");
  });

  test("a revoked token's view link still serves its user's storage, until that user is disabled", async () => {
    const t = await server();
    try {
      await addUser(t, "alice", "admin");
      await addUser(t, "bob");
      await addUser(t, "carol");
      const asBob = await signedIn(t, "bob");
      const { token } = await ok<{ token: string }>(await call(t, "POST", "/api/account/tokens", asBob, { name: "cli" }), 201);
      const form = new FormData();
      form.set("page", "<title>Bob's</title><p>hello</p>");
      const made = await fetch(`${t.base}/api/artifacts`, { method: "POST", headers: bearer(token), body: form });
      const { id } = await ok<{ id: string }>(made, 201);
      applyStorageOps(t.srv.db, "bob", id, "local", null, [["set", "theme", "bob's own"]]);
      const { src } = await ok<{ src: string }>(await call(t, "POST", `/api/artifacts/${id}/view-token`, bearer(token)));
      const page = src.replace(t.content, t.contentBase);

      expect((await call(t, "DELETE", "/api/account/tokens/cli", asBob)).status).toBe(204);
      const asCarol = await signedIn(t, "carol");
      expect((await errorOf(await call(t, "POST", "/api/account/tokens", asCarol, { name: "cli" }), 409)).code).toBe("duplicate_token");

      const html = await (await fetch(page)).text();
      expect(html).toContain("bob's own");
      updateAccount(t.srv.db, "bob", { disabled: true });
      expect((await errorOf(await fetch(page), 401)).code).toBe("token_expired");
    } finally {
      await stop(t);
    }
  });

  test("an agent token may read who it acts for, but not touch the account: tokens, password, sessions", async () => {
    const asCarol = await signedIn(r, "carol");
    const { token } = await ok<{ token: string }>(await call(r, "POST", "/api/account/tokens", asCarol, { name: "carols-agent" }), 201);
    const agent = bearer(token);
    expect(await ok(await call(r, "GET", "/api/account", agent))).toMatchObject({ name: "carol" });
    const { sessions } = await ok<{ sessions: { id: string }[] }>(await call(r, "GET", "/api/account/sessions", asCarol));
    for (const [method, path, body] of [
      ["POST", "/api/account/tokens", { name: "carols-second" }], ["GET", "/api/account/tokens", undefined],
      ["DELETE", "/api/account/tokens/carols-agent", undefined],
      ["POST", "/api/account/password", { current: PASSWORD, password: NEW_PASSWORD }],
      ["GET", "/api/account/sessions", undefined], ["DELETE", `/api/account/sessions/${sessions[0]!.id}`, undefined],
    ] as const) {
      expect((await errorOf(await call(r, method, path, agent, body), 403)).code).toBe("needs_person");
    }
    expect((await call(r, "GET", "/api/account", asCarol)).status).toBe(200); // the session was not ended
    expect(await checkPassword(r.srv.db, "carol", PASSWORD)).not.toBeNull();
    expect((await ok<{ tokens: { name: string }[] }>(await call(r, "GET", "/api/account/tokens", asCarol))).tokens.map((t) => t.name)).toEqual(["carols-agent"]);
  });

  test("a password change goes through the sign-in throttle: the sixth wrong current password is 429, then even the right one", async () => {
    const t = await server({ FOLIO_TRUST_PROXY: "1" });
    try {
      await addUser(t, "alice", "admin");
      const from = { ...(await signedIn(t, "alice")), "X-Forwarded-For": "198.51.100.20" };
      const change = (current: string) => call(t, "POST", "/api/account/password", from, { current, password: NEW_PASSWORD });
      for (let i = 0; i < 5; i++) expect((await errorOf(await change("not my password"), 400)).code).toBe("wrong_password");
      const verify = spyOn(Bun.password, "verify");
      try {
        expect(await errorOf(await change("not my password"), 429)).toEqual({ code: "throttled", message: "too many wrong passwords; try again later" });
        expect((await errorOf(await change(PASSWORD), 429)).code).toBe("throttled");
        expect(verify).not.toHaveBeenCalled();
      } finally {
        verify.mockRestore();
      }
      // Another address is its own pair, and the right password works there.
      expect((await call(t, "POST", "/api/account/password", { ...from, "X-Forwarded-For": "198.51.100.21" }, { current: PASSWORD, password: NEW_PASSWORD })).status).toBe(204);
    } finally {
      await stop(t);
    }
  });

  test("the account, models and people pages are served to a signed-in person, with their titles", async () => {
    const asBob = await signedIn(r, "bob");
    for (const [path, title] of [["/account", "Account · TraceFolio"], ["/models", "Models · TraceFolio"], ["/people", "People · TraceFolio"]] as const) {
      const res = await call(r, "GET", path, asBob);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(`<title>${title}</title>`);
      const out = await fetch(`${r.base}${path}`, { redirect: "manual" });
      expect(out.status).toBe(303);
      expect(out.headers.get("location")).toBe(`/signin?next=${encodeURIComponent(path)}`);
    }
  });
});

describe("the people API (builtin, admins only)", () => {
  let r: Server;
  beforeAll(async () => {
    r = await server();
    await addUser(r, "alice", "admin");
    await addUser(r, "bob");
  });
  afterAll(async () => {
    await stop(r);
  });

  test("a member gets 403 not_admin on every people route", async () => {
    const asBob = await signedIn(r, "bob");
    for (const [method, path, body] of [
      ["GET", "/api/people", undefined], ["POST", "/api/people", { name: "dave", role: "member" }],
      ["PATCH", "/api/people/alice", { role: "member" }], ["POST", "/api/people/alice/reset", undefined],
    ] as const) {
      expect((await errorOf(await call(r, method, path, asBob, body), 403)).code).toBe("not_admin");
    }
    expect(getAccount(r.srv.db, "dave")).toBeNull();
  });

  test("an admin adds carol and gets a link that /api/welcome accepts", async () => {
    const asAlice = await signedIn(r, "alice");
    const { link } = await ok<{ link: string }>(
      await call(r, "POST", "/api/people", asAlice, { name: "carol", displayName: "Carol C.", email: "carol@example.org", role: "member" }), 201,
    );
    expect(link).toStartWith(`${r.app}/welcome#`);
    expect(getAccount(r.srv.db, "carol")).toMatchObject({ displayName: "Carol C.", email: "carol@example.org", role: "member", hasPassword: false });
    const check = await call(r, "POST", "/api/welcome/check", {}, { token: tokenOf(link) });
    expect(await ok(check)).toEqual({ kind: "invite", name: "carol" });
    expect((await call(r, "POST", "/api/welcome", {}, { token: tokenOf(link), password: PASSWORD })).status).toBe(204);
    await signedIn(r, "carol");

    const taken = await call(r, "POST", "/api/people", asAlice, { name: "carol", role: "member" });
    expect((await errorOf(taken, 409)).code).toBe("taken");
    const badRole = await call(r, "POST", "/api/people", asAlice, { name: "erin", role: "boss" });
    expect(badRole.status).toBe(400);
  });

  test("the list shows each account; a PATCH changes role, groups and disabled; a reset gives a new link", async () => {
    const asAlice = await signedIn(r, "alice");
    createAccount(r.srv.db, { name: "frank", role: "member" });
    const { people } = await ok<{ people: { name: string; role: string; disabled: boolean; hasPassword: boolean }[] }>(
      await call(r, "GET", "/api/people", asAlice),
    );
    expect(people.find((p) => p.name === "frank")).toMatchObject({ role: "member", disabled: false, hasPassword: false });

    const changed = await call(r, "PATCH", "/api/people/frank", asAlice, { role: "admin", groups: ["team"], disabled: true });
    expect(await ok(changed)).toMatchObject({ name: "frank", role: "admin", groups: ["team"], disabled: true });
    expect(await ok(await call(r, "PATCH", "/api/people/frank", asAlice, { disabled: false }))).toMatchObject({ disabled: false });
    expect((await call(r, "PATCH", "/api/people/frank", asAlice, { colour: "red" })).status).toBe(400);
    expect((await call(r, "PATCH", "/api/people/frank", asAlice, { disabled: "yes" })).status).toBe(400);
    expect((await errorOf(await call(r, "PATCH", "/api/people/nobody", asAlice, { role: "member" }), 404)).code).toBe("not_found");

    const { link } = await ok<{ link: string }>(await call(r, "POST", "/api/people/frank/reset", asAlice));
    expect(await ok(await call(r, "POST", "/api/welcome/check", {}, { token: tokenOf(link) }))).toEqual({ kind: "reset", name: "frank" });
    expect((await errorOf(await call(r, "POST", "/api/people/nobody/reset", asAlice), 404)).code).toBe("not_found");
    updateAccount(r.srv.db, "frank", { role: "member" });
  });

  test("demoting the last admin is 409 last_admin", async () => {
    const asAlice = await signedIn(r, "alice");
    expect((await errorOf(await call(r, "PATCH", "/api/people/alice", asAlice, { role: "member" }), 409)).code).toBe("last_admin");
    expect((await errorOf(await call(r, "PATCH", "/api/people/alice", asAlice, { disabled: true }), 409)).code).toBe("last_admin");
    expect(getAccount(r.srv.db, "alice")?.role).toBe("admin");
  });

  test("an agent token is refused the people routes, even one acting for an admin", async () => {
    const forAlice = createAgentToken(r.srv.db, "alices-agent", "alice");
    for (const [method, path, body] of [
      ["GET", "/api/people", undefined], ["POST", "/api/people", { name: "mallory", role: "admin" }],
      ["PATCH", "/api/people/bob", { role: "admin" }], ["POST", "/api/people/bob/reset", undefined],
    ] as const) {
      expect((await errorOf(await call(r, method, path, bearer(forAlice), body), 403)).code).toBe("needs_person");
    }
    expect(getAccount(r.srv.db, "mallory")).toBeNull();
    expect(getAccount(r.srv.db, "bob")?.role).toBe("member");
  });

  test("being an admin opens no one else's artifacts", async () => {
    const asBob = await signedIn(r, "bob");
    const form = new FormData();
    form.set("page", "<p>bob's own</p>");
    const { id } = await ok<{ id: string }>(await fetch(`${r.base}/api/artifacts`, { method: "POST", headers: asBob, body: form }), 201);
    const asAlice = await signedIn(r, "alice");
    expect((await call(r, "GET", `/api/artifacts/${id}`, asAlice)).status).toBe(404);
    expect((await call(r, "POST", `/api/artifacts/${id}/view-token`, asAlice)).status).toBe(404);
    const all = await ok<{ items: { id: string }[] }>(await call(r, "GET", "/api/artifacts?scope=all", asAlice));
    expect(all.items.map((a) => a.id)).not.toContain(id);
  });

  test("a cross-site PATCH, POST or DELETE is refused before anything happens", async () => {
    const asAlice = await signedIn(r, "alice");
    const evil = { ...asAlice, Origin: "https://evil.example" };
    expect((await errorOf(await call(r, "PATCH", "/api/people/bob", evil, { role: "admin" }), 403)).code).toBe("cross_site");
    expect(getAccount(r.srv.db, "bob")?.role).toBe("member");
    expect((await errorOf(await call(r, "POST", "/api/people", evil, { name: "mallory", role: "admin" }), 403)).code).toBe("cross_site");
    expect((await errorOf(await call(r, "POST", "/api/account/tokens", evil, { name: "stolen" }), 403)).code).toBe("cross_site");
    expect((await errorOf(await call(r, "DELETE", "/api/account/sessions/x", { ...asAlice, "Sec-Fetch-Site": "cross-site" }), 403)).code).toBe("cross_site");
  });
});

describe("shares in builtin mode name only people with an account", () => {
  test("a share to an unknown name is 400 unknown_person; to an account it is kept", async () => {
    const r = await server();
    try {
      await addUser(r, "alice", "admin");
      await addUser(r, "bob");
      const asAlice = await signedIn(r, "alice");
      const form = new FormData();
      form.set("page", "<p>x</p>");
      const { id } = await ok<{ id: string }>(await fetch(`${r.base}/api/artifacts`, { method: "POST", headers: asAlice, body: form }), 201);
      const put = (grants: unknown) => call(r, "PUT", `/api/artifacts/${id}/grants`, asAlice, { grants });
      expect((await errorOf(await put([{ principal: "user:bobb", level: "view" }]), 400)).code).toBe("unknown_person");
      expect((await put([{ principal: "user:bob", level: "view" }, { principal: "group:team", level: "view" }])).status).toBe(200);
    } finally {
      await stop(r);
    }
  });

  test("behind a gateway, any name may be shared with", async () => {
    const r = await start();
    try {
      const form = new FormData();
      form.set("page", "<p>x</p>");
      const made = await fetch(`${r.app}/api/artifacts`, { method: "POST", headers: ALICE_GW, body: form });
      const { id } = await ok<{ id: string }>(made, 201);
      const res = await fetch(`${r.app}/api/artifacts/${id}/grants`, {
        method: "PUT", headers: { ...ALICE_GW, "Content-Type": "application/json" },
        body: JSON.stringify({ grants: [{ principal: "user:someone-new", level: "view" }] }),
      });
      expect(res.status).toBe(200);
    } finally {
      await stop(r);
    }
  });
});

describe("gateway mode", () => {
  let r: Running;
  beforeAll(async () => {
    r = await start();
  });
  afterAll(async () => {
    await stop(r);
  });
  const gw = (method: string, path: string, body?: unknown) =>
    fetch(`${r.app}${path}`, {
      method, headers: body === undefined ? ALICE_GW : { ...ALICE_GW, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  test("password, session and people routes answer 404 not_in_gateway_mode", async () => {
    for (const [method, path, body] of [
      ["POST", "/api/account/password", { current: PASSWORD, password: NEW_PASSWORD }], ["GET", "/api/account/sessions", undefined],
      ["DELETE", "/api/account/sessions/x", undefined], ["GET", "/api/people", undefined], ["POST", "/api/people", { name: "x", role: "member" }],
      ["PATCH", "/api/people/x", { role: "admin" }], ["POST", "/api/people/x/reset", undefined],
    ] as const) {
      expect((await errorOf(await gw(method, path, body), 404)).code).toBe("not_in_gateway_mode");
    }
    expect((await gw("GET", "/people")).status).toBe(404);
  });

  test("the account says who I am in gateway mode, with no role, and agent tokens work", async () => {
    expect(await ok(await gw("GET", "/api/account"))).toEqual({
      name: "alice", displayName: "alice", email: null, role: null, mode: "gateway", canManagePeople: false, isAdmin: false, updateNotice: null,
    });
    const { token } = await ok<{ token: string }>(await gw("POST", "/api/account/tokens", { name: "gw-cli" }), 201);
    const asAgent = await fetch(`${r.app}/api/account`, { headers: bearer(token) });
    expect(await ok(asAgent)).toMatchObject({ name: "alice", mode: "gateway" });
    expect((await ok<{ tokens: { name: string }[] }>(await gw("GET", "/api/account/tokens"))).tokens.map((t) => t.name)).toEqual(["gw-cli"]);
    expect((await gw("DELETE", "/api/account/tokens/gw-cli")).status).toBe(204);
    const page = await gw("GET", "/account");
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("<title>Account · TraceFolio</title>");
    expect(html).toContain('id="folio-settings-close"');
    expect(html).toContain('href="/"');
  });

  test("all settings pages include the upper-right close X button back to the content index", async () => {
    const asAdmin = await start({ FOLIO_AUTH: "builtin" });
    try {
      const base = `http://127.0.0.1:${asAdmin.srv.app.port}`;
      createAccount(asAdmin.srv.db, { name: "alice", role: "admin" });
      await setPassword(asAdmin.srv.db, "alice", PASSWORD);
      const login = await fetch(`${base}/api/signin`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "alice", password: PASSWORD }),
      });
      const cookie = { Cookie: cookiePair(login) };
      for (const path of ["/account", "/models", "/people"]) {
        const res = await fetch(`${base}${path}`, { headers: cookie });
        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).toContain('id="folio-settings-close"');
        expect(body).toContain('href="/"');
        expect(body).toContain('aria-label="Close settings"');
      }
    } finally {
      await stop(asAdmin);
    }
  });
});

describe("a password change's throttle (domain)", () => {
  let dir: string;
  let db: Database;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-account-"));
    db = openDb(dir);
    createAccount(db, { name: "alice", role: "admin" });
    await setPassword(db, "alice", PASSWORD);
  });
  afterEach(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("throttled after five wrong current passwords from one address, until the window passes", async () => {
    const throttle = createThrottle();
    const now = new Date("2026-11-26T12:00:00.000Z");
    const later = new Date(now.getTime() + 16 * 60 * 1000);
    const attempt = (current: string, at: Date) => changePassword(db, throttle, { name: "alice", current, password: NEW_PASSWORD, address: "203.0.113.9" }, at);
    const codeOf = async (p: Promise<void>) => p.then(() => "ok", (e: unknown) => (e as AccountError).code);
    for (let i = 0; i < 5; i++) expect(await codeOf(attempt("not my password", now))).toBe("wrong_password");
    expect(await codeOf(attempt(PASSWORD, now))).toBe("throttled");
    expect(await codeOf(attempt(PASSWORD, later))).toBe("ok");
    expect(await checkPassword(db, "alice", NEW_PASSWORD)).not.toBeNull();
  });
});
