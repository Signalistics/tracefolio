// Bridge: the server's one entry for a page's capability calls, which the viewer shell relays
// (src/ui/bridge.js → POST /api/artifacts/:id/runtime). Decides what a version serves and hands each
// call to its capability's module. The caller has already established that the viewer may view the
// artifact and that the version exists.
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { ACTION_LEVELS, actingUser, atLeast, levelFor, type Action, type Level } from "../domain/access";
import {
  AssetError, assetIdOfRef, assetScopeFor, assetUrl, assetUsage, assetsServed, deleteAsset, listAssets, onlyUploader, type AssetRow,
} from "../domain/assets";
import { getArtifact, getVersion, type Capabilities } from "../domain/artifacts";
import { configOf, declares, publishesItself } from "../domain/capabilities";
import * as dbDomain from "../domain/db";
import { pathProblem } from "../domain/db/paths";
import { checkQuery, type Query } from "../domain/db/query";
import { FilesError, runFilesCall } from "../domain/files";
import { declaredFilesTarget, filesTargetsEqual } from "../domain/files/rules";
import type { Viewer } from "../domain/identity";
import { artifactIdFrom } from "../domain/ids";
import { McpBrokerError, runMcpCall } from "../domain/mcp-broker";
import { intersectAllowlists, parseAllowlist } from "../domain/mcp/rules";
import { meFor, profilesFor, scopesFor, searchPeople } from "../domain/people";
import { requiresConsent } from "../domain/permissions";
import { StorageError, applyStorageOps, isTabId, parseStorageOps, type StorageArea } from "../domain/storage";
import { isObject } from "../domain/values";
import { CallError, invalidArgument } from "./errors";
import { permissionsCall } from "./permissions";

export type Call = { cap: string; method: string; args: unknown[] };

// When a version serves each capability, in the order `serve` lists them. A capability added later
// gets its line here and its case in `dispatch`. The internal call names (`runtime`, `storage`) are
// never listed: a page cannot `use()` them.
// `when` is asked of the version shown (`caps`), the viewer's `level`, and the current version's declaration (`current`).
const SERVED: [name: string, when: (caps: Capabilities | null, level: Level | null, current: Capabilities | null) => boolean][] = [
  ["permissions", () => true],
  ["user", () => true], // isOwner, canEdit and can need no declaration; what else it shows follows the scopes
  // metadata needs no declaration, and publish answers not_granted rather than null; `self` is the old name.
  ["artifact", () => true],
  ["self", () => true],
  ["db", (caps) => declares(caps, "db")],
  ["assets", assetsServed], // declared, and the viewer may upload (an editor, or a Contributor where the current version declares upload: "interact")
  ["downloads", (caps) => declares(caps, "downloads")],
  ["room", (caps, _level, current) => declares(caps, "room") && declares(current, "room")],
  ["sample", (caps, _level, current) => declares(caps, "sample") && declares(current, "sample")],
  ["tts", (caps, _level, current) => declares(caps, "tts") && declares(current, "tts")],
  ["dictation", (caps, _level, current) => declares(caps, "dictation") && declares(current, "dictation")],
  ["camera", (caps, _level, current) => declares(caps, "camera") && declares(current, "camera")],
  ["location", (caps, _level, current) => declares(caps, "location") && declares(current, "location")],
  ["screen", (caps, _level, current) => declares(caps, "screen") && declares(current, "screen")],
  ["motion", (caps, _level, current) => declares(caps, "motion") && declares(current, "motion")],
  [
    "files",
    (caps, _level, current) =>
      filesTargetsEqual(declaredFilesTarget(configOf(caps, "files")), declaredFilesTarget(configOf(current, "files"))),
  ],
  [
    "mcp",
    (caps, _level, current) =>
      intersectAllowlists(parseAllowlist(configOf(caps, "mcp")), parseAllowlist(configOf(current, "mcp"))).size > 0,
  ],
];

export function serveList(db: Database, viewer: Viewer, artifactId: string, v: number, opts: { exported?: boolean } = {}): string[] {
  const caps = getVersion(db, artifactId, v)?.capabilities ?? null;
  const level = levelFor(db, viewer, artifactId);
  const current = getVersion(db, artifactId, undefined)?.capabilities ?? null;
  return SERVED
    .filter(([name, when]) => {
      if (opts.exported && (name === "room" || requiresConsent(name))) return false;
      if (requiresConsent(name) && viewer.kind !== "user") return false;
      return when(caps, level, current);
    })
    .map(([name]) => name);
}

// Whether the page of version v may publish itself. The shell makes the publish (src/ui/bridge.js), on
// the versions route, which holds the viewer to the level publishing needs.
function pagePublishes(db: Database, artifactId: string, v: number): boolean {
  return publishesItself(getVersion(db, artifactId, v)?.capabilities ?? null);
}

