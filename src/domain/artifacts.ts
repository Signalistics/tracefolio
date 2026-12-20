// Domain: artifacts and their immutable versions. Plain values in and out; no HTTP types.
// Rules owned here: manifest shape, limits, optimistic conflict checks (whole-version and per-file),
// trash lifecycle, blob garbage.
import { isUtf8 } from "node:buffer";
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import type { Config } from "../config";
import { blobPath, putBlob } from "../store/blobs";
import { configOf, parseCapabilities } from "./capabilities";
import { localize, localizeCss, type Fetcher } from "./cdn";
import { emitChange } from "./changes";
import { reindexArtifact, removeArtifactFromSearch } from "./search";
import { declaredFilesTarget, filesTargetsEqual } from "./files/rules";
import { newId } from "./ids";
import { mcpScopeChangedForConsent, parseAllowlist } from "./mcp/rules";
import { baseType, inferredType, isBareType, isContentType, isTextType, mediaType } from "./mediatype";
import { BadPathError, INDEX_FILE, safePath } from "./paths";
import { isWholeDocument, pageTitle, wrapPage } from "./skeleton";
import { enqueueWebhookEventInTx, notifyWebhooks } from "./webhooks";

export { BadPathError };

// `text`: the sender gave the content as text (a string), so its type must be a text type.
export type FileIn = { path: string; data: ReadableStream<Uint8Array> | Uint8Array; contentType?: string; text?: boolean };
export type ManifestEntry = { sha: string; size: number; type: string };
export type Manifest = Record<string, ManifestEntry>;
export type Capabilities = Record<string, unknown>;

export type ArtifactMeta = {
  id: string;
  owner: string;
  title: string;
  description: string | null;
  icon: string | null;
  type: string | null;
  collectionId: string | null;
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null; // set while in the trash; callers decide whether that hides it
};

export type VersionRecord = {
  n: number;
  manifest: Manifest;
  author: string;
  label: string | null;
  createdAt: string;
  capabilities: Capabilities | null;
};

export type VersionSummary = Pick<VersionRecord, "n" | "author" | "label" | "createdAt">;

// `capabilities` is the declaration as the caller was given it: it is checked here (parseCapabilities)
// before anything is stored, whichever way it came in (a publish, a zip import, a test).
type Details = {
  title?: string;
  description?: string;
  icon?: string;
  label?: string;
  capabilities?: unknown;
};

// `fetcher` is how CDN references are downloaded at publish; tests pass a fake, production leaves it out.
// `type` names an Artifact type (docs, design...); it is set when the artifact is made and a plain page has none.
export type CreateInput = Details & {
  owner: string; author: string; page: Uint8Array; files: FileIn[]; type?: string; collectionId?: string | null; fetcher?: Fetcher;
};
export type PublishInput = Details & {
  author: string;
  baseVersion: number;
  page?: Uint8Array;
  files: FileIn[];
  remove?: string[];
  fetcher?: Fetcher;
  // Per-file preconditions: each named path's sha256 in the live version (null: no such file). When
  // every path the publish writes or removes has one, they replace the whole-version check.
  ifMatch?: Record<string, string | null>;
  // Refuse what Folio would otherwise repair: a page that is not a whole document (it is not
  // wrapped), and a file whose name gives no type and that names none (it is not stored as
  // application/octet-stream).
  strict?: boolean;
  // Optional hook invoked inside the final IMMEDIATE transaction right after preconditions pass and
  // before inserting the new version; throwing aborts the publish cleanly with nothing written.
  beforeCommit?: (version: number) => void;
};

// A file whose sha256 differs between two versions (null: absent from the newer one).
export type ChangedFile = { path: string; sha256: string | null };
// A per-file precondition that no longer held: what was expected, and the sha256 now (null: absent).
export type ConflictPath = { path: string; expected: string | null; actual: string | null };
// `shas` (each written path's stored sha256) when the publish carried ifMatch; `changed` (what others
// changed since baseVersion) when ifMatch covered every path it touched.
export type PublishResult = { version: number; shas?: Record<string, string>; changed?: ChangedFile[] };

