// Domain: the db capability's public face, the store with the access rules applied around it for one
// viewer. The bridge (src/bridge/dispatch.ts) calls these after checking the shape of a page's or an
// agent's arguments; nothing else outside the db domain reaches the store. Each verb finds the
// viewer's level on the artifact, their id for `{self}` subtrees (src/domain/db/subject.ts, as the
// event stream does) and the rules in force (rulesFor), then asks `access` about each path.
//
// A document the viewer may not read is indistinguishable from a missing one, and a write they may
// not make is refused with one fixed message, so no answer tells a viewer anything about a path they
// cannot see.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { actingUser, atLeast, levelFor } from "../access";
import { getVersion } from "../artifacts";
import { CapabilityError, configOf } from "../capabilities";
import type { Viewer } from "../identity";
import { DbError, invalid } from "./paths";
import { runQuery, type Query } from "./query";
import { access, canWriteRoot, parseRules, type DbLevel, type Rule } from "./rules";
import { acquireDoc, deleteDoc, getDoc, listDocs, setDoc, updateDoc, type AcquireOptions, type AcquireResult, type Body } from "./store";
import { canRead, dbSubject, readablePaths, type DbSubject } from "./subject";

export { DB_LEVELS, type DbLevel } from "./rules";
export { DbError } from "./paths";

// `asLevel` lets the owner or an agent see the data as a lower level would.
export type Acting = { asLevel?: DbLevel };
export type DocView = { id: string; exists: boolean; data?: Body };
export type RowView = { id: string; data: Body };

const NOT_WRITABLE = "this viewer may not write this document";

// The current version's rules if it declares db (`[]`, the defaults, for `{db: {}}`), else null: db
// follows the current version alone. Any viewer may open an older version, so what the owner tightened
// or retired in a newer one must not come back there, and an older version's db is no fallback when
// the current one declares none (an old page's code meets the current rules, and there are none).
export function rulesFor(db: Database, artifactId: string): Rule[] | null {
  const config = configOf(getVersion(db, artifactId)?.capabilities ?? null, "db");
  return config === null ? null : parseRules((config.rules ?? []) as unknown[]);
}

// rulesFor, for a call or a stream that depends on the rules: stored rules that no longer parse are
// the server's fault, not the request's, so they are an internal error (500), never the 400 a
// refused publish gets.
function storedRules(db: Database, artifactId: string): Rule[] | null {
  try {
    return rulesFor(db, artifactId);
  } catch (err) {
    if (err instanceof CapabilityError) throw new Error(`stored db rules of ${artifactId} do not parse: ${err.message}`);
    throw err;
  }
}

// The rules a db call runs under; when the current version declares no db there are none, and every
// call is refused `unavailable`.
export function rulesInForce(db: Database, artifactId: string): Rule[] {
  const rules = storedRules(db, artifactId);
  if (rules === null) throw new DbError("unavailable", "the current version of this page does not declare db");
  return rules;
}

// Which of `paths` the reader may read under the rules in force; with no db declared, none (the event
// stream asks this for every write, and relays nothing rather than failing).
export function readableInForce(db: Database, artifactId: string, reader: DbSubject, paths: string[]): string[] {
  const rules = storedRules(db, artifactId);
  return rules === null ? [] : readablePaths(rules, reader, paths);
}

// Throws what a stream must not open on: stored rules that do not parse. A page with no db is no error.
export function checkStoredRules(db: Database, artifactId: string): void {
  storedRules(db, artifactId);
}

type Context = { rules: Rule[]; subject: DbSubject; by: string };

function contextFor(db: Database, cfg: Config, viewer: Viewer, artifactId: string, asLevel?: DbLevel): Context {
  const level = levelFor(db, viewer, artifactId);
  // The route checked access a moment ago; losing it since is the page's revoke, seen early.
  if (level === null) throw new DbError("revoked", "this view's access was withdrawn");
  let subject = dbSubject(cfg, artifactId, viewer, level);
  if (asLevel !== undefined) {
    if (viewer.kind !== "agent" && level !== "owner") invalid("asLevel is for the artifact's owner and agents only");
    if (!atLeast(subject.level, asLevel)) invalid(`asLevel may lower the level, never raise it; this viewer acts at ${subject.level}`);
    subject = { ...subject, level: asLevel };
  }
  return { rules: rulesInForce(db, artifactId), subject, by: actingUser(viewer) };
}