// What the viewer shell (or an export's binding) tells a page about its view: the runtime's Init. An
// exported copy cannot publish itself, connect to a live room, call a model, or synthesize speech.
export function initFor(db: Database, viewer: Viewer, artifactId: string, v: number, opts: { exported: boolean }) {
  if (levelFor(db, viewer, artifactId) === null) throw new CallError("revoked", "this view's access was withdrawn");
  return { artifactId, version: v, serve: serveList(db, viewer, artifactId, v, opts), publish: !opts.exported && pagePublishes(db, artifactId, v) };
}

// A call as the page sent it, checked for shape only; each capability checks its own arguments.
export function parseCall(body: unknown): Call {
  const { cap, method, args } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof cap !== "string" || typeof method !== "string" || !Array.isArray(args)) {
    throw invalidArgument("a call is {cap, method, args} with args an array");
  }
  return { cap, method, args };
}

// The refusal every capability gives a write made through a read-only caller (an exported copy of a page).
const cannotChange = (what: string) => new CallError("not_granted", `this copy of the page cannot change its ${what}`);

// `readOnly` is for callers that may not change anything (an exported copy of a page); the
// capabilities that write honour it.
export async function dispatch(
  db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, call: Call, opts: { readOnly: boolean; signal?: AbortSignal },
): Promise<unknown> {
  // A browser's storage is not a capability: no declaration, no grant, nothing for a page to use().
  if (call.cap === "storage") return storageCall(db, viewer, artifactId, call, opts.readOnly);
  const serve = serveList(db, viewer, artifactId, v, { exported: opts.readOnly });
  if (!serve.includes(call.cap)) throw new CallError("unavailable", `${JSON.stringify(call.cap)} is not served on this view`);
  switch (call.cap) {
    case "permissions":
      return permissionsCall(db, viewer, artifactId, call.method, call.args, serve);
    case "user":
      return userCall(db, cfg, viewer, artifactId, v, call);
    case "db":
      return dbCall(db, cfg, viewer, artifactId, v, call, opts.readOnly);
    case "artifact":
    case "self":
      return artifactCall(db, viewer, call, opts.readOnly);
    case "assets":
      return assetsCall(db, cfg, viewer, artifactId, call, opts.readOnly);
    case "files":
      return filesCall(db, cfg, viewer, artifactId, v, call);
    case "mcp":
      return mcpCall(db, cfg, viewer, artifactId, v, call, opts.signal);
    default:
      throw new CallError("unavailable", `${JSON.stringify(call.cap)} is not available yet`);
  }
}

function filesCall(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, { method, args }: Call): unknown {
  try {
    return runFilesCall(db, cfg, viewer, artifactId, v, method, args);
  } catch (err) {
    if (err instanceof FilesError) throw new CallError(err.code, err.message);
    throw err;
  }
}

async function mcpCall(
  db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, { method, args }: Call, signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await runMcpCall(db, cfg, viewer, artifactId, v, method, args, { signal });
  } catch (err) {
    if (err instanceof McpBrokerError) throw new CallError(err.code, err.message);
    throw err;
  }
}

