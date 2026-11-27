// The people an artifact's pages can name: the people table, viewer ids and colours, and the `user`
// capability's server half, reached through the same runtime route the viewer shell relays to.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { colorFor, recordPerson, viewerId } from "../src/domain/people";
import { createAgentToken } from "../src/domain/tokens";
import { serveList } from "../src/bridge/dispatch";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

let dir: string;
let cfg: Config;
let srv: RunningServer;
let base: string;

const gateway = (user: string, name?: string, email?: string, groups?: string): Record<string, string> => ({
  "Folio-Gateway-Key": "gw-key", "Remote-User": user,
  ...(name === undefined ? {} : { "Remote-Name": name }), ...(email === undefined ? {} : { "Remote-Email": email }),
  ...(groups === undefined ? {} : { "Remote-Groups": groups }),
});
const bob = gateway("bob", "Bob", "bob@example.test");
const alice = gateway("alice", "Alice", "alice@example.test");

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-people-"));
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

async function publishWith(capabilities?: unknown, headers = bob): Promise<string> {
  const form = new FormData();
  form.set("page", "<title>People</title><p>hi</p>");
  if (capabilities !== undefined) form.set("capabilities", JSON.stringify(capabilities));
  const res = await fetch(`${base}/api/artifacts`, { method: "POST", headers, body: form });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function share(id: string, grants: { principal: string; level: string }[]): Promise<void> {
  const res = await fetch(`${base}/api/artifacts/${id}/grants`, {
    method: "PUT", headers: { ...bob, "Content-Type": "application/json" }, body: JSON.stringify({ grants }),
  });
  expect(res.status).toBe(200);
}

async function call<T = unknown>(id: string, method: string, args: unknown[] = [], headers: Record<string, string> = bob): Promise<T> {
  const res = await fetch(`${base}/api/artifacts/${id}/runtime`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ v: 1, cap: "user", method, args }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { value: T }).value;
}

type Me = { id: string | null; name: string; avatarUrl: string; color: string; email: string | null; isOwner: boolean; canEdit: boolean };
type Profile = { id: string; name: string; avatarUrl: string; color: string; email: string | null; isMe: boolean; guest: boolean; roles: string[] | null };

// Any API request from a signed-in person lets the gateway tell us who they are.
const touch = async (headers: Record<string, string>) => expect((await fetch(`${base}/api/artifacts`, { headers })).status).toBe(200);

const peopleRows = () => srv.db.query("SELECT name, display_name, email FROM people ORDER BY name").all();

describe("viewer ids and colours", () => {
  test("ids stable per artifact, different across", () => {
    expect(viewerId(cfg, "a", "bob")).toBe(viewerId(cfg, "a", "bob"));
    expect(viewerId(cfg, "a", "bob")).not.toBe(viewerId(cfg, "b", "bob"));
    expect(viewerId(cfg, "a", "bob")).not.toBe(viewerId(cfg, "a", "alice"));
    expect(viewerId(cfg, "a", "bob")).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // A different secret gives different ids: they cannot be worked out without it.
    expect(viewerId({ idSecret: new TextEncoder().encode("t".repeat(32)) }, "a", "bob")).not.toBe(viewerId(cfg, "a", "bob"));
  });

  test("a page id depends on the id secret alone, not on the view-link secret", () => {
    const id = (env: Record<string, string>) =>
      viewerId(loadConfig({ ...env, FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_DATA: dir }), "a", "bob");
    const secrets = { FOLIO_TOKEN_SECRET: "t".repeat(32), FOLIO_ID_SECRET: "i".repeat(32) };
    expect(id({ ...secrets, FOLIO_TOKEN_SECRET: "u".repeat(32) })).toBe(id(secrets));
    expect(id({ ...secrets, FOLIO_ID_SECRET: "j".repeat(32) })).not.toBe(id(secrets));
  });

  test("colorFor picks one of eight fixed colours by the id", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) seen.add(colorFor(`id-${i}`));
    expect(seen.size).toBe(8);
    for (const c of seen) expect(c).toMatch(/^#[0-9a-f]{6}$/);
    expect(colorFor("x")).toBe(colorFor("x"));
  });
});