// Each error has a stable `code` so the HTTP layer can map errors by class and report the code.
// `paths` when per-file preconditions failed, with `changed` as PublishResult has it.
export class ConflictError extends Error {
  readonly code = "conflict";
  readonly paths?: ConflictPath[];
  readonly changed?: ChangedFile[];
  constructor(readonly live: number, readonly manifest: Manifest, detail: { paths?: ConflictPath[]; changed?: ChangedFile[] } = {}) {
    super(detail.paths
      ? `${detail.paths.map((p) => p.path).join(", ")} changed since this publish read ${detail.paths.length === 1 ? "it" : "them"}`
      : `artifact is at version ${live}, not the version this publish was based on`);
    this.name = "ConflictError";
    if (detail.paths) this.paths = detail.paths;
    if (detail.changed) this.changed = detail.changed;
  }
}

export type LimitCode = "page_too_large" | "file_too_large" | "too_many_files";
// `max` is the limit that was exceeded: bytes, or files for too_many_files.
export class LimitError extends Error {
  constructor(readonly code: LimitCode, message: string, readonly max: number) {
    super(message);
    this.name = "LimitError";
  }
}

// A strict publish's content that Folio would otherwise have repaired, or a type no file may have.
export class ContentError extends Error {
  constructor(readonly code: "not_a_document" | "bad_type", message: string) {
    super(message);
    this.name = "ContentError";
  }
}

// A .html/.css file that needs CDN references rewritten but is not UTF-8 cannot be edited safely.
export class NotUtf8Error extends Error {
  readonly code = "not_utf8";
  constructor(readonly path: string) {
    super(`${path} is not UTF-8 text, so its CDN references cannot be localized; save it as UTF-8`);
    this.name = "NotUtf8Error";
  }
}

export class NotFoundError extends Error {
  readonly code = "not_found";
  constructor(readonly id: string) {
    super(`no such artifact: ${id}`);
    this.name = "NotFoundError";
  }
}

export class BadCursorError extends Error {
  readonly code = "bad_cursor";
  constructor() {
    super("invalid list cursor");
    this.name = "BadCursorError";
  }
}

const SHA_NAME = /^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;
const TRASH_DAYS = 30;
// An unreferenced blob younger than this may belong to a publish in another process or one that
// died mid-way; purge leaves it for a later run.
const ORPHAN_GRACE_MS = DAY_MS;

// ---- size classes ----

function sizeLimit(cfg: Config, path: string, type: string): { max: number; code: LimitCode } {
  if (path === INDEX_FILE) return { max: cfg.limits.pageBytes, code: "page_too_large" };
  if (isTextType(type)) return { max: cfg.limits.textBytes, code: "file_too_large" };
  if (baseType(type).startsWith("video/")) return { max: cfg.limits.videoBytes, code: "file_too_large" };
  return { max: cfg.limits.binaryBytes, code: "file_too_large" };
}

function tooLarge(path: string, max: number, code: LimitCode): LimitError {
  return new LimitError(code, `${path} is over the ${max}-byte limit`, max);
}

// Refuses a file of `size` bytes that is over the limit for its class, going by its path alone
// (for a size known before any bytes are read, such as a zip entry's).
export function assertWithinLimit(cfg: Config, path: string, size: number): void {
  const { max, code } = sizeLimit(cfg, path, path === INDEX_FILE ? "text/html" : mediaType(path, undefined));
  if (size > max) throw tooLarge(path, max, code);
}

function checkFileCount(cfg: Config, count: number): void {
  if (count > cfg.limits.filesPerVersion) {
    throw new LimitError("too_many_files", `a version holds at most ${cfg.limits.filesPerVersion} files, got ${count}`, cfg.limits.filesPerVersion);
  }
}

// ---- blobs in flight ----
// Blobs written by a publish that has not yet committed its version row look unreferenced to
// purgeTrash; this set tells it to leave them alone. Asset uploads hold theirs the same way.
const inFlight = new Map<string, number>();

export function holdBlob(sha: string): void {
  inFlight.set(sha, (inFlight.get(sha) ?? 0) + 1);
}
export function releaseBlobs(shas: string[]): void {
  for (const sha of shas) {
    const left = (inFlight.get(sha) ?? 1) - 1;
    if (left <= 0) inFlight.delete(sha);
    else inFlight.set(sha, left);
  }
}

// ---- storing a batch of files ----

type Incoming = { path: string; data: ReadableStream<Uint8Array> | Uint8Array; type: string; max: number; code: LimitCode };