// The `user` capability: the people rules are src/domain/people.ts; this checks arguments and maps the
// call. The page-side namespace (runtime/src/caps/user.ts) derives the one-field reads from `me`.
function userCall(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, { method, args }: Call): unknown {
  const scopes = scopesFor(db, artifactId);
  switch (method) {
    case "me":
      if (args.length > 0) throw invalidArgument("me takes no arguments");
      return meFor(db, cfg, viewer, artifactId, scopes);
    case "can": {
      // Folio always answers (null would mean it told the page nothing, and then every name would be
      // null): "data.write" from the db rules, the other names from the action table the routes
      // enforce, and false for any name it does not know. A call here always has a viewer.
      if (args.length !== 1 || typeof args[0] !== "string") throw invalidArgument("can takes one capability name");
      const [name] = args;
      if (name === "data.write") return asCallError(() => dbDomain.canWriteShared(db, cfg, viewer, artifactId, v));
      return Object.hasOwn(ACTION_LEVELS, name) && atLeast(levelFor(db, viewer, artifactId), ACTION_LEVELS[name as Action]);
    }
    case "profiles": {
      const [ids] = args;
      if (args.length !== 1 || !Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw invalidArgument("profiles takes an array of ids");
      return profilesFor(db, cfg, viewer, artifactId, ids, scopes);
    }
    case "search": {
      if (args.length !== 1 || typeof args[0] !== "string") throw invalidArgument("search takes a query string");
      return searchPeople(db, cfg, viewer, artifactId, args[0], scopes);
    }
    default:
      throw invalidArgument(`user has no method ${JSON.stringify(method)}`);
  }
}

// The `artifact` capability's one server call (runtime/types/artifact.d.ts): metadata. Its
// publish is made by the shell on the versions route, and edit and sync never leave the page.
const MAX_METADATA = 200; // distinct artifacts per call; any after that get the empty answer
const NO_METADATA = Object.freeze({ id: "", title: "", type: null });

function artifactCall(db: Database, viewer: Viewer, { method, args }: Call, readOnly: boolean): unknown {
  if (readOnly && method === "publish") throw cannotChange("versions");
  if (method !== "metadata") throw invalidArgument(`artifact has no method ${JSON.stringify(method)} on the server`);
  const [refs] = args;
  if (args.length !== 1 || !Array.isArray(refs) || !refs.every((r) => typeof r === "string")) throw invalidArgument("metadata takes an array of ids or links");
  const asked = new Set<string>();
  // One answer per input, keyed by the input. An artifact the viewer cannot open (absent, trashed, not
  // shared with them) gets the same answer as an input that names none, so it tells nothing.
  return Object.fromEntries(refs.map((ref: string) => {
    const id = artifactIdFrom(ref);
    if (id === null || (!asked.has(id) && asked.size >= MAX_METADATA)) return [ref, NO_METADATA];
    asked.add(id);
    if (levelFor(db, viewer, id) === null) return [ref, NO_METADATA];
    const artifact = getArtifact(db, id)!;
    return [ref, { id, title: artifact.title, type: artifact.type }];
  }));
}

// The `db` capability (runtime/types/db.d.ts): every argument is checked here, so the db
// domain (src/domain/db/index.ts), which applies the access rules, only ever sees well-formed calls.
// Each method takes one object; `asLevel` may ride on any of them. A document body, a holder's type
// and a lease length are the store's to check (its one rule for each), wherever they come from.
const DB_KEYS: Record<string, readonly string[]> = {
  get: ["path"],
  query: ["path", "where", "orderBy", "limit"],
  set: ["path", "data"],
  update: ["path", "data"],
  delete: ["path"],
  acquire: ["path", "holder", "ttlMs", "data"],
};
const DB_WRITES: ReadonlySet<string> = new Set(["set", "update", "delete", "acquire"]);
// claude.ai names no size; a holder is stored with each lease, so it gets a path segment's.
const MAX_HOLDER_BYTES = 200;

function dbCall(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, { method, args }: Call, readOnly: boolean): unknown {
  const keys = Object.hasOwn(DB_KEYS, method) ? DB_KEYS[method]! : null;
  if (keys === null) throw invalidArgument(`db has no method ${JSON.stringify(method)}`);
  const [req] = args;
  if (args.length !== 1 || !isObject(req)) throw invalidArgument(`${method} takes one object`);
  for (const key of Object.keys(req)) {
    if (key !== "asLevel" && !keys.includes(key)) throw invalidArgument(`${method} takes no ${JSON.stringify(key)}`);
  }
  const problem = pathProblem(req.path, method === "query" ? "collection" : "document");
  if (problem !== null) throw invalidArgument(problem);
  const path = req.path as string;
  const levels: readonly unknown[] = dbDomain.DB_LEVELS;
  if (req.asLevel !== undefined && !levels.includes(req.asLevel)) throw invalidArgument(`asLevel must be one of ${levels.join(", ")}`);
  const acting = { path, asLevel: req.asLevel as dbDomain.DbLevel | undefined };
  if (readOnly && DB_WRITES.has(method)) throw cannotChange("data");
  return asCallError(() => {
    switch (method) {
      case "get":
        return dbDomain.get(db, cfg, viewer, artifactId, v, acting);
      case "query": {
        const q = { where: req.where, orderBy: req.orderBy, limit: req.limit } as Query;
        checkQuery(q); // before any document is read
        return dbDomain.query(db, cfg, viewer, artifactId, v, { ...acting, ...q });
      }
      case "set":
        dbDomain.set(db, cfg, viewer, artifactId, v, { ...acting, data: req.data });
        return null;
      case "update":
        dbDomain.update(db, cfg, viewer, artifactId, v, { ...acting, data: req.data });
        return null;
      case "delete":
        dbDomain.remove(db, cfg, viewer, artifactId, v, acting);
        return null;
      default: {
        const { holder, ttlMs, data } = req;
        // Only the size is checked here; the store refuses a holder that is not a non-empty string, and a bad ttlMs.
        if (typeof holder === "string" && Buffer.byteLength(holder) > MAX_HOLDER_BYTES) {
          throw invalidArgument(`acquire's holder may be at most ${MAX_HOLDER_BYTES} bytes`);
        }
        return dbDomain.acquire(db, cfg, viewer, artifactId, v, { ...acting, holder, ttlMs, data });
      }
    }
  });
}

// The db domain refuses with a DbError; the page reads its code unchanged.
function asCallError<T>(run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof dbDomain.DbError) throw new CallError(err.code, err.message);
    throw err;
  }
}

