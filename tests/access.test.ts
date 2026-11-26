import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import {
  GrantError, LEVELS, atLeast, levelFor, ownerOf, setGrants, visibleIds, type Level,
} from "../src/domain/access";
import { NotFoundError, createArtifact, trashArtifact } from "../src/domain/artifacts";
import { resolveViewer, type Viewer } from "../src/domain/identity";
import { createAccount, updateAccount } from "../src/domain/accounts";
import { createAgentToken } from "../src/domain/tokens";
import { openDb } from "../src/store/db";

const KEY = "gateway-key-0123456789";

let dir: string;
let db: Database;
let cfg: Config;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-access-"));
  cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: KEY, FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const make = async (owner = "erin") =>
  (await createArtifact(db, cfg, { owner, author: owner, page: new TextEncoder().encode("<p>x</p>"), files: [] })).id;
// Every name is a person, as behind a gateway.
const ANYONE = () => true;
const user = (name: string, groups: string[] = []): Viewer => ({ kind: "user", name, groups });
const resolve = (headers: Record<string, string>) => resolveViewer(new Headers(headers), cfg, db);

describe("resolveViewer", () => {
  test("spoofed header without key → null", () => {
    expect(resolve({ "Remote-User": "erin", "Remote-Groups": "admins" })).toBeNull();
  });

  test("wrong key → null", () => {
    expect(resolve({ "Folio-Gateway-Key": KEY.slice(0, -1) + "X", "Remote-User": "erin" })).toBeNull();
    expect(resolve({ "Folio-Gateway-Key": KEY.slice(0, -1), "Remote-User": "erin" })).toBeNull(); // shorter
    expect(resolve({ "Folio-Gateway-Key": KEY + "X", "Remote-User": "erin" })).toBeNull(); // longer
    expect(resolve({ "Folio-Gateway-Key": "", "Remote-User": "erin" })).toBeNull();
  });

  test("gateway user", () => {
    expect(resolve({ "Folio-Gateway-Key": KEY, "Remote-User": "dave", "Remote-Groups": "users, admins" })).toEqual(
      { kind: "user", name: "dave", groups: ["users", "admins"] },
    );
  });

  test("builtin mode ignores gateway headers; a bearer token still works", () => {
    const builtin = loadConfig({ FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
    const headers = { "Folio-Gateway-Key": KEY, "Remote-User": "erin", "Remote-Groups": "admins" };
    expect(resolveViewer(new Headers(headers), builtin, db)).toBeNull();
    expect(resolveViewer(new Headers({ "Remote-User": "erin" }), builtin, db)).toBeNull();
    const token = createAgentToken(db, "bot", "erin");
    expect(resolveViewer(new Headers({ ...headers, Authorization: `Bearer ${token}` }), builtin, db)).toEqual(
      { kind: "agent", name: "bot", actsFor: "erin" },
    );
  });

  test("a bearer token for a user whose account is disabled is refused; no account at all is allowed", () => {
    const builtin = loadConfig({ FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
    const headers = (token: string) => new Headers({ Authorization: `Bearer ${token}` });
    createAccount(db, { name: "bob", role: "admin" });
    createAccount(db, { name: "carol", role: "member", adopt: true });
    const bobs = createAgentToken(db, "bobs-bot", "bob");
    const carols = createAgentToken(db, "carols-bot", "carol");
    const gateways = createAgentToken(db, "dans-bot", "dan");
    expect(resolveViewer(headers(carols), builtin, db)).toEqual({ kind: "agent", name: "carols-bot", actsFor: "carol" });
    updateAccount(db, "carol", { disabled: true });
    expect(resolveViewer(headers(carols), builtin, db)).toBeNull();
    expect(resolveViewer(headers(bobs), builtin, db)).toEqual({ kind: "agent", name: "bobs-bot", actsFor: "bob" });
    expect(resolveViewer(headers(gateways), builtin, db)).toEqual({ kind: "agent", name: "dans-bot", actsFor: "dan" });
    updateAccount(db, "carol", { disabled: false });
    expect(resolveViewer(headers(carols), builtin, db)).not.toBeNull();
  });

  test("header names are case-insensitive", () => {
    expect(resolve({ "folio-gateway-key": KEY, "remote-user": "erin" })).toEqual({ kind: "user", name: "erin", groups: [] });
  });

  test("valid key without a usable Remote-User → null", () => {
    expect(resolve({ "Folio-Gateway-Key": KEY })).toBeNull();
    expect(resolve({ "Folio-Gateway-Key": KEY, "Remote-User": "" })).toBeNull();
    for (const bad of ["Erin", "-erin", "erin dave", "erin,dave", "a/b", "x".repeat(65)]) {
      expect(resolve({ "Folio-Gateway-Key": KEY, "Remote-User": bad })).toBeNull();
    }
  });

  test("groups: empties and malformed entries are dropped", () => {
    const viewer = resolve({ "Folio-Gateway-Key": KEY, "Remote-User": "erin", "Remote-Groups": " users,,Admins, a b ,ok.group, " });
    expect(viewer).toEqual({ kind: "user", name: "erin", groups: ["users", "ok.group"] });
  });

  test("agent via bearer token", () => {
    const token = createAgentToken(db, "claude-code", "erin");
    expect(resolve({ Authorization: `Bearer ${token}` })).toEqual({ kind: "agent", name: "claude-code", actsFor: "erin" });
    expect(resolve({ Authorization: `Bearer ${token}x` })).toBeNull();
    expect(resolve({ Authorization: token })).toBeNull();
  });

  test("gateway identity wins over a bearer token", () => {
    const token = createAgentToken(db, "claude-code", "erin");
    expect(resolve({ "Folio-Gateway-Key": KEY, "Remote-User": "dave", Authorization: `Bearer ${token}` })).toEqual(
      { kind: "user", name: "dave", groups: [] },
    );
  });

  test("bearer token with a wrong gateway key → null", () => {
    const token = createAgentToken(db, "claude-code", "erin");
    expect(resolve({ "Folio-Gateway-Key": "nope", Authorization: `Bearer ${token}` })).toBeNull();
  });

  test("nothing → null", () => {
    expect(resolve({})).toBeNull();
  });
});

describe("levels", () => {
  test("levels are ordered lowest first", () => {
    expect([...LEVELS]).toEqual(["view", "comment", "interact", "admin", "owner"]);
    expect(atLeast("admin", "comment")).toBe(true);
    expect(atLeast("view", "view")).toBe(true);
    expect(atLeast("comment", "interact")).toBe(false);
    expect(atLeast(null, "view")).toBe(false);
  });

  test("owner level", async () => {
    const id = await make("erin");
    expect(levelFor(db, user("erin"), id)).toBe("owner");
  });

  test("group grant", async () => {
    const id = await make();
    setGrants(db, id, [{ principal: "group:team", level: "comment" }], ANYONE);
    expect(levelFor(db, user("dave", ["team"]), id)).toBe("comment");
    expect(levelFor(db, user("dave", ["others"]), id)).toBeNull();
  });

  test("everyone grant", async () => {
    const id = await make();
    setGrants(db, id, [{ principal: "everyone", level: "view" }], ANYONE);
    expect(levelFor(db, user("dave"), id)).toBe("view");
  });

  test("highest grant wins", async () => {
    const id = await make();
    setGrants(db, id, [
      { principal: "everyone", level: "view" },
      { principal: "group:team", level: "admin" },
      { principal: "user:dave", level: "comment" },
    ], ANYONE);
    expect(levelFor(db, user("dave", ["team"]), id)).toBe("admin");
    expect(levelFor(db, user("dave"), id)).toBe("comment");
  });

  test("agent acts as erin", async () => {
    const mine = await make("erin");
    const hers = await make("dave");
    const agent: Viewer = { kind: "agent", name: "claude-code", actsFor: "erin" };
    expect(levelFor(db, agent, mine)).toBe("owner");
    expect(levelFor(db, agent, hers)).toBeNull();
    setGrants(db, hers, [{ principal: "user:erin", level: "interact" }], ANYONE);
    expect(levelFor(db, agent, hers)).toBe("interact");
  });

  test("no grant → null", async () => {
    const id = await make();
    expect(levelFor(db, user("dave"), id)).toBeNull();
    expect(levelFor(db, user("erin"), "no-such-artifact")).toBeNull();
  });

  test("trashed artifact has no level for anyone; ownerOf still answers", async () => {
    const id = await make();
    setGrants(db, id, [{ principal: "everyone", level: "admin" }], ANYONE);
    trashArtifact(db, id);
    expect(levelFor(db, user("erin"), id)).toBeNull();
    expect(levelFor(db, user("dave"), id)).toBeNull();
    expect(ownerOf(db, id)).toBe("erin");
    expect(ownerOf(db, "no-such-artifact")).toBeNull();
  });
});

describe("setGrants", () => {
  test("bad principal throws", async () => {
    const id = await make();
    for (const principal of [
      "dave", "user:", "user:Dave", "group:a b", "Everyone", "user:a,b", "role:x",
      "user:-x", "group:.x", `user:${"x".repeat(65)}`, `group:${"x".repeat(65)}`,
    ]) {
      expect(() => setGrants(db, id, [{ principal, level: "view" }], ANYONE)).toThrow(GrantError);
    }
  });

  test("replaces the whole set", async () => {
    const id = await make();
    setGrants(db, id, [{ principal: "user:dave", level: "admin" }, { principal: "everyone", level: "view" }], ANYONE);
    setGrants(db, id, [{ principal: "group:team", level: "comment" }], ANYONE);
    expect(levelFor(db, user("dave"), id)).toBeNull();
    expect(levelFor(db, user("dave", ["team"]), id)).toBe("comment");
    setGrants(db, id, [], ANYONE);
    expect(levelFor(db, user("dave", ["team"]), id)).toBeNull();
  });

  test("refuses owner level, the owner as principal, unknown levels and duplicates", async () => {
    const id = await make("erin");
    const cases = [
      [{ principal: "user:dave", level: "owner" }],
      [{ principal: "user:erin", level: "admin" }],
      [{ principal: "user:dave", level: "edit" }],
      [{ principal: "user:dave", level: "view" }, { principal: "user:dave", level: "admin" }],
    ] as { principal: string; level: Exclude<Level, "owner"> }[][];
    for (const grants of cases) {
      let caught: unknown;
      try {
        setGrants(db, id, grants, ANYONE);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GrantError);
      expect((caught as GrantError).code).toBe("bad_grant");
    }
  });

  test("a refused set leaves the old set in place", async () => {
    const id = await make();
    setGrants(db, id, [{ principal: "user:dave", level: "comment" }], ANYONE);
    expect(() =>
      setGrants(db, id, [{ principal: "everyone", level: "view" }, { principal: "nope", level: "view" }], ANYONE),
    ).toThrow(GrantError);
    expect(levelFor(db, user("dave"), id)).toBe("comment");
    expect(levelFor(db, user("someone"), id)).toBeNull();
  });

  test("unknown artifact refused", () => {
    expect(() => setGrants(db, "no-such-artifact", [], ANYONE)).toThrow(NotFoundError);
  });

  test("trashed artifact refused", async () => {
    const id = await make();
    trashArtifact(db, id);
    expect(() => setGrants(db, id, [{ principal: "everyone", level: "view" }], ANYONE)).toThrow(NotFoundError);
  });

  test("a user principal must be a person: a new one that is not is unknown_person; one already shared with is kept", async () => {
    const id = await make();
    const people = new Set(["alice"]);
    const isPerson = (name: string) => people.has(name);
    let caught: unknown;
    try {
      setGrants(db, id, [{ principal: "user:alicee", level: "view" }], isPerson);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GrantError);
    expect((caught as GrantError).code).toBe("unknown_person");
    setGrants(db, id, [{ principal: "user:alice", level: "view" }, { principal: "group:team", level: "view" }, { principal: "everyone", level: "view" }], isPerson);
    people.delete("alice"); // as when a gateway instance moves to built-in accounts
    setGrants(db, id, [{ principal: "user:alice", level: "comment" }], isPerson);
    expect(levelFor(db, user("alice"), id)).toBe("comment");
  });

  test("principal names up to 64 characters are accepted", async () => {
    const id = await make();
    setGrants(db, id, [{ principal: `user:${"x".repeat(64)}`, level: "view" }, { principal: "group:a.b-c_d", level: "view" }], ANYONE);
  });
});

describe("visibleIds", () => {
  test("owned, user, group and everyone grants; trash excluded", async () => {
    const own = await make("dave");
    const direct = await make();
    const viaGroup = await make();
    const viaEveryone = await make();
    const hidden = await make();
    const trashed = await make("dave");
    setGrants(db, direct, [{ principal: "user:dave", level: "view" }], ANYONE);
    setGrants(db, viaGroup, [{ principal: "group:team", level: "view" }], ANYONE);
    setGrants(db, viaEveryone, [{ principal: "everyone", level: "view" }], ANYONE);
    setGrants(db, hidden, [{ principal: "user:someone", level: "admin" }, { principal: "group:other", level: "admin" }], ANYONE);
    trashArtifact(db, trashed);

    expect(visibleIds(db, user("dave", ["team"])).sort()).toEqual([own, direct, viaGroup, viaEveryone].sort());
    expect(visibleIds(db, user("dave")).sort()).toEqual([own, direct, viaEveryone].sort());
    expect(visibleIds(db, user("erin")).sort()).toEqual([direct, viaGroup, viaEveryone, hidden].sort());
  });

  test("agent sees what its user sees", async () => {
    const mine = await make("erin");
    await make("dave");
    expect(visibleIds(db, { kind: "agent", name: "claude-code", actsFor: "erin" })).toEqual([mine]);
  });
});