describe("recordPerson", () => {
  test("uses the user name when no display name is given, and writes only on a change", () => {
    recordPerson(srv.db, "rp-one", null, null, []);
    expect(srv.db.query("SELECT display_name, email, seen_at FROM people WHERE name = 'rp-one'").get()).toMatchObject({ display_name: "rp-one", email: null });
    const before = srv.db.query("SELECT seen_at FROM people WHERE name = 'rp-one'").get();
    recordPerson(srv.db, "rp-one", null, null, []);
    recordPerson(srv.db, "rp-one", "rp-one", null, []);
    expect(srv.db.query("SELECT seen_at FROM people WHERE name = 'rp-one'").get()).toEqual(before);
    recordPerson(srv.db, "rp-one", "Rp One", "rp@example.test", []);
    expect(srv.db.query("SELECT display_name, email FROM people WHERE name = 'rp-one'").get()).toEqual({ display_name: "Rp One", email: "rp@example.test" });
    // A request that carries no name or email says nothing new.
    recordPerson(srv.db, "rp-one", null, null, []);
    expect(srv.db.query("SELECT display_name, email FROM people WHERE name = 'rp-one'").get()).toEqual({ display_name: "Rp One", email: "rp@example.test" });
  });

  test("groups are stored as sent, and rewritten only when they change", () => {
    recordPerson(srv.db, "rp-grp", null, null, ["team", "admins"]);
    expect(srv.db.query("SELECT groups FROM people WHERE name = 'rp-grp'").get()).toEqual({ groups: '["team","admins"]' });
    const stamp = () => srv.db.query("SELECT seen_at FROM people WHERE name = 'rp-grp'").get();
    const before = stamp();
    recordPerson(srv.db, "rp-grp", null, null, ["team", "admins"]);
    expect(stamp()).toEqual(before);
    recordPerson(srv.db, "rp-grp", null, null, ["team"]);
    expect(srv.db.query("SELECT groups FROM people WHERE name = 'rp-grp'").get()).toEqual({ groups: '["team"]' });
  });

  test("person recorded only from gateway", async () => {
    const id = await publishWith({ user: {} });
    await touch(gateway("gw-person", "Gateway Person", "gw@example.test"));
    expect(srv.db.query("SELECT display_name, email FROM people WHERE name = 'gw-person'").get()).toEqual({
      display_name: "Gateway Person", email: "gw@example.test",
    });
    // A bearer request acts as its user and says nothing about who that is, even with the headers.
    const agent = { Authorization: `Bearer ${createAgentToken(srv.db, "people-bot", "bob")}`, "Remote-Name": "Spoofed", "Remote-Email": "spoof@example.test" };
    const before = peopleRows();
    await call(id, "me", [], agent);
    expect((await fetch(`${base}/api/artifacts`, { headers: agent })).status).toBe(200);
    expect(peopleRows()).toEqual(before);
    // Neither does a bearer-only user that the gateway never showed us.
    const stranger = createAgentToken(srv.db, "stranger-bot", "stranger");
    const rejected = await fetch(`${base}/api/artifacts/${id}/runtime?v=1`, { headers: { Authorization: `Bearer ${stranger}` } });
    expect(rejected.status).toBe(404);
    expect(peopleRows()).toEqual(before);
  });
});

describe("serve", () => {
  test("user is always served, declared or not", async () => {
    const id = await publishWith();
    expect(serveList(srv.db, { kind: "user", name: "bob", groups: [] }, id, 1)).toContain("user");
  });
});