// The type a file is stored with: the one it names, else the one its name gives. A named type is
// served as a header, so it must be a well-formed one; a strict publish names a bare type/subtype
// (as runtime/types/artifact.d.ts has it) and refuses a file with no type at all. Content sent as text is
// stored only as a text type.
function fileType(path: string, given: string | undefined, strict: boolean, text: boolean): string {
  if (given !== undefined && !(strict ? isBareType(given) : isContentType(given.trim()))) {
    const shape = strict ? "type/subtype, no parameters" : "type/subtype, then any ;name=value parameters";
    throw new ContentError("bad_type", `${path}: ${JSON.stringify(given)} is not a media type such as text/plain (${shape})`);
  }
  if (strict && given === undefined && inferredType(path) === null) {
    throw new ContentError("bad_type", `${path} needs a content type: its name does not give one`);
  }
  const type = mediaType(path, given);
  if (text && !isTextType(type)) throw new ContentError("bad_type", `${path} is text, so it cannot be stored as ${type}; send other content as bytes (a Blob)`);
  return type;
}

// Validates every path, type and size that is known up front, before a single blob is written.
function prepareFiles(cfg: Config, page: Uint8Array | undefined, files: FileIn[], strict = false): Incoming[] {
  const incoming: Incoming[] = [];
  const seen = new Set<string>();
  const add = (path: string, data: Incoming["data"], contentType?: string, text = false) => {
    if (seen.has(path)) throw new BadPathError(path, "listed twice");
    seen.add(path);
    const type = path === INDEX_FILE ? "text/html" : fileType(path, contentType, strict, text);
    const { max, code } = sizeLimit(cfg, path, type);
    // The page is checked once, below, as sent; the wrapped copy added here is not charged again.
    if (path !== INDEX_FILE && data instanceof Uint8Array && data.length > max) throw tooLarge(path, max, code);
    incoming.push({ path, data, type, max, code });
  };

  if (page) {
    // The limit applies to the page as sent; the skeleton Folio wraps around it is not charged.
    if (page.length > cfg.limits.pageBytes) throw tooLarge(INDEX_FILE, cfg.limits.pageBytes, "page_too_large");
    if (strict && !isWholeDocument(new TextDecoder().decode(page))) {
      throw new ContentError("not_a_document", "the page must be a whole document, starting with <!doctype html>");
    }
    // Wrapping means decoding, so a page in another charset is stored exactly as it was sent.
    add(INDEX_FILE, isUtf8(page) ? new TextEncoder().encode(wrapPage(new TextDecoder().decode(page))) : page);
  }
  for (const file of files) {
    const path = safePath(file.path);
    if (path === INDEX_FILE) throw new BadPathError(path, "the page is sent as `page`, not as a file");
    add(path, file.data, file.contentType, file.text);
  }
  return incoming;
}

// Replaces the CDN references in index.html and every .html and .css file with local copies. Runs
// before any blob is written, so a refused or failed reference leaves nothing half-stored. These
// files are read whole, so they are held to the text limit whatever type the caller claimed for them
// (the page has its own limit, checked on the page as sent).
async function localizeIncoming(db: Database, cfg: Config, incoming: Incoming[], fetcher: Fetcher | undefined): Promise<void> {
  const text = { max: cfg.limits.textBytes, code: "file_too_large" as const };
  for (const item of incoming) {
    const isCss = /\.css$/i.test(item.path);
    if (!isCss && item.path !== INDEX_FILE && !/\.html$/i.test(item.path)) continue;
    const bytes = item.data instanceof Uint8Array ? item.data : await new Response(capped(item.data, { ...item, ...text })).bytes();
    if (item.path !== INDEX_FILE && bytes.length > text.max) throw tooLarge(item.path, text.max, text.code);
    // ignoreBOM keeps a leading BOM in the string, so re-encoding writes it back.
    let source: string;
    let utf8 = true;
    try {
      source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      source = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes); // lossy: only to see whether anything would change
      utf8 = false;
    }
    const out = isCss ? (await localizeCss(db, cfg, source, null, fetcher)).css : (await localize(db, cfg, source, fetcher)).html;
    if (out === source) {
      item.data = bytes; // untouched files keep their exact bytes
    } else if (!utf8) {
      throw new NotUtf8Error(item.path);
    } else {
      item.data = new TextEncoder().encode(out);
    }
  }
}

// A stream's size is only known once it has been read, so it is counted on the way into the blob store.
function capped(stream: ReadableStream<Uint8Array>, item: Incoming): ReadableStream<Uint8Array> {
  let seen = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.length;
        if (seen > item.max) throw tooLarge(item.path, item.max, item.code);
        controller.enqueue(chunk);
      },
    }),
  );
}

