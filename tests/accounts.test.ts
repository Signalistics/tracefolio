import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import {
  AccountError, anyAdmin, checkPassword, createAccount, getAccount, issueLink, listAccounts, redeemLink,
  setPassword, updateAccount,
} from "../src/domain/accounts";
import { setGrants } from "../src/domain/access";
import { createArtifact, trashArtifact } from "../src/domain/artifacts";
import { getPerson } from "../src/domain/people";
import { createAgentToken } from "../src/domain/tokens";
import { openDb } from "../src/store/db";

const PASSWORD = "correct horse battery";
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-26T12:00:00.000Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);

let dir: string;
let db: Database;
let cfg: Config;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-accounts-"));
  cfg = loadConfig({ FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return err instanceof AccountError ? err.code : `other: ${String(err)}`;
  }
  return undefined;
};
const rejectionOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
  } catch (err) {
    return err instanceof AccountError ? err.code : `other: ${String(err)}`;
  }
  return undefined;
};
const ownArtifact = async (owner: string) =>
  (await createArtifact(db, cfg, { owner, author: owner, page: new TextEncoder().encode("<p>x</p>"), files: [] })).id;

describe("creating and reading accounts", () => {
  test("create and read back; the name falls back to the display name", () => {
    const made = createAccount(db, { name: "alice", displayName: "Alice A", email: "alice@example.org", role: "member" });
    expect(made).toEqual({ name: "alice", displayName: "Alice A", email: "alice@example.org", role: "member", groups: [], disabled: false, hasPassword: false });
    expect(getAccount(db, "alice")).toEqual(made);
    expect(createAccount(db, { name: "bob", role: "admin" })).toMatchObject({ displayName: "bob", email: null, role: "admin" });
    expect(listAccounts(db).map((a) => a.name)).toEqual(["alice", "bob"]);
  });

  test("display name, email and groups live in people, and the accounts table holds sign-in facts only", () => {
    createAccount(db, { name: "alice", displayName: "Alice A", email: "alice@example.org", role: "member" });
    expect(getPerson(db, "alice")).toEqual({ name: "alice", displayName: "Alice A", email: "alice@example.org", groups: [] });
    const columns = (db.query("PRAGMA table_info(accounts)").all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(["name", "password_hash", "role", "disabled", "created_at"]);
  });

  test("a duplicate name is taken, whatever its case", () => {
    createAccount(db, { name: "alice", role: "member" });
    expect(codeOf(() => createAccount(db, { name: "alice", role: "member" }))).toBe("taken");
    expect(codeOf(() => createAccount(db, { name: "ALICE", role: "member" }))).toBe("taken");
  });

  test("names are stored lower-case and must fit the shared name rule", () => {
    expect(createAccount(db, { name: "Alice", role: "member" }).name).toBe("alice");
    expect(getAccount(db, "ALICE")?.name).toBe("alice");
    for (const bad of ["", " alice", "a b", "-a", "a/b", "x".repeat(65)]) {
      expect(codeOf(() => createAccount(db, { name: bad, role: "member" }))).toBe("invalid_name");
    }
    expect(getAccount(db, "a b")).toBeNull();
  });

  test("a name that owns data is refused unless adopted, and the message says what it owns", async () => {
    await ownArtifact("alice");
    let message = "";
    try {
      createAccount(db, { name: "alice", role: "member" });
    } catch (err) {
      expect((err as AccountError).code).toBe("owns_data");
      message = (err as Error).message;
    }
    expect(message).toContain("1 artifact");
    expect(message).toContain("folio-admin user add alice --adopt"); // the one way to adopt a name
    expect(getAccount(db, "alice")).toBeNull();
    expect(createAccount(db, { name: "alice", role: "member", adopt: true }).name).toBe("alice");
  });

  test("a name in a grant or behind an agent token owns data too", async () => {
    setGrants(db, await ownArtifact("carol"), [{ principal: "user:bob", level: "view" }], () => true);
    createAgentToken(db, "bot", "dave");
    try {
      createAccount(db, { name: "bob", role: "member" });
      throw new Error("not refused");
    } catch (err) {
      expect((err as AccountError).code).toBe("owns_data");
      expect((err as Error).message).toContain("grant");
    }
    try {
      createAccount(db, { name: "dave", role: "member" });
      throw new Error("not refused");
    } catch (err) {
      expect((err as AccountError).code).toBe("owns_data");
      expect((err as Error).message).toContain("agent token");
    }
    expect(createAccount(db, { name: "dave", role: "member", adopt: true }).name).toBe("dave");
  });

  test("a trashed artifact still counts: the name stays spoken for until it is purged", async () => {
    trashArtifact(db, await ownArtifact("alice"));
    expect(codeOf(() => createAccount(db, { name: "alice", role: "member" }))).toBe("owns_data");
  });
});

describe("passwords", () => {
  test("a password is 10 to 1024 characters", async () => {
    createAccount(db, { name: "alice", role: "member" });
    expect(await rejectionOf(setPassword(db, "alice", "short"))).toBe("weak_password");
    expect(await rejectionOf(setPassword(db, "alice", "x".repeat(9)))).toBe("weak_password");
    expect(await rejectionOf(setPassword(db, "alice", "x".repeat(1025)))).toBe("weak_password");
    expect(getAccount(db, "alice")!.hasPassword).toBe(false);
    await setPassword(db, "alice", "x".repeat(10));
    await setPassword(db, "alice", "x".repeat(1024));
    expect(getAccount(db, "alice")!.hasPassword).toBe(true);
  });

  test("setPassword on an unknown name is not_found", async () => {
    expect(await rejectionOf(setPassword(db, "nobody", PASSWORD))).toBe("not_found");
  });

  test("the hash is argon2id and the password is not stored", async () => {
    createAccount(db, { name: "alice", role: "member" });
    await setPassword(db, "alice", PASSWORD);
    const row = db.query("SELECT password_hash FROM accounts WHERE name = 'alice'").get() as { password_hash: string };
    expect(row.password_hash).toStartWith("$argon2id$");
    expect(row.password_hash).not.toContain(PASSWORD);
  });

  test("checkPassword: right, wrong, unknown, disabled, no password", async () => {
    createAccount(db, { name: "alice", role: "member" });
    createAccount(db, { name: "bob", role: "admin" });
    createAccount(db, { name: "carol", role: "member" });
    await setPassword(db, "alice", PASSWORD);
    await setPassword(db, "bob", PASSWORD);
    expect((await checkPassword(db, "alice", PASSWORD))?.name).toBe("alice");
    expect((await checkPassword(db, "Alice", PASSWORD))?.name).toBe("alice");
    expect(await checkPassword(db, "alice", "wrong password!")).toBeNull();
    expect(await checkPassword(db, "nobody", PASSWORD)).toBeNull();
    expect(await checkPassword(db, "carol", PASSWORD)).toBeNull();
    expect(await checkPassword(db, "a b", PASSWORD)).toBeNull();
    updateAccount(db, "alice", { disabled: true });
    expect(await checkPassword(db, "alice", PASSWORD)).toBeNull();
  });

  test("a password longer than the limit never matches, even as the prefix of a real one", async () => {
    createAccount(db, { name: "alice", role: "member" });
    const real = "x".repeat(1024);
    await setPassword(db, "alice", real);
    expect(await checkPassword(db, "alice", real + "y")).toBeNull();
    expect((await checkPassword(db, "alice", real))?.name).toBe("alice");
  });

  test("an unknown, disabled or password-less name costs real argon2 work, like a wrong password", async () => {
    createAccount(db, { name: "alice", role: "member" });
    createAccount(db, { name: "bob", role: "member" });
    createAccount(db, { name: "carol", role: "member" });
    await setPassword(db, "bob", PASSWORD);
    await setPassword(db, "carol", PASSWORD);
    updateAccount(db, "bob", { disabled: true });
    await checkPassword(db, "nobody", PASSWORD); // makes the dummy hash, outside the timing below
    const timed = async (name: string, password: string): Promise<number> => {
      const start = performance.now();
      await checkPassword(db, name, password);
      return performance.now() - start;
    };
    const wrong = Math.min(await timed("carol", "a wrong password"), await timed("carol", "another wrong one"));
    // Bun returns at once for an empty password, so a fast path shows as a tiny fraction of `wrong`.
    for (const [name, password] of [["nobody", PASSWORD], ["alice", PASSWORD], ["bob", PASSWORD], ["carol", "x".repeat(2000)], ["nobody", ""]] as const) {
      expect(await timed(name, password)).toBeGreaterThan(wrong * 0.3);
    }
  });

  test("what is verified is never empty", async () => {
    createAccount(db, { name: "alice", role: "member" });
    const verify = spyOn(Bun.password, "verify");
    try {
      await checkPassword(db, "nobody", "");
      await checkPassword(db, "alice", "");
      await checkPassword(db, "nobody", PASSWORD);
      expect(verify).toHaveBeenCalledTimes(3);
      for (const call of verify.mock.calls) expect(call[0]).not.toBe("");
    } finally {
      verify.mockRestore();
    }
  });

  test("the length rule counts characters, and a huge body is refused without counting", async () => {
    createAccount(db, { name: "alice", role: "member" });
    await setPassword(db, "alice", "\u{1F600}".repeat(10)); // 10 characters, 20 UTF-16 units
    await setPassword(db, "alice", "\u{1F600}".repeat(1024));
    expect(await rejectionOf(setPassword(db, "alice", "\u{1F600}".repeat(1025)))).toBe("weak_password");
    expect(await rejectionOf(setPassword(db, "alice", "x".repeat(5_000_000)))).toBe("weak_password");
    expect((await checkPassword(db, "alice", "\u{1F600}".repeat(1024)))?.name).toBe("alice");
  });
});

describe("roles, disabling and the last admin", () => {
  test("anyAdmin counts enabled admins", () => {
    expect(anyAdmin(db)).toBe(false);
    createAccount(db, { name: "alice", role: "member" });
    expect(anyAdmin(db)).toBe(false);
    createAccount(db, { name: "bob", role: "admin" });
    expect(anyAdmin(db)).toBe(true);
  });

  test("the last enabled admin cannot be disabled or demoted", () => {
    createAccount(db, { name: "bob", role: "admin" });
    expect(codeOf(() => updateAccount(db, "bob", { disabled: true }))).toBe("last_admin");
    expect(codeOf(() => updateAccount(db, "bob", { role: "member" }))).toBe("last_admin");
    expect(getAccount(db, "bob")).toMatchObject({ role: "admin", disabled: false });
  });

  test("with a second admin the first can go, and a disabled admin does not count", () => {
    createAccount(db, { name: "bob", role: "admin" });
    createAccount(db, { name: "carol", role: "admin" });
    expect(updateAccount(db, "bob", { disabled: true }).disabled).toBe(true);
    expect(codeOf(() => updateAccount(db, "carol", { role: "member" }))).toBe("last_admin");
    expect(updateAccount(db, "bob", { disabled: false }).disabled).toBe(false);
    expect(updateAccount(db, "carol", { role: "member" }).role).toBe("member");
  });

  test("an update changes only what it names, and display name, email and groups go to people", () => {
    createAccount(db, { name: "alice", displayName: "Alice A", email: "alice@example.org", role: "member" });
    expect(updateAccount(db, "alice", { displayName: "Alice B", groups: ["staff"] })).toMatchObject({
      displayName: "Alice B", email: "alice@example.org", groups: ["staff"], role: "member",
    });
    expect(getPerson(db, "alice")).toEqual({ name: "alice", displayName: "Alice B", email: "alice@example.org", groups: ["staff"] });
    expect(updateAccount(db, "alice", { email: null }).email).toBeNull();
    expect(codeOf(() => updateAccount(db, "alice", { groups: ["Bad Group"] }))).toBe("invalid_name");
  });

  test("updating an unknown account is not_found", () => {
    expect(codeOf(() => updateAccount(db, "nobody", { disabled: true }))).toBe("not_found");
  });
});

describe("one-time links", () => {
  const stored = () => db.query("SELECT hash, kind, name, expires_at FROM account_links").all() as
    { hash: string; kind: string; name: string | null; expires_at: string | null }[];

  test("an invite redeems once", () => {
    createAccount(db, { name: "alice", role: "member" });
    const token = issueLink(db, "invite", "alice", NOW);
    expect(redeemLink(db, token, "invite", later(1000))).toEqual({ name: "alice" });
    expect(redeemLink(db, token, "invite", later(2000))).toBeNull();
  });

  test("only the SHA-256 of the token is stored", () => {
    createAccount(db, { name: "alice", role: "member" });
    const token = issueLink(db, "invite", "alice", NOW);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = stored();
    expect(row!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.hash).not.toContain(token);
    expect(row!.hash).toBe(new Bun.CryptoHasher("sha256").update(token).digest("hex"));
  });

  test("invite and reset links live 7 days", () => {
    createAccount(db, { name: "alice", role: "member" });
    const fresh = issueLink(db, "invite", "alice", NOW);
    expect(redeemLink(db, fresh, "invite", later(7 * DAY - 1))).toEqual({ name: "alice" });
    const old = issueLink(db, "invite", "alice", NOW);
    expect(redeemLink(db, old, "invite", later(8 * DAY))).toBeNull();
    const reset = issueLink(db, "reset", "alice", NOW);
    expect(redeemLink(db, reset, "reset", later(7 * DAY))).toBeNull();
  });

  test("a link redeems only as its own kind", () => {
    createAccount(db, { name: "alice", role: "member" });
    const token = issueLink(db, "invite", "alice", NOW);
    expect(redeemLink(db, token, "reset", NOW)).toBeNull();
    expect(redeemLink(db, token, "invite", NOW)).toEqual({ name: "alice" });
  });

  test("a new invite or reset voids that user's older ones, and nobody else's", () => {
    createAccount(db, { name: "alice", role: "member" });
    createAccount(db, { name: "bob", role: "member" });
    const invite = issueLink(db, "invite", "alice", NOW);
    const bobs = issueLink(db, "invite", "bob", NOW);
    const reset = issueLink(db, "reset", "alice", NOW);
    expect(redeemLink(db, invite, "invite", NOW)).toBeNull();
    const newer = issueLink(db, "reset", "alice", NOW);
    expect(redeemLink(db, reset, "reset", NOW)).toBeNull();
    expect(redeemLink(db, newer, "reset", NOW)).toEqual({ name: "alice" });
    expect(redeemLink(db, bobs, "invite", NOW)).toEqual({ name: "bob" });
  });

  test("a link for an unknown account is not_found; kinds and names must agree", () => {
    expect(codeOf(() => issueLink(db, "invite", "nobody", NOW))).toBe("not_found");
    createAccount(db, { name: "alice", role: "member" });
    expect(() => issueLink(db, "invite", null, NOW)).toThrow();
    expect(() => issueLink(db, "setup", "alice", NOW)).toThrow();
  });

  test("the setup link has no name and no expiry, and dies once any admin exists", () => {
    const token = issueLink(db, "setup", null, NOW);
    expect(stored()[0]).toMatchObject({ kind: "setup", name: null, expires_at: null });
    expect(redeemLink(db, token, "setup", later(365 * DAY))).toEqual({ name: null });
    expect(redeemLink(db, token, "setup", NOW)).toBeNull();

    const second = issueLink(db, "setup", null, NOW);
    createAccount(db, { name: "bob", role: "admin" });
    expect(redeemLink(db, second, "setup", NOW)).toBeNull();
  });

  test("expired links are cleared when the next one is issued", () => {
    createAccount(db, { name: "alice", role: "member" });
    createAccount(db, { name: "bob", role: "member" });
    issueLink(db, "invite", "alice", NOW);
    issueLink(db, "invite", "bob", later(8 * DAY));
    expect(stored().map((r) => r.name)).toEqual(["bob"]);
  });

  test("garbage redeems to null", () => {
    expect(redeemLink(db, "", "invite", NOW)).toBeNull();
    expect(redeemLink(db, "nope", "setup", NOW)).toBeNull();
  });
});
