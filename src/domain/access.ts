// Domain rule: what a viewer may do with an artifact. Owns the grants table and the level order.
import type { Database } from "bun:sqlite";
import { NotFoundError, bumpAccessEpoch, getArtifact, reassignOwner } from "./artifacts";
import { emitChange } from "./changes";
import type { Viewer } from "./identity";
import { NAME } from "./tokens";

export const LEVELS = ["view", "comment", "interact", "admin", "owner"] as const; // lowest first
export type Level = (typeof LEVELS)[number];
export type GrantLevel = Exclude<Level, "owner">;
export type Grant = { principal: string; level: GrantLevel };

// user:<name> | group:<name> | everyone, where <name> is the shared user-name shape.
const NAME_BODY = NAME.source.replace(/^\^|\$$/g, "");
const PRINCIPAL = new RegExp(`^(user:${NAME_BODY}|group:${NAME_BODY}|everyone)$`);
export const GRANT_LEVELS: readonly GrantLevel[] = LEVELS.filter((l): l is GrantLevel => l !== "owner");

export class GrantError extends Error {
  constructor(message: string, readonly code: "bad_grant" | "unknown_person" = "bad_grant") {
    super(message);
    this.name = "GrantError";
  }
}

const rank = (level: Level): number => LEVELS.indexOf(level);

export function atLeast(have: Level | null, need: Level): boolean {
  return have !== null && rank(have) >= rank(need);
}

// The level each named action on an artifact needs, by the names `user.can` takes: the
// routes that perform the action enforce it, and `user.can` reports it, from this one table.
export const ACTION_LEVELS = {
  "files.write": "admin", // publish a version
  "assets.write": "admin", // upload or delete an asset
  "people.add": "owner", // change who it is shared with
  "comments.read": "comment", // see its comment threads at all
  "comments.write": "comment", // start, reply, resolve, reopen, leave for an agent
  "comments.moderate": "admin", // delete anyone's thread or comment
} as const satisfies Record<string, Level>;
export type Action = keyof typeof ACTION_LEVELS;

// The user whose rights apply: an agent has exactly the rights of the user it acts for. Groups come
// only from the gateway on each request, so an agent carries none.
function subject(viewer: Viewer): { name: string; groups: string[] } {
  return viewer.kind === "user" ? viewer : { name: viewer.actsFor, groups: [] };
}

// The user an agent acts for, or the user themself: the name that owns artifacts and pins.
export function actingUser(viewer: Viewer): string {
  return subject(viewer).name;
}

function principalsOf(viewer: Viewer): string[] {
  const { name, groups } = subject(viewer);
  return [`user:${name}`, ...groups.map((g) => `group:${g}`), "everyone"];
}

// Null when the viewer has no access, the artifact does not exist, or it is in the trash.
export function levelFor(db: Database, viewer: Viewer, artifactId: string): Level | null {
  const artifact = getArtifact(db, artifactId);
  if (!artifact || artifact.deletedAt !== null) return null;
  if (artifact.owner === subject(viewer).name) return "owner";
  const rows = db
    .query("SELECT level FROM grants WHERE artifact_id = ? AND principal IN (SELECT value FROM json_each(?))")
    .all(artifactId, JSON.stringify(principalsOf(viewer))) as { level: Level }[];
  let best: Level | null = null;
  for (const { level } of rows) if (best === null || rank(level) > rank(best)) best = level;
  return best;
}

// The owner regardless of trash state, for owner-only actions such as restore. Null when no such artifact.
export function ownerOf(db: Database, artifactId: string): string | null {
  return getArtifact(db, artifactId)?.owner ?? null;
}