async function storeFiles(cfg: Config, incoming: Incoming[], held: string[]): Promise<Manifest> {
  const manifest: Manifest = {};
  for (const item of incoming) {
    const src = item.data instanceof Uint8Array ? item.data : capped(item.data, item);
    const { sha, size } = await putBlob(cfg.dataDir, src);
    holdBlob(sha);
    held.push(sha);
    manifest[item.path] = { sha, size, type: item.type };
  }
  return manifest;
}

// ---- rows ----

type ArtifactRow = {
  id: string; owner: string; title: string; description: string | null; icon: string | null;
  type: string | null; collection_id: string | null; current_version: number; created_at: string; updated_at: string; deleted_at: string | null;
};
type VersionRow = {
  n: number; author: string; label: string | null; created_at: string; manifest: string; capabilities: string | null;
};

function toMeta(row: ArtifactRow): ArtifactMeta {
  return {
    id: row.id, owner: row.owner, title: row.title, description: row.description, icon: row.icon, type: row.type,
    collectionId: row.collection_id ?? null, currentVersion: row.current_version, createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at,
  };
}

function toVersion(row: VersionRow): VersionRecord {
  return {
    n: row.n, manifest: JSON.parse(row.manifest) as Manifest, author: row.author, label: row.label,
    createdAt: row.created_at, capabilities: row.capabilities === null ? null : (JSON.parse(row.capabilities) as Capabilities),
  };
}