describe("me", () => {
  test("id null undeclared", async () => {
    const id = await publishWith();
    const me = await call<Me>(id, "me");
    expect(me).toMatchObject({ id: null, name: "", avatarUrl: "", email: null, isOwner: true, canEdit: true });
    expect(me.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  test("declared with no scopes: an id, no name, no email", async () => {
    const id = await publishWith({ user: {} });
    const me = await call<Me>(id, "me");
    expect(me).toMatchObject({ id: viewerId(cfg, id, "bob"), name: "", email: null });
  });

  test("name needs profile scope", async () => {
    const without = await publishWith({ user: {} });
    const withProfile = await publishWith({ user: { scopes: ["profile"] } });
    expect((await call<Me>(without, "me")).name).toBe("");
    expect((await call<Me>(withProfile, "me")).name).toBe("Bob");
  });

  test("email needs email scope", async () => {
    const profileOnly = await publishWith({ user: { scopes: ["profile"] } });
    const both = await publishWith({ user: { scopes: ["profile", "email"] } });
    const emailOnly = await publishWith({ user: { scopes: ["email"] } });
    expect((await call<Me>(profileOnly, "me")).email).toBeNull();
    expect((await call<Me>(both, "me")).email).toBe("bob@example.test");
    expect(await call<Me>(emailOnly, "me")).toMatchObject({ name: "", email: "bob@example.test" });
  });

  test("isOwner and canEdit follow the level, with no declaration", async () => {
    const id = await publishWith();
    await share(id, [{ principal: "user:alice", level: "view" }]);
    expect(await call<Me>(id, "me", [], alice)).toMatchObject({ isOwner: false, canEdit: false });
    for (const [level, edit] of [["comment", false], ["interact", false], ["admin", true]] as const) {
      await share(id, [{ principal: "user:alice", level }]);
      expect(await call<Me>(id, "me", [], alice)).toMatchObject({ isOwner: false, canEdit: edit });
    }
  });

  test("an agent is the person it acts for", async () => {
    const id = await publishWith({ user: { scopes: ["profile"] } });
    const agent = { Authorization: `Bearer ${createAgentToken(srv.db, "me-bot", "bob")}` };
    expect(await call<Me>(id, "me", [], agent)).toMatchObject({ id: viewerId(cfg, id, "bob"), name: "Bob", isOwner: true });
  });
});

describe("can", () => {
  test("every name is answered, never null (boundaries in tests/dbaccess.test.ts)", async () => {
    const id = await publishWith({ db: {} });
    for (const name of ["data.write", "files.write", "assets.write", "people.add"]) expect(await call(id, "can", [name])).toBe(true);
    expect(await call(id, "can", ["nope"])).toBe(false);
  });
});

describe("profiles", () => {
  test("profiles: unresolved shape", async () => {
    const id = await publishWith({ user: { scopes: ["profile"] } });
    const stray = "zzzzzzzzzzzzzzzzzzzzzz";
    expect(await call(id, "profiles", [[stray]])).toEqual({
      [stray]: { id: stray, name: "", avatarUrl: "", color: colorFor(stray), email: null, isMe: false, guest: false, roles: null },
    });
  });

  test("a person with access resolves by id, with scopes gating the fields", async () => {
    const full = await publishWith({ user: { scopes: ["profile", "email"] } });
    const bare = await publishWith({ user: {} });
    const onlyProfile = await publishWith({ user: { scopes: ["profile"] } });
    for (const id of [full, bare, onlyProfile]) await share(id, [{ principal: "user:alice", level: "view" }]);
    await touch(alice); // the gateway has shown us who she is

    const kid = viewerId(cfg, full, "alice");
    const got = await call<Record<string, Profile>>(full, "profiles", [[kid, viewerId(cfg, full, "bob")]]);
    expect(got[kid]).toEqual({ id: kid, name: "Alice", avatarUrl: "", color: colorFor(kid), email: "alice@example.test", isMe: false, guest: false, roles: null });
    expect(got[viewerId(cfg, full, "bob")]).toMatchObject({ name: "Bob", isMe: true });

    const noScopes = await call<Record<string, Profile>>(bare, "profiles", [[viewerId(cfg, bare, "alice")]]);
    expect(Object.values(noScopes)[0]).toMatchObject({ name: "", email: null, isMe: false });
    const profileOnly = await call<Record<string, Profile>>(onlyProfile, "profiles", [[viewerId(cfg, onlyProfile, "alice")]]);
    expect(Object.values(profileOnly)[0]).toMatchObject({ name: "Alice", email: null });
  });

  test("an id from another artifact does not resolve; neither does a person without access", async () => {
    const a = await publishWith({ user: { scopes: ["profile"] } });
    const b = await publishWith({ user: { scopes: ["profile"] } });
    await touch(alice);
    const foreign = viewerId(cfg, b, "bob");
    const noAccess = viewerId(cfg, a, "alice");
    const got = await call<Record<string, Profile>>(a, "profiles", [[foreign, noAccess]]);
    expect(got[foreign]!.name).toBe("");
    expect(got[noAccess]!.name).toBe("");
  });

  test("undeclared: nothing resolves and nobody is me", async () => {
    const id = await publishWith();
    const mine = viewerId(cfg, id, "bob");
    expect((await call<Record<string, Profile>>(id, "profiles", [[mine]]))[mine]).toMatchObject({ name: "", isMe: false });
  });
});

describe("search", () => {
  test("search only sees people with access", async () => {
    const id = await publishWith({ user: { scopes: ["profile"] } });
    await touch(alice); // recorded, but she has no access to this artifact
    const names = async (q: string) => (await call<Profile[]>(id, "search", [q])).map((p) => p.name);
    expect(await names("")).toEqual(["Bob"]);
    expect(await names("ali")).toEqual([]);
    await share(id, [{ principal: "user:alice", level: "view" }]);
    expect(await names("")).toEqual(["Alice", "Bob"]);
    expect(await names("ALI")).toEqual(["Alice"]);
    expect(await names("lic")).toEqual(["Alice"]);
    expect(await names("zzz")).toEqual([]);
  });

  test("search without the profile scope is empty", async () => {
    const id = await publishWith({ user: {} });
    expect(await call(id, "search", [""])).toEqual([]);
    expect(await call(await publishWith(), "search", [""])).toEqual([]);
    expect(await call(await publishWith({ user: { scopes: ["email"] } }), "search", [""])).toEqual([]);
  });

  test("a hit is the profile profiles() would return", async () => {
    const id = await publishWith({ user: { scopes: ["profile"] } });
    const [hit] = await call<Profile[]>(id, "search", ["bob"]);
    expect((await call<Record<string, Profile>>(id, "profiles", [[hit!.id]]))[hit!.id]).toEqual(hit!);
    expect(hit).toMatchObject({ isMe: true, name: "Bob" });
  });

  test("a person with only a group grant, once seen, is resolved and found", async () => {
    const id = await publishWith({ user: { scopes: ["profile"] } });
    await share(id, [{ principal: "group:cousins", level: "view" }]);
    const names = async () => (await call<Profile[]>(id, "search", [""])).map((p) => p.name);
    await touch(gateway("cousin-ann", "Ann Cousin", undefined, "cousins"));
    await touch(gateway("outsider-bo", "Bo Outsider", undefined, "strangers"));
    expect(await names()).toEqual(["Ann Cousin", "Bob"]);
    const annId = viewerId(cfg, id, "cousin-ann");
    expect((await call<Record<string, Profile>>(id, "profiles", [[annId, viewerId(cfg, id, "outsider-bo")]]))).toMatchObject({
      [annId]: { name: "Ann Cousin" }, [viewerId(cfg, id, "outsider-bo")]: { name: "" },
    });
    // She leaves the group: her next visit takes her out of the directory.
    await touch(gateway("cousin-ann", "Ann Cousin"));
    expect(await names()).toEqual(["Bob"]);
  });

  test("an everyone grant reaches every recorded person", async () => {
    const id = await publishWith({ user: { scopes: ["profile"] } });
    recordPerson(srv.db, "wide-person", "Wide Person", null, []);
    expect(await call<Profile[]>(id, "search", ["wide"])).toEqual([]);
    await share(id, [{ principal: "everyone", level: "view" }]);
    expect((await call<Profile[]>(id, "search", ["wide"])).map((p) => p.name)).toEqual(["Wide Person"]);
  });
});

describe("arguments", () => {
  test("malformed arguments are invalid_argument; unknown methods too", async () => {
    const id = await publishWith({ user: {} });
    for (const [method, args] of [["profiles", ["x"]], ["profiles", [[1]]], ["search", [5]], ["can", [5]], ["me", [1]], ["nope", []]] as const) {
      const res = await fetch(`${base}/api/artifacts/${id}/runtime`, {
        method: "POST", headers: { ...bob, "Content-Type": "application/json" }, body: JSON.stringify({ v: 1, cap: "user", method, args }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_argument");
    }
  });
});