function requireWrite(ctx: Context, path: string): void {
  if (!access(ctx.rules, path, ctx.subject.viewerId, ctx.subject.level).write) invalid(NOT_WRITABLE);
}

export function get(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, args: Acting & { path: string }): DocView {
  const ctx = contextFor(db, cfg, viewer, artifactId, args.asLevel);
  const { id, exists, data } = getDoc(db, artifactId, args.path);
  return exists && canRead(ctx.rules, ctx.subject, args.path) ? { id, exists, data } : { id, exists: false };
}

// Each document is judged on its own before the query runs, so a hidden document takes no place in
// the order or the limit, and a viewer who may read only their own `{self}` documents still gets
// them from a query on the prefix collection.
export function query(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, args: Acting & Query & { path: string }): RowView[] {
  const ctx = contextFor(db, cfg, viewer, artifactId, args.asLevel);
  const rows = listDocs(db, artifactId, args.path);
  const readable = new Set(readablePaths(ctx.rules, ctx.subject, rows.map((r) => r.path)));
  const q: Query = { where: args.where, orderBy: args.orderBy, limit: args.limit };
  return runQuery(rows.filter((r) => readable.has(r.path)), q).map(({ id, data }) => ({ id, data }));
}

export function set(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, args: Acting & { path: string; data: unknown }): void {
  const ctx = contextFor(db, cfg, viewer, artifactId, args.asLevel);
  requireWrite(ctx, args.path);
  setDoc(db, artifactId, args.path, args.data, ctx.by);
}

export function update(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, args: Acting & { path: string; data: unknown }): void {
  const ctx = contextFor(db, cfg, viewer, artifactId, args.asLevel);
  requireWrite(ctx, args.path);
  updateDoc(db, artifactId, args.path, args.data, ctx.by);
}

export function remove(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, args: Acting & { path: string }): void {
  const ctx = contextFor(db, cfg, viewer, artifactId, args.asLevel);
  requireWrite(ctx, args.path);
  deleteDoc(db, artifactId, args.path);
}

export function acquire(
  db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number,
  args: Acting & { path: string; holder: unknown; ttlMs?: unknown; data?: unknown },
): AcquireResult {
  const ctx = contextFor(db, cfg, viewer, artifactId, args.asLevel);
  requireWrite(ctx, args.path);
  // The store checks the holder, the lease length and the body (AcquireOptions states what they must be).
  return acquireDoc(db, artifactId, args.path, { holder: args.holder, ttlMs: args.ttlMs, data: args.data } as AcquireOptions, new Date());
}

// `user.can("data.write")`: does this viewer's level let them write at the root, where only the root rule applies?
export function canWriteShared(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number): boolean {
  try {
    const ctx = contextFor(db, cfg, viewer, artifactId);
    return canWriteRoot(ctx.rules, ctx.subject.level);
  } catch (err) {
    if (err instanceof DbError && err.code === "unavailable") return false; // no db in force: nothing to write
    throw err;
  }
}

// Every db document this viewer may read, grouped by collection path. Returns null if the current version declares no db.
export function exportReadableCollections(
  db: Database,
  cfg: Config,
  viewer: Viewer,
  artifactId: string,
): Record<string, RowView[]> | null {
  const rules = storedRules(db, artifactId);
  if (rules === null) return null;
  const level = levelFor(db, viewer, artifactId);
  if (level === null) return null;
  const subject = dbSubject(cfg, artifactId, viewer, level);
  const rows = db
    .query("SELECT path, body FROM db_docs WHERE artifact_id = ? ORDER BY path")
    .all(artifactId) as { path: string; body: string }[];
  const out: Record<string, RowView[]> = Object.create(null);
  for (const r of rows) {
    if (!canRead(rules, subject, r.path)) continue;
    const slash = r.path.lastIndexOf("/");
    if (slash <= 0) continue;
    const col = r.path.slice(0, slash);
    const id = r.path.slice(slash + 1);
    let data: Body;
    try {
      data = JSON.parse(r.body) as Body;
    } catch {
      continue;
    }
    if (!Object.hasOwn(out, col)) out[col] = [];
    out[col]!.push({ id, data });
  }
  return out;
}