function insertVersion(
  db: Database, id: string, n: number, author: string, label: string | undefined, now: string,
  manifest: Manifest, capabilities: Capabilities | null,
): void {
  db.query(
    "INSERT INTO versions (artifact_id, n, author, label, created_at, manifest, capabilities) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, n, author, label ?? null, now, JSON.stringify(manifest), capabilities === null ? null : JSON.stringify(capabilities));
}

// ---- reads ----

export function getArtifact(db: Database, id: string): ArtifactMeta | null {
  const row = db.query("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow | null;
  return row ? toMeta(row) : null;
}

// How many artifacts the user owns, in the trash or not: a trashed one comes back on restore.
export function countOwnedBy(db: Database, owner: string): number {
  return (db.query("SELECT count(*) AS n FROM artifacts WHERE owner = ?").get(owner) as { n: number }).n;
}

// Gives every artifact `from` owns, in the trash or not, to `to`; returns their ids. Each one's access
// epoch moves, so the view links `from` holds stop working. Call it inside the caller's transaction
// (access.ts transferArtifacts, which also settles the grants).
export function reassignOwner(db: Database, from: string, to: string): string[] {
  const rows = db.query("UPDATE artifacts SET owner = ?, access_epoch = access_epoch + 1 WHERE owner = ? RETURNING id").all(to, from) as { id: string }[];
  return rows.map((r) => r.id);
}

// The artifact's access epoch: it moves whenever who may see the artifact changes (0 for no such
// artifact; every caller has already found it).
export function accessEpoch(db: Database, id: string): number {
  const row = db.query("SELECT access_epoch FROM artifacts WHERE id = ?").get(id) as { access_epoch: number } | null;
  return row?.access_epoch ?? 0;
}

export function bumpAccessEpoch(db: Database, id: string): void {
  db.query("UPDATE artifacts SET access_epoch = access_epoch + 1 WHERE id = ?").run(id);
}

// n defaults to the current version.
export function getVersion(db: Database, id: string, n?: number): VersionRecord | null {
  const row = (
    n === undefined
      ? db.query("SELECT v.* FROM versions v JOIN artifacts a ON a.id = v.artifact_id AND a.current_version = v.n WHERE a.id = ?").get(id)
      : db.query("SELECT * FROM versions WHERE artifact_id = ? AND n = ?").get(id, n)
  ) as VersionRow | null;
  return row ? toVersion(row) : null;
}

// Newest first.
export function listVersions(db: Database, id: string): VersionSummary[] {
  const rows = db.query("SELECT n, author, label, created_at FROM versions WHERE artifact_id = ? ORDER BY n DESC").all(id) as VersionRow[];
  return rows.map((r) => ({ n: r.n, author: r.author, label: r.label, createdAt: r.created_at }));
}

export type ArtifactSort = "updated" | "created" | "title";

// Newest-updated first by default. `ids` is the set the caller may see (access is decided elsewhere); trashed
// artifacts are never listed. `next` is the cursor for the following page, null at the end.
export function listArtifacts(
  db: Database,
  ids: string[] | "all",
  opts: {
    q?: string;
    ftsIds?: string[];
    type?: string;
    tag?: string;
    sort?: ArtifactSort;
    limit: number;
    cursor?: string;
    collectionId?: string;
    excludeCollectionIds?: string[];
  },
): { items: ArtifactMeta[]; next: string | null } {
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1) throw new RangeError(`limit must be a positive integer, got ${opts.limit}`);
  const sort: ArtifactSort = opts.sort ?? "updated";
  const where = ["deleted_at IS NULL"];
  const params: (string | number)[] = [];
  if (ids !== "all") {
    where.push("id IN (SELECT value FROM json_each(?))"); // one parameter, so no cap on how many ids
    params.push(JSON.stringify(ids));
  }
  if (opts.collectionId !== undefined) {
    where.push("collection_id = ?");
    params.push(opts.collectionId);
  }
  if (opts.excludeCollectionIds !== undefined && opts.excludeCollectionIds.length > 0) {
    where.push("(collection_id IS NULL OR collection_id NOT IN (SELECT value FROM json_each(?)))");
    params.push(JSON.stringify(opts.excludeCollectionIds));
  }
  if (opts.type !== undefined) {
    if (opts.type === "page") where.push("type IS NULL");
    else {
      where.push("type = ?");
      params.push(opts.type);
    }
  }
  if (opts.tag !== undefined) {
    where.push("id IN (SELECT artifact_id FROM artifact_tags WHERE tag = ?)");
    params.push(opts.tag);
  }
  const q = opts.q?.trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    if (opts.ftsIds && opts.ftsIds.length > 0) {
      where.push("(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR id IN (SELECT value FROM json_each(?)))");
      params.push(like, like, JSON.stringify(opts.ftsIds));
    } else {
      where.push("(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')");
      params.push(like, like);
    }
  }
  const orderCol = sort === "created" ? "created_at" : sort === "title" ? "lower(title)" : "updated_at";
  const orderDir = sort === "title" ? "ASC" : "DESC";
  const cmp = sort === "title" ? ">" : "<";
  if (opts.cursor !== undefined) {
    const [val, id] = decodeCursor(opts.cursor);
    where.push(`(${orderCol} ${cmp} ? OR (${orderCol} = ? AND id ${cmp} ?))`);
    params.push(val, val, id);
  }
  const rows = db
    .query(`SELECT * FROM artifacts WHERE ${where.join(" AND ")} ORDER BY ${orderCol} ${orderDir}, id ${orderDir} LIMIT ?`)
    .all(...params, opts.limit + 1) as ArtifactRow[];
  const page = rows.slice(0, opts.limit);
  const last = page[page.length - 1];
  const cursorVal = (row: ArtifactRow) => (sort === "created" ? row.created_at : sort === "title" ? row.title.toLowerCase() : row.updated_at);
  return {
    items: page.map(toMeta),
    next: rows.length > opts.limit && last ? encodeCursorValue(cursorVal(last), last.id) : null,
  };
}

function encodeCursorValue(val: string, id: string): string {
  return Buffer.from(JSON.stringify([val, id])).toString("base64url");
}

function decodeCursor(cursor: string): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === "string")) {
      return [value[0] as string, value[1] as string];
    }
  } catch {
    // fall through to the one error below
  }
  throw new BadCursorError();
}

// ---- writes ----

// Title precedence: the page's own <title>, else the one given, else the fallback.
function resolveTitle(page: Uint8Array, given: string | undefined, fallback: string): string {
  return pageTitle(new TextDecoder().decode(page), given ?? fallback);
}

