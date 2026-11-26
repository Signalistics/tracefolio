// Domain: the db capability's document store: JSON documents at slash paths, one store per artifact.
// Owns the db_docs table, body limits, merge semantics, leases and the document cap. Synchronous over
// bun:sqlite; every write is one transaction and announces itself only after it commits. Who may
// read or write a path is decided elsewhere (access rules); nothing here knows about viewers.
import type { Database } from "bun:sqlite";
import { emitChange } from "../changes";
import { isObject } from "../values";
import { collectionPath, DbError, docPath, invalid } from "./paths";

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_BODY_DEPTH = 32;
export const MAX_DOCS_PER_ARTIFACT = 25_000;

const LEASE_DEFAULT_MS = 30_000;
const LEASE_MIN_MS = 1_000;
const LEASE_MAX_MS = 600_000;

export type Body = Record<string, unknown>;
export type DocResult = { id: string; exists: boolean; data?: Body; version?: number };
export type DocRow = { id: string; path: string; data: Body; version: number };
export type AcquireOptions = { holder: string; ttlMs?: number; data?: Body };
export type AcquireResult = { acquired: boolean; version?: number; expiresAt?: string; holder?: string };

type StoredRow = { body: string; version: number; lease_holder: string | null; lease_until: string | null };

// A body is JSON (objects, arrays, strings, finite numbers, booleans, null) whose objects are plain.
function checkValue(v: unknown, depth: number): void {
  if (v === null || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) invalid("document numbers must be finite");
    return;
  }
  if (typeof v !== "object") invalid(`document values must be JSON, not ${typeof v}`);
  if (depth > MAX_BODY_DEPTH) invalid(`a document may nest at most ${MAX_BODY_DEPTH} levels deep`);
  if (Array.isArray(v)) {
    for (const item of v) checkValue(item, depth + 1);
    return;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) invalid("document objects must be plain objects");
  for (const item of Object.values(v as Body)) checkValue(item, depth + 1);
}

// A body, or a patch to one, must be a JSON object. The top-level object is level 1.
function checkBody(data: unknown): Body {
  if (!isObject(data)) return invalid("a document body must be an object");
  checkValue(data, 1);
  return data;
}

function serializeBody(data: unknown): string {
  const json = JSON.stringify(checkBody(data));
  if (Buffer.byteLength(json) > MAX_BODY_BYTES) invalid(`a document may be at most ${MAX_BODY_BYTES / 1024} KiB`);
  return json;
}

// Objects merge key by key; everything else, arrays included, replaces. Null-prototype results keep a
// stored "__proto__" key an ordinary key.
function merge(base: Body, patch: Body): Body {
  const out: Body = Object.assign(Object.create(null), base);
  for (const [k, v] of Object.entries(patch)) {
    const current = out[k];
    out[k] = isObject(v) && isObject(current) ? merge(current, v) : v;
  }
  return out;
}

function parts(path: string): { segments: string[]; id: string; parent: string } {
  const segments = docPath(path);
  return { segments, id: segments[segments.length - 1]!, parent: segments.slice(0, -1).join("/") };
}

const nowIso = (): string => new Date().toISOString();

function readRow(db: Database, artifactId: string, path: string): StoredRow | null {
  return db
    .query("SELECT body, version, lease_holder, lease_until FROM db_docs WHERE artifact_id = ? AND path = ?")
    .get(artifactId, path) as StoredRow | null;
}

function assertRoomToCreate(db: Database, artifactId: string): void {
  const { n } = db.query("SELECT COUNT(*) AS n FROM db_docs WHERE artifact_id = ?").get(artifactId) as { n: number };
  if (n >= MAX_DOCS_PER_ARTIFACT) {
    throw new DbError("quota_exceeded", `this artifact's database holds ${MAX_DOCS_PER_ARTIFACT} documents, the most it may; delete some to create more`);
  }
}

export function getDoc(db: Database, artifactId: string, path: string): DocResult {
  const { id } = parts(path);
  const row = readRow(db, artifactId, path);
  return row === null ? { id, exists: false } : { id, exists: true, data: JSON.parse(row.body) as Body, version: row.version };
}