// The `assets` capability's server calls (runtime/types/assets.d.ts): list and delete. An
// upload carries a Blob, so the shell makes it on the assets route, as the viewer (src/ui/bridge.js); an
// export has no shell, so its upload arrives here and is refused as the write it is. (`downloads.save` is
// not a server write, and is simply not served here.)
// Which assets a viewer reaches is the domain's scope (src/domain/assets.ts); serving `assets` has
// already established they have one.
function assetsCall(db: Database, cfg: Config, viewer: Viewer, artifactId: string, { method, args }: Call, readOnly: boolean): unknown {
  const invalid = (message: string) => new CallError("invalid_request", message);
  const scope = assetScopeFor(db, viewer, artifactId)!;
  const asAsset = (a: AssetRow) => ({ id: a.id, url: assetUrl(cfg, a.id), contentType: a.contentType, sizeBytes: a.size, createdAt: a.createdAt });
  switch (method) {
    case "list":
      if (args.length > 0) throw invalid("list takes no arguments");
      return { assets: listAssets(db, artifactId, onlyUploader(scope, viewer)).map(asAsset), usage: assetUsage(db, cfg, artifactId) };
    case "delete": {
      // The id, or the url a listing or an upload gave.
      const ref = args[0];
      const id = typeof ref === "string" ? assetIdOfRef(cfg, ref) : null;
      if (args.length !== 1 || id === null) throw invalid("delete takes an asset id, or its url");
      if (readOnly) throw cannotChange("assets");
      try {
        return { deleted: deleteAsset(db, artifactId, id, onlyUploader(scope, viewer)) };
      } catch (err) {
        if (err instanceof AssetError) throw new CallError(err.code, err.message); // not_uploader is the page API's own code
        throw err;
      }
    }
    case "upload":
      if (readOnly) throw cannotChange("assets");
      throw invalid("upload is made by the viewer shell, not through the bridge");
    default:
      throw invalid(`assets has no method ${JSON.stringify(method)} on the server`);
  }
}

// The runtime's one storage call, `write(area, tab, ops)`: the changes the page made to its localStorage or
// sessionStorage since its last write, by key (the runtime keeps the areas; src/domain/storage.ts holds the
// rows, applies the ops together and holds the size rule). It is the
// acting user's own area, so there is nothing to grant. `tab` is the browser tab the shell named in the
// frame's address, null when the page was not given one.
function storageCall(db: Database, viewer: Viewer, artifactId: string, { method, args }: Call, readOnly: boolean): null {
  if (method !== "write") throw invalidArgument(`storage has no method ${JSON.stringify(method)}`);
  const [area, tab, ops] = args;
  if (args.length !== 3 || (area !== "local" && area !== "session")) throw invalidArgument('write takes "local" or "session", a tab id or null, and a list of ops');
  if (tab !== null && !isTabId(tab)) throw invalidArgument("the tab is a 22-character id, or null");
  if (readOnly) throw cannotChange("storage");
  try {
    applyStorageOps(db, actingUser(viewer), artifactId, area as StorageArea, tab, parseStorageOps(ops));
  } catch (err) {
    if (err instanceof StorageError) throw new CallError(err.code, err.message);
    throw err;
  }
  return null;
}

// An export's one entry: its binding hands the page's call here, and the answer is data (puppeteer would
// turn a thrown error into a bare message, losing the code the page reads). Always read-only, and for the
// one artifact, version and viewer the export was started for: the page names none of them. An export has
// no shell to hand the page its Init, so `runtime.init` is answered here and nowhere else.
export type ExportAnswer = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; [key: string]: unknown } };

export async function answerExportCall(
  db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number, raw: { cap: unknown; method: unknown; args: unknown },
): Promise<ExportAnswer> {
  try {
    const call = parseCall(raw);
    if (call.cap === "runtime") return { ok: true, value: exportInit(db, viewer, artifactId, v, call) };
    return { ok: true, value: await dispatch(db, cfg, viewer, artifactId, v, call, { readOnly: true }) };
  } catch (err) {
    if (err instanceof CallError) return { ok: false, error: { ...err.extra, code: err.code, message: err.message } };
    console.error("export call:", err);
    return { ok: false, error: { code: "upstream_error", message: "internal error" } };
  }
}

function exportInit(db: Database, viewer: Viewer, artifactId: string, v: number, { method, args }: Call): unknown {
  if (method !== "init") throw invalidArgument(`runtime has no method ${JSON.stringify(method)}`);
  if (args.length > 0) throw invalidArgument("init takes no arguments");
  return initFor(db, viewer, artifactId, v, { exported: true });
}
