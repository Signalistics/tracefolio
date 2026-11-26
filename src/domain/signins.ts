// Domain rule: built-in sign-in sessions. Owns the `signins` table. A session is a random cookie
// value handed to the browser once; only its SHA-256 is stored, and that hash is the session's id
// everywhere else (a session list, a live stream that must end with it). A session lasts 30 days from
// its last use. Who may sign in is not decided here: this module never reads accounts (they call it to
// end sessions), and identity.ts refuses a session whose account is disabled.
import type { Database } from "bun:sqlite";
import { emitPersonChange } from "./changes";
import { randomToken, sha256Hex } from "./secrets";

const DAY_MS = 24 * 60 * 60 * 1000;
const LIFETIME_MS = 30 * DAY_MS;
// Last use is written at most this often, so a busy session does not write on every request.
const TOUCH_MS = 60 * 60 * 1000;
// What is kept of what the browser said about itself, for a person reading their session list.
const MAX_AGENT = 512;
const MAX_ADDRESS = 128;

export type SessionInfo = { id: string; createdAt: string; lastUsedAt: string; agent: string; address: string; current: boolean };

// The session's id: the stored form of its cookie value.
export function sessionId(cookieValue: string): string {
  return sha256Hex(cookieValue);
}

// Always a new random value, never one the browser offered, so a cookie planted before sign-in is
// never the one that is signed in.
export function startSession(db: Database, name: string, now: Date, meta: { address: string; agent: string }): string {
  const cookie = randomToken();
  const at = now.toISOString();
  db.query("INSERT INTO signins (hash, name, created_at, last_used_at, address, agent) VALUES (?, ?, ?, ?, ?, ?)").run(
    sessionId(cookie), name, at, at, meta.address.slice(0, MAX_ADDRESS), meta.agent.slice(0, MAX_AGENT),
  );
  return cookie;
}

// The user the session is for, or null when it is unknown or 30 days have passed since its last use.
// A use moves the last use on, written at most hourly.
export function sessionUser(db: Database, cookieValue: string, now: Date): string | null {
  if (cookieValue === "") return null;
  const hash = sessionId(cookieValue);
  const row = db.query("SELECT name, last_used_at FROM signins WHERE hash = ?").get(hash) as { name: string; last_used_at: string } | null;
  if (row === null) return null;
  const idle = now.getTime() - Date.parse(row.last_used_at);
  if (!(idle < LIFETIME_MS)) return null; // written so an unreadable time is expired too
  if (idle >= TOUCH_MS) db.query("UPDATE signins SET last_used_at = ? WHERE hash = ?").run(now.toISOString(), hash);
  return row.name;
}

function announceEnded(hashes: { hash: string }[]): void {
  for (const { hash } of hashes) emitPersonChange({ type: "session-ended", session: hash });
}

export function endSession(db: Database, cookieValue: string): void {
  announceEnded(db.query("DELETE FROM signins WHERE hash = ? RETURNING hash").all(sessionId(cookieValue)) as { hash: string }[]);
}

// Ends every session of the person except the one whose id is `except` (the session that made a
// password change keeps going).
export function endSessionsOf(db: Database, name: string, except?: string): void {
  announceEnded(db.query("DELETE FROM signins WHERE name = ? AND hash IS NOT ? RETURNING hash").all(name, except ?? null) as { hash: string }[]);
}

// Ends one of the person's sessions by its id. False when they have no session of that id, which is
// also the answer for someone else's.
export function endSessionOf(db: Database, name: string, id: string): boolean {
  const ended = db.query("DELETE FROM signins WHERE hash = ? AND name = ? RETURNING hash").all(id, name) as { hash: string }[];
  announceEnded(ended);
  return ended.length > 0;
}

// The person's sessions, most recently used first; `current` marks the one whose id is `current`
// (the session asking).
export function listSessions(db: Database, name: string, current?: string): SessionInfo[] {
  const rows = db.query("SELECT hash, created_at, last_used_at, agent, address FROM signins WHERE name = ? ORDER BY last_used_at DESC").all(name) as
    { hash: string; created_at: string; last_used_at: string; agent: string; address: string }[];
  return rows.map((r) => ({
    id: r.hash, createdAt: r.created_at, lastUsedAt: r.last_used_at, agent: r.agent, address: r.address, current: r.hash === current,
  }));
}

// Removes the sessions past their lifetime; returns how many.
export function purgeSignins(db: Database, now: Date): number {
  return db.query("DELETE FROM signins WHERE last_used_at <= ?").run(new Date(now.getTime() - LIFETIME_MS).toISOString()).changes;
}
