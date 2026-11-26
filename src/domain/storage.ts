// Domain rule: the browser storage a page gets in place of its own (`localStorage` and `sessionStorage`
// throw in the sandbox's opaque origin). Each area is one JSON object of strings per viewer and
// artifact; a session area is also per tab, and is dropped a day after its last write. A page changes
// an area by key (a list of ops), never by replacing it, so a view working from an old copy cannot erase
// what another view or an earlier document wrote. The one size rule lives here, and the page runtime
// (which imports it) holds a page to the same count the server enforces, so only a client that did not
// check can ever be refused. Pure: SQL and plain values.
import type { Database } from "bun:sqlite";
import { isTabId } from "./tabid.js";

export { isTabId };

export type StorageArea = "local" | "session";
export type StorageData = Record<string, string>;

// 5 MiB per area, counted as a browser counts it: UTF-16 code units × 2, over keys and values.
export const STORAGE_QUOTA_BYTES = 5 * 1024 * 1024;
export const SESSION_IDLE_MS = 24 * 3_600_000;

export const entryBytes = (key: string, value: string): number => 2 * (key.length + value.length);

// An area's size: the sum of entryBytes over its items.
export function areaBytes(items: Iterable<[string, string]>): number {
  let total = 0;
  for (const [key, value] of items) total += entryBytes(key, value);
  return total;
}

export class StorageError extends Error {
  constructor(readonly code: "quota_exceeded" | "invalid_argument", message: string) {
    super(message);
    this.name = "StorageError";
  }
}

// One change to an area, in the order the page made it.
export type StorageOp = ["set", string, string] | ["remove", string] | ["clear"];

// Most ops one write may carry. The runtime sends at most one op per key touched (and a clear), in
// chunks of this size, so only a page that touched more keys than this in one debounce sees a second call.
export const MAX_STORAGE_OPS = 10_000;

// The op list as the page sent it, or an invalid_argument StorageError saying what is wrong with it.
export function parseStorageOps(x: unknown): StorageOp[] {
  const bad = (why: string) => new StorageError("invalid_argument", `the ops are a list of ["set", key, value], ["remove", key] and ["clear"]: ${why}`);
  if (!Array.isArray(x)) throw bad("not a list");
  if (x.length > MAX_STORAGE_OPS) throw bad(`at most ${MAX_STORAGE_OPS} per call`);
  for (const op of x as unknown[]) {
    if (!Array.isArray(op)) throw bad("an op is a list");
    const [kind, ...rest] = op as unknown[];
    const arity = kind === "set" ? 2 : kind === "remove" ? 1 : kind === "clear" ? 0 : -1;
    if (arity < 0) throw bad(`unknown op ${JSON.stringify(kind)}`);
    if (rest.length !== arity || !rest.every((v) => typeof v === "string")) throw bad(`${kind} takes ${arity} string argument${arity === 1 ? "" : "s"}`);
  }
  return x as StorageOp[];
}

// The script that hands a page its storage: `window.__folioStorage = {local, session, tab}`, read once by
// the runtime, each area as [key, value] pairs (an object literal would swallow an item named "__proto__"). Nothing a stored value holds can end the script: `<` `>` `&`, the line separators and
// every non-ASCII character leave as \u escapes, which also makes the tag the same bytes in any
// ASCII-compatible charset.
export function storageScript(snapshot: { local: StorageData; session: StorageData; tab: string | null }): string {
  const { local, session, tab } = snapshot;
  const json = JSON.stringify({ local: Object.entries(local), session: Object.entries(session), tab }).replace(/[<>&\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `<script>window.__folioStorage=${json}</script>`;
}

type Row = { area: StorageArea; data: string };

// Both areas as the viewer left them. `tab` null (no valid tab id) has no session area to read.
// `viewer` is the acting user's name: an agent reads and writes as the user it acts for.
export function readStorage(
  db: Database, viewer: string, artifactId: string, tab: string | null, now = new Date(),
): { local: StorageData; session: StorageData } {
  const rows = db.query(
    "SELECT area, data FROM page_storage WHERE viewer = ? AND artifact_id = ? AND ((area = 'local' AND tab = '') OR (area = 'session' AND tab = ? AND updated_at >= ?))",
  ).all(viewer, artifactId, tab ?? "", new Date(now.getTime() - SESSION_IDLE_MS).toISOString()) as Row[];
  const out: { local: StorageData; session: StorageData } = { local: {}, session: {} };
  for (const row of rows) out[row.area] = JSON.parse(row.data) as StorageData;
  return out;
}

// Applies the ops, in order, to the area as it is stored now, in one transaction: either all of them
// land or none. The 5 MiB limit is checked on the merged result, with the one size rule. An area left
// empty keeps no row. A session area idle past its 24 h is gone, so it starts empty.
export function applyStorageOps(
  db: Database, viewer: string, artifactId: string, area: StorageArea, tab: string | null, ops: StorageOp[], now = new Date(),
): void {
  if (area === "session" && tab === null) throw new StorageError("invalid_argument", "a session write names its tab");
  const rowTab = area === "session" ? tab! : "";
  db.transaction(() => {
    const row = db.query("SELECT data, updated_at FROM page_storage WHERE viewer = ? AND artifact_id = ? AND area = ? AND tab = ?")
      .get(viewer, artifactId, area, rowTab) as { data: string; updated_at: string } | null;
    const expired = area === "session" && row !== null && row.updated_at < new Date(now.getTime() - SESSION_IDLE_MS).toISOString();
    const items = new Map<string, string>(row === null || expired ? [] : Object.entries(JSON.parse(row.data) as StorageData));
    for (const op of ops) {
      if (op[0] === "set") items.set(op[1], op[2]);
      else if (op[0] === "remove") items.delete(op[1]);
      else items.clear();
    }
    if (areaBytes(items) > STORAGE_QUOTA_BYTES) throw new StorageError("quota_exceeded", `an area holds at most ${STORAGE_QUOTA_BYTES} bytes`);
    if (items.size === 0) {
      db.query("DELETE FROM page_storage WHERE viewer = ? AND artifact_id = ? AND area = ? AND tab = ?").run(viewer, artifactId, area, rowTab);
      return;
    }
    db.query(
      `INSERT INTO page_storage (viewer, artifact_id, area, tab, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (viewer, artifact_id, area, tab) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    ).run(viewer, artifactId, area, rowTab, JSON.stringify(Object.fromEntries(items)), now.toISOString());
  }).immediate();
}

// Session rows idle for a day; local rows never expire.
export function purgeSessions(db: Database, now: Date): number {
  return db.query("DELETE FROM page_storage WHERE area = 'session' AND updated_at < ?").run(new Date(now.getTime() - SESSION_IDLE_MS).toISOString()).changes;
}
