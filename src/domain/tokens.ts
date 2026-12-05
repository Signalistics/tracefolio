// Domain rule: agent tokens. A token is a bearer secret handed out once; only its SHA-256 is stored.
// A name is never reused: a revoked token keeps its row (revoked_at set), so no one can later make a
// token of that name and be taken for the agent the name used to mean.
import type { Database } from "bun:sqlite";
import { randomToken, sha256Hex } from "./secrets";

const PREFIX = "folio_";
// The one shape for user names (token names, the user a token acts for, the gateway's Remote-User
// and group names): lowercase, URL- and shell-safe.
export const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
// The same shape in words, for a person to read: change the two together.
export const NAME_IN_WORDS = "1 to 64 characters: lowercase letters a to z, digits, dots, underscores and hyphens, starting with a letter or a digit";

export class InvalidNameError extends Error {
  readonly code = "invalid_name";
  constructor(what: string, value: string) {
    super(`${what} must match ${NAME.source}, got ${JSON.stringify(value)}`);
    this.name = "InvalidNameError";
  }
}

export class DuplicateTokenError extends Error {
  readonly code = "duplicate_token";
  constructor(readonly tokenName: string) {
    super(`the token name "${tokenName}" is taken: a token name is never reused, even after a revoke`);
    this.name = "DuplicateTokenError";
  }
}

export type AgentToken = { name: string; actsFor: string; createdAt: string; lastUsedAt: string | null };

// Returns the raw token. This is the only time it exists outside the caller's hands. A name already
// used, revoked or not, is refused.
export function createAgentToken(db: Database, name: string, actsFor: string): string {
  if (!NAME.test(name)) throw new InvalidNameError("token name", name);
  if (!NAME.test(actsFor)) throw new InvalidNameError("acts-for user", actsFor);
  const token = PREFIX + randomToken();
  try {
    db.query("INSERT INTO agent_tokens (name, hash, acts_for, created_at) VALUES (?, ?, ?, ?)").run(
      name, sha256Hex(token), actsFor, new Date().toISOString(),
    );
  } catch (err) {
    if (db.query("SELECT 1 FROM agent_tokens WHERE name = ?").get(name)) throw new DuplicateTokenError(name);
    throw err;
  }
  return token;
}

// Looks the token up by its hash, so no raw-token string comparison happens here. A revoked token is
// no token.
export function checkToken(db: Database, token: string): { name: string; actsFor: string } | null {
  if (!token.startsWith(PREFIX)) return null;
  const row = db.query("SELECT name, acts_for FROM agent_tokens WHERE hash = ? AND revoked_at IS NULL").get(sha256Hex(token)) as
    | { name: string; acts_for: string }
    | null;
  if (!row) return null;
  db.query("UPDATE agent_tokens SET last_used_at = ? WHERE name = ?").run(new Date().toISOString(), row.name);
  return { name: row.name, actsFor: row.acts_for };
}

// How many live agent tokens act for the user.
export function countTokensActingFor(db: Database, user: string): number {
  return (db.query("SELECT count(*) AS n FROM agent_tokens WHERE acts_for = ? AND revoked_at IS NULL").get(user) as { n: number }).n;
}

// True when a live token was revoked; false when no live token has that name or, with `actsFor`, when
// it acts for someone else (a person revokes only their own, and is not told whether another exists).
// The row stays, so the name is never reused.
export function revokeAgentToken(db: Database, name: string, actsFor?: string): boolean {
  return db.query("UPDATE agent_tokens SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL AND (?3 IS NULL OR acts_for = ?3)")
    .run(new Date().toISOString(), name, actsFor ?? null).changes > 0;
}

type TokenRow = { name: string; acts_for: string; created_at: string; last_used_at: string | null };
const tokenOf = (r: TokenRow): AgentToken => ({ name: r.name, actsFor: r.acts_for, createdAt: r.created_at, lastUsedAt: r.last_used_at });

// Every live token.
export function listAgentTokens(db: Database): AgentToken[] {
  return (db.query("SELECT name, acts_for, created_at, last_used_at FROM agent_tokens WHERE revoked_at IS NULL ORDER BY name").all() as TokenRow[]).map(tokenOf);
}

// The live tokens that act for one user.
export function listAgentTokensFor(db: Database, actsFor: string): AgentToken[] {
  const sql = "SELECT name, acts_for, created_at, last_used_at FROM agent_tokens WHERE acts_for = ? AND revoked_at IS NULL ORDER BY name";
  return (db.query(sql).all(actsFor) as TokenRow[]).map(tokenOf);
}