export async function createArtifact(
  db: Database,
  cfg: Config,
  input: CreateInput,
): Promise<{ id: string; version: 1 }> {
  const capabilities = input.capabilities === undefined ? null : parseCapabilities(input.capabilities);
  const incoming = prepareFiles(cfg, input.page, input.files);
  checkFileCount(cfg, incoming.length);
  await localizeIncoming(db, cfg, incoming, input.fetcher);
  const held: string[] = [];
  try {
    const manifest = await storeFiles(cfg, incoming, held);
    const id = newId();
    const now = new Date().toISOString();
    const title = resolveTitle(input.page, input.title, "Untitled");
    let queued = 0;
    const collectionId = input.collectionId ?? null;
    db.transaction(() => {
      db.query(
        "INSERT INTO artifacts (id, owner, title, description, icon, type, collection_id, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
      ).run(id, input.owner, title, input.description ?? null, input.icon ?? null, input.type ?? null, collectionId, now, now);
      if (collectionId !== null) {
        db.query("UPDATE collections SET updated_at = ? WHERE id = ?").run(now, collectionId);
      }
      insertVersion(db, id, 1, input.author, input.label, now, manifest, capabilities);
      queued = enqueueWebhookEventInTx(db, cfg.publicAppOrigin, "artifact.created", {
        artifactId: id,
        title,
        type: input.type ?? null,
        owner: input.owner,
        author: input.author,
        version: 1,
        label: input.label ?? null,
        url: `${cfg.publicAppOrigin}/a/${id}`,
      }, now);
    })();
    reindexArtifact(db, cfg, id);
    emitChange(id, { type: "version", n: 1, author: input.author });
    if (queued > 0) notifyWebhooks();
    return { id, version: 1 };
  } finally {
    releaseBlobs(held);
  }
}

function liveArtifact(db: Database, id: string): ArtifactRow {
  const row = db.query("SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL").get(id) as ArtifactRow | null;
  if (!row) throw new NotFoundError(id);
  return row;
}

// Carries every file of the base version over, drops `remove`, then lays the new files on top.
function nextManifest(base: Manifest, remove: string[], added: Manifest): Manifest {
  const next = { ...base };
  for (const path of remove) delete next[path];
  return { ...next, ...added };
}

// The files whose sha256 differs between the version `from` and `to` (a manifest), in path order;
// null when there is no version `from` to compare with.
function changedSince(db: Database, id: string, from: number, to: Manifest): ChangedFile[] | null {
  const base = getVersion(db, id, from)?.manifest;
  if (!base) return null;
  const paths = [...new Set([...Object.keys(base), ...Object.keys(to)])].sort();
  return paths
    .filter((path) => base[path]?.sha !== to[path]?.sha)
    .map((path) => ({ path, sha256: to[path]?.sha ?? null }));
}

// Each ifMatch path is a path the publish writes or removes: a precondition on anything else checks nothing.
function checkIfMatch(ifMatch: Record<string, string | null>, touched: Set<string>): void {
  for (const path of Object.keys(ifMatch)) {
    safePath(path);
    if (!touched.has(path)) throw new BadPathError(path, "has an ifMatch but the publish neither writes nor removes it");
  }
}

// The live version, once the publish's preconditions hold on it; otherwise the conflict. Per-file
// preconditions replace the whole-version check only when they cover every path the publish touches.
function preconditions(db: Database, id: string, input: PublishInput, perFile: boolean): { live: ArtifactRow; base: VersionRecord } {
  const live = liveArtifact(db, id);
  if (!perFile && live.current_version !== input.baseVersion) throw conflict(db, id, live.current_version);
  const base = getVersion(db, id, live.current_version)!;
  if (input.ifMatch) {
    const paths = Object.entries(input.ifMatch)
      .map(([path, expected]) => ({ path, expected, actual: base.manifest[path]?.sha ?? null }))
      .filter((p) => p.expected !== p.actual);
    if (paths.length > 0) {
      const changed = perFile ? changedSince(db, id, input.baseVersion, base.manifest) : null;
      throw new ConflictError(live.current_version, base.manifest, { paths, ...(changed ? { changed } : {}) });
    }
  }
  return { live, base };
}