// Every document directly in a collection, unfiltered. Access rules narrow these before runQuery.
export function listDocs(db: Database, artifactId: string, collection: string): DocRow[] {
  collectionPath(collection);
  const rows = db
    .query("SELECT path, body, version FROM db_docs WHERE artifact_id = ? AND parent = ?")
    .all(artifactId, collection) as { path: string; body: string; version: number }[];
  return rows.map((r) => ({
    id: r.path.slice(r.path.lastIndexOf("/") + 1),
    path: r.path,
    data: JSON.parse(r.body) as Body,
    version: r.version,
  }));
}

// Writes `body` as the document's new content, creating it if absent, inside the caller's transaction.
function put(db: Database, artifactId: string, path: string, parent: string, body: string, by: string, existing: StoredRow | null): number {
  const version = (existing?.version ?? 0) + 1;
  if (existing === null) {
    assertRoomToCreate(db, artifactId);
    db.query("INSERT INTO db_docs (artifact_id, path, parent, body, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(artifactId, path, parent, body, version, nowIso(), by);
  } else {
    db.query("UPDATE db_docs SET body = ?, version = ?, updated_at = ?, updated_by = ? WHERE artifact_id = ? AND path = ?")
      .run(body, version, nowIso(), by, artifactId, path);
  }
  return version;
}

export function setDoc(db: Database, artifactId: string, path: string, data: unknown, by: string): void {
  const { parent } = parts(path);
  const body = serializeBody(data);
  db.transaction(() => put(db, artifactId, path, parent, body, by, readRow(db, artifactId, path))).immediate();
  emitChange(artifactId, { type: "db", paths: [path] });
}

export function updateDoc(db: Database, artifactId: string, path: string, data: unknown, by: string): void {
  const { parent } = parts(path);
  const patch = checkBody(data);
  db.transaction(() => {
    const existing = readRow(db, artifactId, path);
    if (existing === null) return invalid("update needs the document to exist; use set to create it");
    put(db, artifactId, path, parent, serializeBody(merge(JSON.parse(existing.body) as Body, patch)), by, existing);
  }).immediate();
  emitChange(artifactId, { type: "db", paths: [path] });
}

// Documents nested under this path are separate documents and stay.
export function deleteDoc(db: Database, artifactId: string, path: string): void {
  parts(path);
  const { changes } = db.query("DELETE FROM db_docs WHERE artifact_id = ? AND path = ?").run(artifactId, path);
  if (changes > 0) emitChange(artifactId, { type: "db", paths: [path] });
}

function leaseLength(ttlMs: unknown): number {
  if (ttlMs === undefined || ttlMs === null || ttlMs === 0) return LEASE_DEFAULT_MS;
  if (typeof ttlMs !== "number" || Number.isNaN(ttlMs)) return invalid("ttlMs must be a number");
  return Math.min(Math.max(ttlMs, LEASE_MIN_MS), LEASE_MAX_MS);
}

export function acquireDoc(db: Database, artifactId: string, path: string, opts: AcquireOptions, now: Date): AcquireResult {
  const { parent } = parts(path);
  if (typeof opts.holder !== "string" || opts.holder === "") invalid("acquire needs a holder");
  const ttl = leaseLength(opts.ttlMs);
  if (opts.data !== undefined) checkBody(opts.data);

  const result = db.transaction((): AcquireResult & { wrote: boolean } => {
    const existing = readRow(db, artifactId, path);
    const free = existing === null || existing.lease_holder === null || existing.lease_until === null
      || Date.parse(existing.lease_until) <= now.getTime() || existing.lease_holder === opts.holder;
    if (!free) return { acquired: false, expiresAt: existing!.lease_until!, wrote: false };

    const expiresAt = new Date(now.getTime() + ttl).toISOString();
    // The document changes only when there is data to merge or none exists yet; a bare renewal moves the lease alone.
    const base = existing === null ? {} : (JSON.parse(existing.body) as Body);
    const wrote = existing === null || opts.data !== undefined;
    const version = wrote
      ? put(db, artifactId, path, parent, serializeBody(opts.data === undefined ? base : merge(base, opts.data)), opts.holder, existing)
      : existing.version;
    db.query("UPDATE db_docs SET lease_holder = ?, lease_until = ? WHERE artifact_id = ? AND path = ?")
      .run(opts.holder, expiresAt, artifactId, path);
    return { acquired: true, version, expiresAt, holder: opts.holder, wrote };
  }).immediate();

  if (result.wrote) emitChange(artifactId, { type: "db", paths: [path] });
  const { wrote: _wrote, ...out } = result;
  return out;
}
