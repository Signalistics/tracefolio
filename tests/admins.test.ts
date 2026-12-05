// Who is an admin: with built-in accounts, an enabled account with the admin role; behind a gateway,
// the names in FOLIO_ADMINS. And the two update settings, FOLIO_ADMINS and FOLIO_UPDATE_URL.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingError, loadConfig } from "../src/config";
import { createAccount, isAdmin, updateAccount } from "../src/domain/accounts";
import type { Viewer } from "../src/domain/identity";
import { openDb } from "../src/store/db";

const base = { FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_ID_SECRET: "i".repeat(32), FOLIO_MODEL_SECRET: "m".repeat(32) };
const gateway = { ...base, FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k" };
const user = (name: string): Viewer => ({ kind: "user", name, groups: [] });
const agentFor = (actsFor: string): Viewer => ({ kind: "agent", name: "bot", actsFor });

describe("the update settings", () => {
  test("defaults: GitHub's latest TraceFolio release, and no gateway admins", () => {
    const cfg = loadConfig(base);
    expect(cfg.updateUrl).toBe("https://api.github.com/repos/Signalistics/tracefolio/releases/latest");
    expect(cfg.gatewayAdmins).toEqual([]);
  });

  test("FOLIO_ADMINS is a comma-separated list of names; FOLIO_UPDATE_URL any http(s) URL", () => {
    const cfg = loadConfig({ ...gateway, FOLIO_ADMINS: "bob,alice", FOLIO_UPDATE_URL: "https://git.example.org/api/v1/repos/me/tracefolio/releases/latest" });
    expect(cfg.gatewayAdmins).toEqual(["bob", "alice"]);
    expect(cfg.updateUrl).toBe("https://git.example.org/api/v1/repos/me/tracefolio/releases/latest");
    expect(loadConfig({ ...gateway, FOLIO_ADMINS: "bob" }).gatewayAdmins).toEqual(["bob"]);
  });

  test("a bad name in FOLIO_ADMINS, or an update URL that is not http(s), is a SettingError naming the setting", () => {
    for (const admins of ["Bob", "bob, alice", "bob,", ",bob", "bob,,alice", "bo b", "-bob"]) {
      expect(() => loadConfig({ ...gateway, FOLIO_ADMINS: admins })).toThrow(SettingError);
      expect(() => loadConfig({ ...gateway, FOLIO_ADMINS: admins })).toThrow(/FOLIO_ADMINS/);
    }
    // Checked in builtin mode too, where it is not used: a typo should not wait for the switch to a gateway.
    expect(() => loadConfig({ ...base, FOLIO_ADMINS: "Bob" })).toThrow(SettingError);
    for (const url of ["not a url", "ftp://example.com/latest", "file:///etc/passwd"]) {
      expect(() => loadConfig({ ...base, FOLIO_UPDATE_URL: url })).toThrow(/FOLIO_UPDATE_URL/);
    }
  });
});

describe("isAdmin", () => {
  let dir: string;
  let db: Database;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-admins-"));
    db = openDb(dir);
  });
  afterEach(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("behind a gateway, the names in FOLIO_ADMINS are admins and nobody else is", () => {
    const cfg = loadConfig({ ...gateway, FOLIO_DATA: dir, FOLIO_ADMINS: "bob,alice" });
    expect(isAdmin(db, user("bob"), cfg)).toBe(true);
    expect(isAdmin(db, user("alice"), cfg)).toBe(true);
    expect(isAdmin(db, user("carol"), cfg)).toBe(false);
    expect(isAdmin(db, agentFor("bob"), cfg)).toBe(true); // an agent counts as its user; the routes take a person first
    // An admin account left over from built-in sign-in means nothing behind a gateway.
    createAccount(db, { name: "carol", role: "admin" });
    expect(isAdmin(db, user("carol"), cfg)).toBe(false);
    expect(isAdmin(db, user("bob"), loadConfig({ ...gateway, FOLIO_DATA: dir }))).toBe(false); // unset: nobody
  });

  test("with built-in accounts, only an enabled admin account; FOLIO_ADMINS is ignored", () => {
    const cfg = loadConfig({ ...base, FOLIO_DATA: dir, FOLIO_ADMINS: "bob" });
    createAccount(db, { name: "alice", role: "admin" });
    createAccount(db, { name: "bob", role: "member" });
    createAccount(db, { name: "dave", role: "admin" });
    expect(isAdmin(db, user("alice"), cfg)).toBe(true);
    expect(isAdmin(db, user("bob"), cfg)).toBe(false);
    updateAccount(db, "dave", { disabled: true });
    expect(isAdmin(db, user("dave"), cfg)).toBe(false);
  });
});