export async function publishVersion(
  db: Database,
  cfg: Config,
  id: string,
  input: PublishInput,
): Promise<PublishResult> {
  const capabilities = input.capabilities === undefined ? undefined : parseCapabilities(input.capabilities);
  const remove = (input.remove ?? []).map(safePath);
  if (remove.includes(INDEX_FILE)) throw new BadPathError(INDEX_FILE, "the page cannot be removed");
  const touched = new Set([...(input.page ? [INDEX_FILE] : []), ...input.files.map((f) => f.path), ...remove]);
  if (input.ifMatch) checkIfMatch(input.ifMatch, touched);
  const ifMatch = input.ifMatch;
  const perFile = ifMatch !== undefined && touched.size > 0 && [...touched].every((path) => Object.hasOwn(ifMatch, path));

  // Cheap refusals first, from the version as it stands now; the commit below checks again, in the
  // same transaction as the insert, so nothing can land between the check and the write.
  const early = preconditions(db, id, input, perFile);
  const incoming = prepareFiles(cfg, input.page, input.files, input.strict);
  const projected = nextManifest(
    early.base.manifest,
    remove,
    Object.fromEntries(incoming.map((f) => [f.path, { sha: "", size: 0, type: f.type }])),
  );
  checkFileCount(cfg, Object.keys(projected).length);
  await localizeIncoming(db, cfg, incoming, input.fetcher);

  const held: string[] = [];
  try {
    const added = await storeFiles(cfg, incoming, held);
    let queued = 0;
    const resetConsents: { viewer: string; capability: "files" | "mcp" }[] = [];
    const result = db.transaction((): PublishResult => {
      const { live, base } = preconditions(db, id, input, perFile);
      const manifest = nextManifest(base.manifest, remove, added);
      checkFileCount(cfg, Object.keys(manifest).length);
      const n = live.current_version + 1;
      input.beforeCommit?.(n);
      const now = new Date().toISOString();
      const prevCaps = getVersion(db, id, live.current_version)?.capabilities ?? null;
      const nextCaps = capabilities ?? base.capabilities;
      insertVersion(db, id, n, input.author, input.label, now, manifest, nextCaps);
      // Reset previously "granted" consent (preserving "denied") if a new version changes or removes
      // the declared `files` root/path or widens/removes `mcp` servers/tools, so auto-reload onto v2
      // can never silently inherit access to a broader target.
      const prevFiles = declaredFilesTarget(configOf(prevCaps, "files"));
      const nextFiles = declaredFilesTarget(configOf(nextCaps, "files"));
      if (prevFiles !== null && !filesTargetsEqual(prevFiles, nextFiles)) {
        const rows = db
          .query("SELECT viewer FROM capability_consents WHERE artifact_id = ? AND capability = 'files' AND state = 'granted'")
          .all(id) as { viewer: string }[];
        if (rows.length > 0) {
          db.query("DELETE FROM capability_consents WHERE artifact_id = ? AND capability = 'files' AND state = 'granted'").run(id);
          for (const row of rows) resetConsents.push({ viewer: row.viewer, capability: "files" });
        }
      }
      const prevMcp = parseAllowlist(configOf(prevCaps, "mcp"));
      const nextMcp = parseAllowlist(configOf(nextCaps, "mcp"));
      if (mcpScopeChangedForConsent(prevMcp, nextMcp)) {
        const rows = db
          .query("SELECT viewer FROM capability_consents WHERE artifact_id = ? AND capability = 'mcp' AND state = 'granted'")
          .all(id) as { viewer: string }[];
        if (rows.length > 0) {
          db.query("DELETE FROM capability_consents WHERE artifact_id = ? AND capability = 'mcp' AND state = 'granted'").run(id);
          for (const row of rows) resetConsents.push({ viewer: row.viewer, capability: "mcp" });
        }
      }
      const title = input.page ? resolveTitle(input.page, input.title, live.title) : (input.title ?? live.title);
      db.query(
        "UPDATE artifacts SET current_version = ?, updated_at = ?, title = ?, description = ?, icon = ? WHERE id = ?",
      ).run(n, now, title, input.description ?? live.description, input.icon ?? live.icon, id);
      queued = enqueueWebhookEventInTx(db, cfg.publicAppOrigin, "artifact.version_created", {
        artifactId: id,
        title,
        type: live.type,
        owner: live.owner,
        author: input.author,
        version: n,
        label: input.label ?? null,
        url: `${cfg.publicAppOrigin}/a/${id}`,
      }, now);
      if (!ifMatch) return { version: n };
      const shas = Object.fromEntries(Object.entries(added).map(([path, entry]) => [path, entry.sha]));
      const changed = perFile ? changedSince(db, id, input.baseVersion, base.manifest) : null;
      return { version: n, shas, ...(changed ? { changed } : {}) };
    }).immediate(); // the write lock is taken before the preconditions are read, so another process cannot land between them
    for (const r of resetConsents) {
      emitChange(id, { type: "consent", viewer: r.viewer, capability: r.capability, state: "prompt" });
    }
    reindexArtifact(db, cfg, id);
    emitChange(id, { type: "version", n: result.version, author: input.author });
    if (queued > 0) notifyWebhooks();
    return result;
  } finally {
    releaseBlobs(held);
  }
}

