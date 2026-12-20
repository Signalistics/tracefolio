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

function higher(a: Level | null, b: Level | null): Level | null {
  if (a === null) return b;
  if (b === null) return a;
  return rank(b) > rank(a) ? b : a;
}

// Walks up parent_id links (cycle-safe, bounded to 32 levels), returning [collectionId, parent, ...].
export function collectionAncestorIds(db: Database, collectionId: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  let cur: string | null = collectionId;
  while (cur !== null && !seen.has(cur) && out.length < 32) {
    seen.add(cur);
    const row = db.query("SELECT parent_id FROM collections WHERE id = ?").get(cur) as { parent_id: string | null } | null;
    if (!row) break;
    out.push(cur);
    cur = row.parent_id;
  }
  return out;
}

// Returns collectionId and all descendant collection ids (cycle-safe, bounded).
export function collectionSubtreeIds(db: Database, collectionId: string): string[] {
  const rows = db
    .query(
      `WITH RECURSIVE tree(id, depth) AS (
         SELECT id, 0 FROM collections WHERE id = ?
         UNION ALL
         SELECT c.id, t.depth + 1 FROM collections c JOIN tree t ON c.parent_id = t.id WHERE t.depth < 32
       )
       SELECT DISTINCT id FROM tree`,
    )
    .all(collectionId) as { id: string }[];
  return rows.map((r) => r.id);
}

// Null when the viewer has no access, the artifact does not exist, or it is in the trash.
// Access is the highest of direct grants and any grant inherited from the artifact's collection
// or its ancestor collections (a collection's owner gets Editor/`admin` access on another person's artifact inside it).
export function levelFor(db: Database, viewer: Viewer, artifactId: string): Level | null {
  const artifact = getArtifact(db, artifactId);
  if (!artifact || artifact.deletedAt !== null) return null;
  const user = subject(viewer).name;
  if (artifact.owner === user) return "owner";
  const principals = JSON.stringify(principalsOf(viewer));
  const rows = db
    .query("SELECT level FROM grants WHERE artifact_id = ? AND principal IN (SELECT value FROM json_each(?))")
    .all(artifactId, principals) as { level: Level }[];
  let best: Level | null = null;
  for (const { level } of rows) best = higher(best, level);
  if (artifact.collectionId !== null) {
    const chain = collectionAncestorIds(db, artifact.collectionId);
    for (const colId of chain) {
      const col = db.query("SELECT owner FROM collections WHERE id = ?").get(colId) as { owner: string } | null;
      if (!col) continue;
      if (col.owner === user) {
        best = higher(best, "admin");
      } else {
        const colRows = db
          .query("SELECT level FROM collection_grants WHERE collection_id = ? AND principal IN (SELECT value FROM json_each(?))")
          .all(colId, principals) as { level: Level }[];
        for (const { level } of colRows) best = higher(best, level);
      }
    }
  }
  return best;
}

// Null when the viewer has no access or the collection does not exist.
// Inherits grants from ancestor collections.
export function collectionLevelFor(db: Database, viewer: Viewer, collectionId: string): Level | null {
  const col = db.query("SELECT owner FROM collections WHERE id = ?").get(collectionId) as { owner: string } | null;
  if (!col) return null;
  const user = subject(viewer).name;
  if (col.owner === user) return "owner";
  const chain = collectionAncestorIds(db, collectionId);
  const principals = JSON.stringify(principalsOf(viewer));
  let best: Level | null = null;
  for (const colId of chain) {
    const ancestor = db.query("SELECT owner FROM collections WHERE id = ?").get(colId) as { owner: string } | null;
    if (!ancestor) continue;
    if (ancestor.owner === user) {
      best = higher(best, "admin");
    } else {
      const rows = db
        .query("SELECT level FROM collection_grants WHERE collection_id = ? AND principal IN (SELECT value FROM json_each(?))")
        .all(colId, principals) as { level: Level }[];
      for (const { level } of rows) best = higher(best, level);
    }
  }
  return best;
}