// `kept` are the principals the artifact is shared with now: a user already shared with stays
// shareable even when `isPerson` no longer knows them (an instance that moved to built-in accounts).
function checkGrants(owner: string, grants: Grant[], isPerson: (name: string) => boolean, kept: Set<string>): void {
  const seen = new Set<string>();
  for (const { principal, level } of grants) {
    if (typeof principal !== "string" || !PRINCIPAL.test(principal)) {
      throw new GrantError(`principal must match ${PRINCIPAL.source}, got ${JSON.stringify(principal)}`);
    }
    if (!(GRANT_LEVELS as readonly string[]).includes(level)) {
      throw new GrantError(`level must be one of ${GRANT_LEVELS.join(", ")}, got ${JSON.stringify(level)}`);
    }
    if (principal === `user:${owner}`) throw new GrantError(`${principal} owns this artifact and needs no grant`);
    if (seen.has(principal)) throw new GrantError(`${principal} is listed twice`);
    if (principal.startsWith("user:") && !kept.has(principal) && !isPerson(principal.slice("user:".length))) {
      throw new GrantError(`there is no one named "${principal.slice("user:".length)}" to share with`, "unknown_person");
    }
    seen.add(principal);
  }
}

// Replaces the artifact's whole grant set, or changes nothing if any grant is refused. `isPerson` says
// whether a user name may be shared with (accounts.ts `personExists`, for the instance's sign-in mode):
// it is passed in, so this module reads neither the accounts nor the mode.
export function setGrants(db: Database, artifactId: string, grants: Grant[], isPerson: (name: string) => boolean): void {
  db.transaction(() => {
    const artifact = getArtifact(db, artifactId);
    if (!artifact || artifact.deletedAt !== null) throw new NotFoundError(artifactId);
    checkGrants(artifact.owner, grants, isPerson, new Set(listGrants(db, artifactId).map((g) => g.principal)));
    db.query("DELETE FROM grants WHERE artifact_id = ?").run(artifactId);
    const insert = db.query("INSERT INTO grants (artifact_id, principal, level) VALUES (?, ?, ?)");
    for (const { principal, level } of grants) insert.run(artifactId, principal, level);
    bumpAccessEpoch(db, artifactId);
  })();
  emitChange(artifactId, { type: "access" });
}

// Moves everything `from` owns to `to`, for work a person left behind; returns how many artifacts
// moved. `to` must be a person (isPerson: accounts.ts personExists, for the instance's mode). A grant
// to `to` on a moved artifact goes, since an owner holds none; every other grant stays. Ownership is
// the only way in: an instance admin opens no one else's artifacts, so this is how their work changes hands.
export function transferArtifacts(db: Database, from: string, to: string, isPerson: (name: string) => boolean): number {
  if (from === to) throw new Error(`"${from}" already owns their artifacts`);
  if (!isPerson(to)) throw new Error(`there is no one named ${JSON.stringify(to)} to receive them`);
  const moved = db.transaction(() => {
    const ids = reassignOwner(db, from, to);
    const drop = db.query("DELETE FROM grants WHERE artifact_id = ? AND principal = ?");
    for (const id of ids) drop.run(id, `user:${to}`);
    return ids;
  }).immediate();
  for (const id of moved) emitChange(id, { type: "access" });
  return moved.length;
}

// How many grants name the user. Grants to groups and to everyone do not name a person.
export function countGrantsToUser(db: Database, user: string): number {
  return (db.query("SELECT count(*) AS n FROM grants WHERE principal = ?").get(`user:${user}`) as { n: number }).n;
}

// Ids of every non-trashed artifact the viewer owns or holds any grant on.
export function visibleIds(db: Database, viewer: Viewer): string[] {
  const rows = db
    .query(
      `SELECT id FROM artifacts WHERE deleted_at IS NULL AND (owner = ? OR id IN (
         SELECT artifact_id FROM grants WHERE principal IN (SELECT value FROM json_each(?))))`,
    )
    .all(subject(viewer).name, JSON.stringify(principalsOf(viewer))) as { id: string }[];
  return rows.map((r) => r.id);
}

// Ids of every non-trashed artifact the viewer owns (an agent owns what the user it acts for owns).
export function ownedIds(db: Database, viewer: Viewer): string[] {
  const rows = db.query("SELECT id FROM artifacts WHERE deleted_at IS NULL AND owner = ?").all(actingUser(viewer)) as { id: string }[];
  return rows.map((r) => r.id);
}

// The artifact's grant set, in a stable order. The caller has already established the viewer may see it.
export function listGrants(db: Database, artifactId: string): Grant[] {
  return db.query("SELECT principal, level FROM grants WHERE artifact_id = ? ORDER BY principal").all(artifactId) as Grant[];
}
