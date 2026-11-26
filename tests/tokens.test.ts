import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DuplicateTokenError, InvalidNameError,
  checkToken, createAgentToken, listAgentTokens, listAgentTokensFor, revokeAgentToken,
} from "../src/domain/tokens";
import { openDb } from "../src/store/db";

let dir: string;
let db: Database;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-tokens-"));
  db = openDb(dir);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

describe("agent tokens", () => {
  test("token round trip", () => {
    const token = createAgentToken(db, "claude-code", "dave");
    expect(token).toMatch(/^folio_[A-Za-z0-9_-]{43}$/);
    expect(checkToken(db, token)).toEqual({ name: "claude-code", actsFor: "dave" });
    const [row] = listAgentTokens(db);
    expect(row).toMatchObject({ name: "claude-code", actsFor: "dave" });
    expect(row!.lastUsedAt).not.toBeNull();
  });

  test("unknown and malformed tokens are rejected", () => {
    const token = createAgentToken(db, "a", "dave");
    expect(checkToken(db, token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"))).toBeNull();
    expect(checkToken(db, token.slice("folio_".length))).toBeNull();
    expect(checkToken(db, "")).toBeNull();
    expect(listAgentTokens(db)[0]!.lastUsedAt).toBeNull();
  });

  test("stored hashed", () => {
    const token = createAgentToken(db, "a", "dave");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    for (const file of ["folio.db", "folio.db-wal"]) {
      const path = join(dir, file);
      if (existsSync(path)) expect(readFileSync(path).includes(token)).toBe(false);
    }
    const { hash } = db.query("SELECT hash FROM agent_tokens WHERE name = 'a'").get() as { hash: string };
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(token);
  });

  test("revoked token rejected", () => {
    const token = createAgentToken(db, "a", "dave");
    expect(revokeAgentToken(db, "a")).toBe(true);
    expect(checkToken(db, token)).toBeNull();
    expect(revokeAgentToken(db, "a")).toBe(false);
    expect(listAgentTokens(db)).toEqual([]);
  });

  test("duplicate name refused", () => {
    const first = createAgentToken(db, "a", "dave");
    expect(() => createAgentToken(db, "a", "dave")).toThrow(DuplicateTokenError);
    expect(checkToken(db, first)).not.toBeNull();
  });

  test("bad names refused", () => {
    for (const bad of ["", "Upper", "-lead", "has space", "a/b", "x".repeat(65)]) {
      expect(() => createAgentToken(db, bad, "dave")).toThrow(InvalidNameError);
      expect(() => createAgentToken(db, "ok", bad)).toThrow(InvalidNameError);
    }
    expect(listAgentTokens(db)).toEqual([]);
    createAgentToken(db, "x".repeat(64), "dave");
  });
});

describe("a token name is never reused", () => {
  test("a revoked token stops working and keeps its name: no one can make it again", () => {
    const token = createAgentToken(db, "cli", "alice");
    expect(revokeAgentToken(db, "cli")).toBe(true);
    expect(checkToken(db, token)).toBeNull();
    expect(() => createAgentToken(db, "cli", "bob")).toThrow(DuplicateTokenError);
    expect(() => createAgentToken(db, "cli", "alice")).toThrow(/never reused/);
    expect(listAgentTokens(db)).toEqual([]);
    expect(revokeAgentToken(db, "cli")).toBe(false); // already revoked
  });

  test("a person's own live tokens are listed for them alone", () => {
    createAgentToken(db, "alices-cli", "alice");
    createAgentToken(db, "alices-old", "alice");
    createAgentToken(db, "bobs-cli", "bob");
    revokeAgentToken(db, "alices-old");
    expect(listAgentTokensFor(db, "alice").map((t) => t.name)).toEqual(["alices-cli"]);
    expect(listAgentTokensFor(db, "bob").map((t) => t.name)).toEqual(["bobs-cli"]);
    expect(listAgentTokensFor(db, "carol")).toEqual([]);
  });

  test("revoking as a person reaches only their own tokens", () => {
    const token = createAgentToken(db, "alices-cli", "alice");
    expect(revokeAgentToken(db, "alices-cli", "bob")).toBe(false);
    expect(checkToken(db, token)).not.toBeNull();
    expect(revokeAgentToken(db, "alices-cli", "alice")).toBe(true);
    expect(checkToken(db, token)).toBeNull();
  });
});