// The owner regardless of trash state, for owner-only actions such as restore. Null when no such artifact.
export function ownerOf(db: Database, artifactId: string): string | null {
  return getArtifact(db, artifactId)?.owner ?? null;
}

// `kept` are the principals the artifact is shared with now: a user already shared with stays
// shareable even when `isPerson` no longer knows them (an instance that moved to built-in accounts).
function checkGrants(owner: string, grants: Grant[], isPerson: (name: string) => boolean, kept: Set<string>, what = "artifact"): void {
  const seen = new Set<string>();
  for (const { principal, level } of grants) {
    if (typeof principal !== "string" || !PRINCIPAL.test(principal)) {
      throw new GrantError(`principal must match ${PRINCIPAL.source}, got ${JSON.stringify(principal)}`);
    }
    if (!(GRANT_LEVELS as readonly string[]).includes(level)) {
      throw new GrantError(`level must be one of ${GRANT_LEVELS.join(", ")}, got ${JSON.stringify(level)}`);
    }
    if (principal === `user:${owner}`) throw new GrantError(`${principal} owns this ${what} and needs no grant`);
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

// Replaces a collection's whole grant set and advances the access epoch of every artifact inside it,
// so existing view links and open streams immediately reflect the new inherited permissions.
export function setCollectionGrants(db: Database, collectionId: string, grants: Grant[], isPerson: (name: string) => boolean): void {
  const affected = db.transaction(() => {
    const col = db.query("SELECT owner FROM collections WHERE id = ?").get(collectionId) as { owner: string } | null;
    if (!col) throw new NotFoundError(collectionId);
    checkGrants(col.owner, grants, isPerson, new Set(listCollectionGrants(db, collectionId).map((g) => g.principal)), "collection");
    db.query("DELETE FROM collection_grants WHERE collection_id = ?").run(collectionId);
    const insert = db.query("INSERT INTO collection_grants (collection_id, principal, level) VALUES (?, ?, ?)");
    for (const { principal, level } of grants) insert.run(collectionId, principal, level);
    const subtree = collectionSubtreeIds(db, collectionId);
    const rows = db
      .query("UPDATE artifacts SET access_epoch = access_epoch + 1 WHERE collection_id IN (SELECT value FROM json_each(?)) RETURNING id")
      .all(JSON.stringify(subtree)) as { id: string }[];
    return rows.map((r) => r.id);
  }).immediate();
  for (const id of affected) emitChange(id, { type: "access" });
}

// Moves everything `from` owns to `to`, for work a person left behind; returns how many artifacts
// moved. `to` must be a person (isPerson: accounts.ts personExists, for the instance's mode). A grant
// to `to` on a moved artifact or collection goes, since an owner holds none; every other grant stays.
// Ownership is the only way in: an instance admin opens no one else's artifacts, so this is how their work changes hands.
export function transferArtifacts(db: Database, from: string, to: string, isPerson: (name: string) => boolean): number {
  if (from === to) throw new Error(`"${from}" already owns their artifacts`);
  if (!isPerson(to)) throw new Error(`there is no one named ${JSON.stringify(to)} to receive them`);
  const { moved, affected } = db.transaction(() => {
    const ids = reassignOwner(db, from, to);
    const drop = db.query("DELETE FROM grants WHERE artifact_id = ? AND principal = ?");
    for (const id of ids) drop.run(id, `user:${to}`);
    const colRows = db.query("UPDATE collections SET owner = ? WHERE owner = ? RETURNING id").all(to, from) as { id: string }[];
    const colIds = colRows.map((r) => r.id);
    const dropCol = db.query("DELETE FROM collection_grants WHERE collection_id = ? AND principal = ?");
    const affectedSet = new Set<string>(ids);
    for (const colId of colIds) {
      dropCol.run(colId, `user:${to}`);
      const bumped = db.query("UPDATE artifacts SET access_epoch = access_epoch + 1 WHERE collection_id = ? RETURNING id").all(colId) as { id: string }[];
      for (const r of bumped) affectedSet.add(r.id);
    }
    return { moved: ids, affected: [...affectedSet] };
  }).immediate();
  for (const id of affected) emitChange(id, { type: "access" });
  return moved.length;
}

// How many grants (artifact or collection) name the user. Grants to groups and to everyone do not name a person.
export function countGrantsToUser(db: Database, user: string): number {
  const principal = `user:${user}`;
  const a = (db.query("SELECT count(*) AS n FROM grants WHERE principal = ?").get(principal) as { n: number }).n;
  const c = (db.query("SELECT count(*) AS n FROM collection_grants WHERE principal = ?").get(principal) as { n: number }).n;
  return a + c;
}

export function countCollectionsOwnedBy(db: Database, owner: string): number {
  return (db.query("SELECT count(*) AS n FROM collections WHERE owner = ?").get(owner) as { n: number }).n;
}

// Ids of every non-trashed artifact the viewer owns, holds a direct grant on, or reaches via a collection (including nested sub-collections).
export function visibleIds(db: Database, viewer: Viewer): string[] {
  const user = subject(viewer).name;
  const principals = JSON.stringify(principalsOf(viewer));
  const colIds = JSON.stringify(visibleCollectionIds(db, viewer));
  const rows = db
    .query(
      `SELECT id FROM artifacts WHERE deleted_at IS NULL AND (
         owner = ?
         OR id IN (SELECT artifact_id FROM grants WHERE principal IN (SELECT value FROM json_each(?)))
         OR collection_id IN (SELECT value FROM json_each(?))
       )`,
    )
    .all(user, principals, colIds) as { id: string }[];
  return rows.map((r) => r.id);
}

// Ids of every non-trashed artifact the viewer owns (an agent owns what the user it acts for owns).
export function ownedIds(db: Database, viewer: Viewer): string[] {
  const rows = db.query("SELECT id FROM artifacts WHERE deleted_at IS NULL AND owner = ?").all(actingUser(viewer)) as { id: string }[];
  return rows.map((r) => r.id);
}

// Ids of every collection the viewer owns, holds a direct grant on, or inherits via an ancestor collection.
export function visibleCollectionIds(db: Database, viewer: Viewer): string[] {
  const user = subject(viewer).name;
  const principals = JSON.stringify(principalsOf(viewer));
  const rows = db
    .query(
      `WITH RECURSIVE vis(id, depth) AS (
         SELECT id, 0 FROM collections WHERE owner = ?
         UNION
         SELECT collection_id, 0 FROM collection_grants WHERE principal IN (SELECT value FROM json_each(?))
         UNION
         SELECT c.id, v.depth + 1 FROM collections c JOIN vis v ON c.parent_id = v.id WHERE v.depth < 32
       )
       SELECT DISTINCT id FROM vis`,
    )
    .all(user, principals) as { id: string }[];
  return rows.map((r) => r.id);
}

// Ids of every collection the viewer owns.
export function ownedCollectionIds(db: Database, viewer: Viewer): string[] {
  const rows = db.query("SELECT id FROM collections WHERE owner = ?").all(actingUser(viewer)) as { id: string }[];
  return rows.map((r) => r.id);
}

// The artifact's grant set, in a stable order. The caller has already established the viewer may see it.
export function listGrants(db: Database, artifactId: string): Grant[] {
  return db.query("SELECT principal, level FROM grants WHERE artifact_id = ? ORDER BY principal").all(artifactId) as Grant[];
}

// The collection's grant set, in a stable order. The caller has already established the viewer may see it.
export function listCollectionGrants(db: Database, collectionId: string): Grant[] {
  return db.query("SELECT principal, level FROM collection_grants WHERE collection_id = ? ORDER BY principal").all(collectionId) as Grant[];
}