function conflict(db: Database, id: string, live: number): ConflictError {
  return new ConflictError(live, getVersion(db, id, live)!.manifest);
}

// ---- trash ----

export type ArtifactEventContext = { publicAppOrigin: string; by: string };

export function trashArtifact(db: Database, id: string, event?: ArtifactEventContext): void {
  const now = new Date().toISOString();
  let queued = 0;
  db.transaction(() => {
    const before = db.query("SELECT title, deleted_at FROM artifacts WHERE id = ?").get(id) as { title: string; deleted_at: string | null } | null;
    if (before === null) throw new NotFoundError(id);
    db.query("UPDATE artifacts SET deleted_at = COALESCE(deleted_at, ?), access_epoch = access_epoch + 1 WHERE id = ?").run(now, id);
    if (event !== undefined && before.deleted_at === null) {
      queued = enqueueWebhookEventInTx(db, event.publicAppOrigin, "artifact.trashed", {
        artifactId: id,
        title: before.title,
        by: event.by,
        url: `${event.publicAppOrigin}/a/${id}`,
      }, now);
    }
  }).immediate();
  removeArtifactFromSearch(db, id);
  emitChange(id, { type: "access" });
  if (queued > 0) notifyWebhooks();
}

export function restoreArtifact(db: Database, id: string, event?: ArtifactEventContext): void {
  const now = new Date().toISOString();
  let queued = 0;
  db.transaction(() => {
    const before = db.query("SELECT title, deleted_at FROM artifacts WHERE id = ?").get(id) as { title: string; deleted_at: string | null } | null;
    if (before === null) throw new NotFoundError(id);
    db.query("UPDATE artifacts SET deleted_at = NULL, access_epoch = access_epoch + 1 WHERE id = ?").run(id);
    if (event !== undefined && before.deleted_at !== null) {
      queued = enqueueWebhookEventInTx(db, event.publicAppOrigin, "artifact.restored", {
        artifactId: id,
        title: before.title,
        by: event.by,
        url: `${event.publicAppOrigin}/a/${id}`,
      }, now);
    }
  }).immediate();
  emitChange(id, { type: "access" });
  if (queued > 0) notifyWebhooks();
}

// Deletes artifacts trashed more than 30 days before `now`, then every blob nothing refers to.
// A blob is kept while any remaining version (its files or its thumbnail), asset (or its poster) or CDN cache entry names it,
// or while a publish in this process is still committing it. Unreferenced blobs younger than a day
// are kept too, so a publish that died mid-way is collected on a later run, not under its feet.
export function purgeTrash(db: Database, cfg: Config, now: Date): { artifacts: number; blobs: number } {
  const cutoff = new Date(now.getTime() - TRASH_DAYS * DAY_MS).toISOString();
  // RETURNING gives the true count; `changes` would include rows removed by ON DELETE CASCADE.
  const artifacts = db.query("DELETE FROM artifacts WHERE deleted_at IS NOT NULL AND deleted_at < ? RETURNING id").all(cutoff).length;

  const referenced = new Set<string>();
  const collect = (sql: string) => {
    for (const row of db.query(sql).all() as { sha: string | null }[]) if (row.sha) referenced.add(row.sha);
  };
  collect("SELECT DISTINCT json_extract(j.value, '$.sha') AS sha FROM versions v, json_each(v.manifest) j");
  collect("SELECT thumb_sha AS sha FROM versions");
  collect("SELECT sha FROM assets");
  collect("SELECT poster_sha AS sha FROM assets");
  collect("SELECT original_sha AS sha FROM assets");
  collect("SELECT sha FROM cdn_cache");

  const graceCutoff = now.getTime() - ORPHAN_GRACE_MS;
  let blobs = 0;
  const root = `${cfg.dataDir}/blobs`;
  if (!existsSync(root)) return { artifacts, blobs };
  for (const shard of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    for (const name of readdirSync(`${root}/${shard.name}`)) {
      if (!SHA_NAME.test(name) || referenced.has(name) || inFlight.has(name)) continue;
      const path = blobPath(cfg.dataDir, name);
      if (statSync(path).mtimeMs >= graceCutoff) continue;
      unlinkSync(path);
      blobs++;
    }
  }
  return { artifacts, blobs };
}
