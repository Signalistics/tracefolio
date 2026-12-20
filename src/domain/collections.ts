// Domain: collections (flat folders of artifacts) and artifact membership rules.
// Ownership and inherited access live in access.ts; this module owns collection CRUD,
// validation, folder-level listings, and safe assignment of artifacts to collections.
import type { Database } from "bun:sqlite";
import {
  actingUser, atLeast, collectionAncestorIds, collectionLevelFor, collectionSubtreeIds, levelFor, ownedCollectionIds, visibleCollectionIds, type Level,
} from "./access";
import { getArtifact } from "./artifacts";
import { emitChange } from "./changes";
import type { Viewer } from "./identity";
import { newId } from "./ids";
import type { Scope } from "./scopes";

export const COLLECTION_TITLE_MAX = 120;
export const COLLECTION_DESCRIPTION_MAX = 500;

export type CollectionErrorCode = "bad_request" | "not_found" | "forbidden";

export class CollectionError extends Error {
  constructor(readonly code: CollectionErrorCode, message: string) {
    super(message);
    this.name = "CollectionError";
  }
}

export type CollectionMeta = {
  id: string;
  owner: string;
  title: string;
  description: string | null;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CollectionRef = {
  id: string;
  title: string;
};

export type CollectionThumb = {
  artifactId: string;
  version: number;
};

export type CollectionSummary = CollectionMeta & {
  level: Level;
  canManage: boolean;
  canAdd: boolean;
  artifactCount: number;
  childCount: number;
  shared: boolean;
  breadcrumbs: CollectionRef[];
  previewThumbs: CollectionThumb[];
};

type CollectionRow = {
  id: string;
  owner: string;
  title: string;
  description: string | null;
  parent_id: string | null;
  created_at: string;
  updated_at: string;
};

function toMeta(row: CollectionRow): CollectionMeta {
  return {
    id: row.id,
    owner: row.owner,
    title: row.title,
    description: row.description,
    parentId: row.parent_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function checkTitle(raw: unknown): string {
  if (typeof raw !== "string") throw new CollectionError("bad_request", "title must be a string");
  const trimmed = raw.trim();
  if (trimmed === "") throw new CollectionError("bad_request", "title cannot be empty");
  if ([...trimmed].length > COLLECTION_TITLE_MAX) {
    throw new CollectionError("bad_request", `title is at most ${COLLECTION_TITLE_MAX} characters`);
  }
  return trimmed;
}

function checkDescription(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new CollectionError("bad_request", "description must be a string or null");
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if ([...trimmed].length > COLLECTION_DESCRIPTION_MAX) {
    throw new CollectionError("bad_request", `description is at most ${COLLECTION_DESCRIPTION_MAX} characters`);
  }
  return trimmed;
}

export function getCollection(db: Database, id: string): CollectionMeta | null {
  const row = db.query("SELECT * FROM collections WHERE id = ?").get(id) as CollectionRow | null;
  return row ? toMeta(row) : null;
}

export function createCollection(
  db: Database,
  viewer: Viewer,
  input: { title: unknown; description?: unknown; parentId?: unknown },
): CollectionMeta {
  const title = checkTitle(input.title);
  const description = checkDescription(input.description);
  let parentId: string | null = null;
  if (input.parentId !== undefined && input.parentId !== null && input.parentId !== "") {
    if (typeof input.parentId !== "string") throw new CollectionError("bad_request", "parentId must be a string or null");
    const parent = assertCanAddToCollection(db, viewer, input.parentId);
    parentId = parent.id;
  }
  const id = newId();
  const owner = actingUser(viewer);
  const now = new Date().toISOString();
  db.query(
    "INSERT INTO collections (id, owner, title, description, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, owner, title, description, parentId, now, now);
  return { id, owner, title, description, parentId, createdAt: now, updatedAt: now };
}

export function updateCollection(
  db: Database,
  viewer: Viewer,
  id: string,
  patch: { title?: unknown; description?: unknown; parentId?: unknown },
): CollectionMeta {
  const level = collectionLevelFor(db, viewer, id);
  if (level === null) throw new CollectionError("not_found", "not found");
  if (level !== "owner") throw new CollectionError("forbidden", "only the collection owner can edit it");
  if (patch.title === undefined && patch.description === undefined && patch.parentId === undefined) {
    throw new CollectionError("bad_request", "send title, description, and/or parentId");
  }
  const existing = getCollection(db, id);
  if (!existing) throw new CollectionError("not_found", "not found");
  const title = patch.title === undefined ? existing.title : checkTitle(patch.title);
  const description = patch.description === undefined ? existing.description : checkDescription(patch.description);
  let parentId = existing.parentId;
  if (patch.parentId !== undefined) {
    if (patch.parentId === null || patch.parentId === "") {
      parentId = null;
    } else {
      if (typeof patch.parentId !== "string") throw new CollectionError("bad_request", "parentId must be a string or null");
      if (patch.parentId === id) throw new CollectionError("bad_request", "a collection cannot be its own parent");
      assertCanAddToCollection(db, viewer, patch.parentId);
      const subtree = new Set(collectionSubtreeIds(db, id));
      if (subtree.has(patch.parentId)) {
        throw new CollectionError("bad_request", "a collection cannot be moved inside one of its own sub-collections");
      }
      parentId = patch.parentId;
    }
  }
  const now = new Date().toISOString();
  const parentChanged = parentId !== existing.parentId;
  db.transaction(() => {
    db.query("UPDATE collections SET title = ?, description = ?, parent_id = ?, updated_at = ? WHERE id = ?").run(
      title, description, parentId, now, id,
    );
    if (parentChanged) {
      const subtree = collectionSubtreeIds(db, id);
      db.query("UPDATE artifacts SET access_epoch = access_epoch + 1 WHERE collection_id IN (SELECT value FROM json_each(?))").run(
        JSON.stringify(subtree),
      );
    }
  }).immediate();
  return { ...existing, title, description, parentId, updatedAt: now };
}

// Deletes the collection while keeping all member artifacts intact (unfiled back to collection_id = NULL).
// Bumps access_epoch and emits access changes so viewers who only had inherited access lose it immediately.
export function deleteCollection(db: Database, viewer: Viewer, id: string): { unfiled: number } {
  const level = collectionLevelFor(db, viewer, id);
  if (level === null) throw new CollectionError("not_found", "not found");
  if (level !== "owner") throw new CollectionError("forbidden", "only the collection owner can delete it");
  const affected = db.transaction(() => {
    const col = db.query("SELECT id FROM collections WHERE id = ?").get(id);
    if (!col) throw new CollectionError("not_found", "not found");
    const subtree = collectionSubtreeIds(db, id);
    const rows = db
      .query("UPDATE artifacts SET access_epoch = access_epoch + 1 WHERE collection_id IN (SELECT value FROM json_each(?)) RETURNING id")
      .all(JSON.stringify(subtree)) as { id: string }[];
    const unfiledRows = db
      .query("UPDATE artifacts SET collection_id = NULL WHERE collection_id = ? RETURNING id")
      .all(id) as { id: string }[];
    db.query("DELETE FROM collections WHERE id = ?").run(id);
    return { affected: rows.map((r) => r.id), unfiled: unfiledRows.length };
  }).immediate();
  for (const artifactId of affected.affected) emitChange(artifactId, { type: "access" });
  return { unfiled: affected.unfiled };
}

// Verifies the viewer can place a new or owned artifact into `collectionId`.
// Invisible or missing collections answer `not_found`; collections where the viewer is below `admin` answer `forbidden`.
export function assertCanAddToCollection(db: Database, viewer: Viewer, collectionId: string): CollectionMeta {
  const level = collectionLevelFor(db, viewer, collectionId);
  if (level === null) throw new CollectionError("not_found", "collection not found");
  if (!atLeast(level, "admin")) {
    throw new CollectionError("forbidden", "you need Editor access on that collection to add artifacts to it");
  }
  const col = getCollection(db, collectionId);
  if (!col) throw new CollectionError("not_found", "collection not found");
  return col;
}

// Moves an artifact into `collectionId`, or removes it from its current collection (`null`).
// Placing an artifact into a collection shares it with everyone on that collection, so only the
// artifact's owner may assign or move it into a collection (and needs Editor/owner on the target).
// Removing an artifact from a collection (`null`) is allowed for the artifact's owner OR the
// collection's owner (unfiling never widens access).
export function setArtifactCollection(
  db: Database,
  viewer: Viewer,
  artifactId: string,
  collectionId: string | null,
): { collection: CollectionRef | null } {
  const artLevel = levelFor(db, viewer, artifactId);
  if (artLevel === null) throw new CollectionError("not_found", "not found");
  const user = actingUser(viewer);
  let targetCol: CollectionMeta | null = null;
  if (collectionId !== null) {
    if (artLevel !== "owner") {
      throw new CollectionError("forbidden", "only the artifact owner can move it into a collection");
    }
    targetCol = assertCanAddToCollection(db, viewer, collectionId);
  }
  const now = new Date().toISOString();
  const changed = db.transaction(() => {
    const artifact = getArtifact(db, artifactId);
    if (!artifact || artifact.deletedAt !== null) throw new CollectionError("not_found", "not found");
    const prevId = artifact.collectionId;
    if (collectionId === null) {
      if (artifact.owner !== user) {
        const prevCol = prevId === null ? null : getCollection(db, prevId);
        if (!prevCol || prevCol.owner !== user) {
          throw new CollectionError("forbidden", "only the artifact owner or collection owner can remove it from this collection");
        }
      }
    } else {
      if (artifact.owner !== user) {
        throw new CollectionError("forbidden", "only the artifact owner can move it into a collection");
      }
      const freshTarget = getCollection(db, collectionId);
      if (!freshTarget) throw new CollectionError("not_found", "collection not found");
      targetCol = freshTarget;
    }
    if (prevId === collectionId) return false;
    db.query("UPDATE artifacts SET collection_id = ?, access_epoch = access_epoch + 1 WHERE id = ?").run(collectionId, artifactId);
    if (prevId !== null) db.query("UPDATE collections SET updated_at = ? WHERE id = ?").run(now, prevId);
    if (collectionId !== null) db.query("UPDATE collections SET updated_at = ? WHERE id = ?").run(now, collectionId);
    return true;
  }).immediate();
  if (changed) emitChange(artifactId, { type: "access" });
  return { collection: targetCol === null ? null : { id: targetCol.id, title: targetCol.title } };
}

// Which collections belong in a gallery tab (`mine`, `shared`, `all`, `pinned`).
export function collectionIdsInScope(db: Database, viewer: Viewer, scope: Scope): string[] {
  if (scope === "pinned") return [];
  if (scope === "mine") return ownedCollectionIds(db, viewer);
  const visible = visibleCollectionIds(db, viewer);
  if (scope === "all") return visible;
  const owned = new Set(ownedCollectionIds(db, viewer));
  return visible.filter((id) => !owned.has(id));
}

// Returns collection summaries for a gallery scope (with counts, sharing flag, and up to 4 preview thumbnails).
export function listCollections(
  db: Database,
  viewer: Viewer,
  opts: { scope: Scope; q?: string; addableOnly?: boolean; parentId?: string | null },
): CollectionSummary[] {
  const ids = collectionIdsInScope(db, viewer, opts.scope);
  if (ids.length === 0) return [];
  const where = ["id IN (SELECT value FROM json_each(?))"];
  const params: string[] = [JSON.stringify(ids)];
  if (opts.parentId === null) {
    // Root view: show top-level collections, plus shared sub-collections whose parent the viewer can't see.
    where.push("(parent_id IS NULL OR parent_id NOT IN (SELECT value FROM json_each(?)))");
    params.push(JSON.stringify(ids));
  } else if (opts.parentId !== undefined) {
    where.push("parent_id = ?");
    params.push(opts.parentId);
  }
  const q = opts.q?.trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    where.push("(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')");
    params.push(like, like);
  }
  const rows = db
    .query(`SELECT * FROM collections WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC`)
    .all(...params) as CollectionRow[];
  if (rows.length === 0) return [];
  const matchedIds = rows.map((r) => r.id);
  const matchedJson = JSON.stringify(matchedIds);

  const countRows = db
    .query("SELECT collection_id, count(*) AS n FROM artifacts WHERE deleted_at IS NULL AND collection_id IN (SELECT value FROM json_each(?)) GROUP BY collection_id")
    .all(matchedJson) as { collection_id: string; n: number }[];
  const counts = new Map(countRows.map((r) => [r.collection_id, r.n]));

  const sharedRows = db
    .query("SELECT DISTINCT collection_id FROM collection_grants WHERE collection_id IN (SELECT value FROM json_each(?))")
    .all(matchedJson) as { collection_id: string }[];
  const sharedSet = new Set(sharedRows.map((r) => r.collection_id));

  const thumbRows = db
    .query(
      `SELECT a.collection_id, a.id AS artifact_id, a.current_version AS version
       FROM artifacts a
       JOIN versions v ON v.artifact_id = a.id AND v.n = a.current_version
       WHERE a.deleted_at IS NULL AND v.thumb_sha IS NOT NULL AND a.collection_id IN (SELECT value FROM json_each(?))
       ORDER BY a.updated_at DESC, a.id DESC`,
    )
    .all(matchedJson) as { collection_id: string; artifact_id: string; version: number }[];
  const thumbsByCol = new Map<string, CollectionThumb[]>();
  for (const row of thumbRows) {
    const list = thumbsByCol.get(row.collection_id) ?? [];
    if (list.length < 4) {
      list.push({ artifactId: row.artifact_id, version: row.version });
      thumbsByCol.set(row.collection_id, list);
    }
  }

  const childCountRows = db
    .query("SELECT parent_id, count(*) AS n FROM collections WHERE parent_id IN (SELECT value FROM json_each(?)) GROUP BY parent_id")
    .all(matchedJson) as { parent_id: string; n: number }[];
  const childCounts = new Map(childCountRows.map((r) => [r.parent_id, r.n]));

  const summaries: CollectionSummary[] = [];
  for (const row of rows) {
    const level = collectionLevelFor(db, viewer, row.id);
    if (level === null) continue;
    const canAdd = atLeast(level, "admin");
    if (opts.addableOnly && !canAdd) continue;
    summaries.push({
      ...toMeta(row),
      level,
      canManage: level === "owner",
      canAdd,
      artifactCount: counts.get(row.id) ?? 0,
      childCount: childCounts.get(row.id) ?? 0,
      shared: sharedSet.has(row.id),
      breadcrumbs: visibleBreadcrumbs(db, viewer, row.id),
      previewThumbs: thumbsByCol.get(row.id) ?? [],
    });
  }
  return summaries;
}

// Breadcrumb chain (root -> self) containing only ancestors visible to `viewer`.
function visibleBreadcrumbs(db: Database, viewer: Viewer, id: string): CollectionRef[] {
  const chain = collectionAncestorIds(db, id).reverse();
  const refs = visibleCollectionRefs(db, viewer, chain);
  const out: CollectionRef[] = [];
  for (const cid of chain) {
    const ref = refs.get(cid);
    if (ref) out.push(ref);
  }
  return out;
}

// One collection's summary for `viewer`, or null when invisible/missing.
export function describeCollection(db: Database, viewer: Viewer, id: string): CollectionSummary | null {
  const level = collectionLevelFor(db, viewer, id);
  if (level === null) return null;
  const col = getCollection(db, id);
  if (!col) return null;
  const count = (
    db.query("SELECT count(*) AS n FROM artifacts WHERE deleted_at IS NULL AND collection_id = ?").get(id) as { n: number }
  ).n;
  const childCount = (
    db.query("SELECT count(*) AS n FROM collections WHERE parent_id = ?").get(id) as { n: number }
  ).n;
  const shared = db.query("SELECT 1 FROM collection_grants WHERE collection_id = ? LIMIT 1").get(id) !== null;
  const thumbRows = db
    .query(
      `SELECT a.id AS artifact_id, a.current_version AS version
       FROM artifacts a
       JOIN versions v ON v.artifact_id = a.id AND v.n = a.current_version
       WHERE a.deleted_at IS NULL AND v.thumb_sha IS NOT NULL AND a.collection_id = ?
       ORDER BY a.updated_at DESC, a.id DESC LIMIT 4`,
    )
    .all(id) as { artifact_id: string; version: number }[];
  return {
    ...col,
    level,
    canManage: level === "owner",
    canAdd: atLeast(level, "admin"),
    artifactCount: count,
    childCount,
    shared,
    breadcrumbs: visibleBreadcrumbs(db, viewer, id),
    previewThumbs: thumbRows.map((r) => ({ artifactId: r.artifact_id, version: r.version })),
  };
}

// Looks up `{ id, title }` for a batch of artifact collection_ids, returning ONLY collections
// `viewer` is allowed to see (so private folder titles/ids are never leaked to direct-shared viewers).
export function visibleCollectionRefs(
  db: Database,
  viewer: Viewer,
  ids: readonly (string | null)[],
): Map<string, CollectionRef> {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  if (unique.length === 0) return new Map();
  const visible = new Set(visibleCollectionIds(db, viewer));
  const allowed = unique.filter((id) => visible.has(id));
  if (allowed.length === 0) return new Map();
  const rows = db
    .query("SELECT id, title FROM collections WHERE id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(allowed)) as CollectionRef[];
  return new Map(rows.map((r) => [r.id, r]));
}
