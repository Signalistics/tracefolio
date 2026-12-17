// What the folio commands do, as plain functions over a FolioClient: they decide, validate and call
// the API, and return values. The command line (folio.ts) parses flags and prints; the MCP server
// calls the same functions. Imports no server code beyond the pure rules, so the CLI still compiles
// to one binary.
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { pathProblem } from "../domain/db/paths";
import { DB_LEVELS } from "../domain/db/rules";
import { artifactIdFrom, collectionIdFrom } from "../domain/ids";
import { safePath } from "../domain/paths";
import { isObject } from "../domain/values";
import {
  FolioApiError, type ArtifactSummary, type CollectionInfo, type CommentView, type Details, type FileUpload, type FolioClient, type Grant, type ThreadView, type WaitingItem,
} from "./client";
import { loadState, recordPublish, type Env, type Published } from "./state";

const LIVE_DIR = ".folio-live";

export class UsageError extends Error {}

export const SHARE_LEVELS: readonly string[] = ["view", "comment", "interact", "admin"];
// What a share may be set to: a level, or `none` to take the share back.
export const SHARE_LEVELS_OR_NONE: readonly string[] = [...SHARE_LEVELS, "none"];
// The db levels below the owner's: --as-level can only lower a level, and only the owner is above them all.
export const AS_LEVELS: readonly string[] = DB_LEVELS.filter((level) => level !== "owner");
// What each verb sends as the db capability's method, whether it takes a JSON body, and what it prints.
export const DATA_VERBS: Record<string, { method: string; kind: "document" | "collection"; body: boolean; done?: string }> = {
  get: { method: "get", kind: "document", body: false },
  list: { method: "query", kind: "collection", body: false },
  set: { method: "set", kind: "document", body: true, done: "set" },
  update: { method: "update", kind: "document", body: true, done: "updated" },
  delete: { method: "delete", kind: "document", body: false, done: "deleted" },
};

// A bare id, or a link whose path ends /a/<id> (what publish prints and the viewer shows).
export function artifactId(value: string, what = "an artifact id or a link ending /a/<id>"): string {
  const id = artifactIdFrom(value);
  if (id === null) throw new UsageError(`expected ${what}, got ${JSON.stringify(value)}`);
  return id;
}

// A bare id, or a link whose path ends /c/<id>.
export function collectionId(value: string, what = "a collection id or a link ending /c/<id>"): string {
  const id = collectionIdFrom(value);
  if (id === null) throw new UsageError(`expected ${what}, got ${JSON.stringify(value)}`);
  return id;
}

// ---- files ----

export function requireFile(path: string): string {
  if (!existsSync(path) || !statSync(path).isFile()) throw new UsageError(`no such file: ${path}`);
  return path;
}

// A supporting file: the path it is published under (checked) and the local file it is read from.
export function uploadFor(published: string, local: string): FileUpload {
  try {
    safePath(published);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  return { path: published, data: Bun.file(requireFile(local)) };
}

const existsError = (path: string): FolioApiError => new FolioApiError(0, "exists", `${path} already exists; use --force to overwrite it`);

// Stops before any request when the output path is taken and the caller did not say to overwrite it.
export function refuseExisting(path: string | undefined, force: boolean): void {
  if (path !== undefined && !force && existsSync(path)) throw existsError(path);
}

export function writeNew(path: string, data: Uint8Array, force: boolean): void {
  try {
    writeFileSync(path, data, { flag: force ? "w" : "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw existsError(path);
    throw err;
  }
}

// ---- publish ----

export type PublishOutcome =
  | { kind: "published"; id: string; version: number; url: string }
  | { kind: "conflict"; id: string; live: number; dir: string; why: string };

// A path the server's manifest names, checked here too before it becomes a local file name.
function localLivePath(root: string, published: string): string {
  safePath(published);
  const target = resolve(root, published);
  if (!target.startsWith(root + sep)) throw new Error(`unsafe path ${JSON.stringify(published)}`);
  return target;
}

// Writes the live version's files to <page dir>/.folio-live/<id>/v<live>/ and returns that directory.
// Nothing is ever deleted: the user may be merging in an earlier copy, so a directory that exists is
// left alone and the files go to the next free v<live>-2, v<live>-3, ... The version and the manifest
// come from the server, so they are checked before they become part of a path.
async function saveLive(client: FolioClient, pageDir: string, id: string, live: unknown, manifest: unknown): Promise<{ dir: string; live: number }> {
  if (typeof live !== "number" || !Number.isInteger(live) || live < 1) throw new Error(`the server sent an invalid version ${JSON.stringify(live)}`);
  if (!isObject(manifest)) throw new Error("the server sent an invalid file list");
  const parent = resolve(pageDir, LIVE_DIR, id);
  mkdirSync(parent, { recursive: true });
  let root = "";
  for (let attempt = 1; root === ""; attempt++) {
    const candidate = join(parent, attempt === 1 ? `v${live}` : `v${live}-${attempt}`);
    try {
      mkdirSync(candidate);
      root = candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  for (const path of Object.keys(manifest)) {
    const target = localLivePath(root, path);
    const data = await client.file(id, path, live);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  return { dir: root, live };
}

// Which artifact a publish of `page` updates, and from which version. What was last published from this
// page counts only if it is the artifact named; an entry for a different artifact says nothing about it.
export function publishTarget(env: Env, page: string, urlId: string | undefined, explicitBase: number | undefined): { id?: string; base?: number; known?: Published } {
  const known = loadState(env)[page];
  const id = urlId ?? known?.id;
  const stored = known !== undefined && known.id === id ? known.version : undefined;
  if (id === undefined && explicitBase !== undefined) throw new UsageError("--base needs --url, or a page already published");
  return { id, base: explicitBase ?? stored, known };
}

// `page` is a real path (realpathSync). Creates the artifact, or publishes a new version of the one this
// page was published as. Never overwrites a newer live version: that returns a conflict with the live files saved.
export async function publishPage(
  api: FolioClient, env: Env,
  opts: { page: string; files: FileUpload[]; details: Details; urlId?: string; base?: number },
): Promise<PublishOutcome> {
  const { page, files, details } = opts;
  const { id, base, known } = publishTarget(env, page, opts.urlId, opts.base);
  const pageBlob = Bun.file(page);
  const refuse = async (live: unknown, manifest: unknown, why: string): Promise<PublishOutcome> => {
    const saved = await saveLive(api, dirname(page), id!, live, manifest);
    return { kind: "conflict", id: id!, live: saved.live, dir: saved.dir, why };
  };

  if (id === undefined) {
    const created = await api.create(pageBlob, details, files);
    recordPublish(env, page, { id: created.id, version: created.version });
    return { kind: "published", id: created.id, version: created.version, url: created.url };
  }
  if (base === undefined) {
    // Never guess the live version: the user has not seen it.
    const { live, manifest } = await api.liveManifest(id);
    return refuse(live, manifest, `${id} is at version ${live}, and this page has not published it before.`);
  }
  try {
    const result = await api.publish(id, base, pageBlob, details, files);
    recordPublish(env, page, { id, version: result.version });
    if (details.collectionId !== undefined) {
      await api.moveArtifact(id, details.collectionId);
    }
    return { kind: "published", id, version: result.version, url: result.url };
  } catch (err) {
    if (err instanceof FolioApiError && err.code === "conflict") {
      return refuse(err.body.live, err.body.manifest, `${id} is at version ${err.body.live}, not ${base}.`);
    }
    if (err instanceof FolioApiError && err.status === 404 && known?.id === id) {
      throw new FolioApiError(404, "not_found", `artifact ${id} is gone or in the trash (folio restore ${id}, or publish with a new path)`);
    }
    throw err;
  }
}

// What a conflict tells the person or agent: why, where the live files are, and how to publish again.
// `baseName` is what the caller calls the base-version setting (a flag, or a tool input).
export function conflictMessage(outcome: Extract<PublishOutcome, { kind: "conflict" }>, baseName = "--base"): string {
  return `${outcome.why} The live files are saved in ${outcome.dir}. Merge them into your page, then publish again with ${baseName} ${outcome.live}.`;
}

// ---- list ----

const oneLine = (text: string): string => text.replace(/[\t\r\n]+/g, " ");

// One artifact as one tab-separated line: id, last update, title, link.
export const artifactLine = (a: ArtifactSummary): string => `${a.id}\t${a.updatedAt}\t${oneLine(a.title)}\t${a.url}`;

// One collection as one tab-separated line: id, artifact count, title, link.
export const collectionLine = (c: CollectionInfo): string => `${c.id}\t${c.artifactCount}\t${oneLine(c.title)}\t${c.url}`;

export const moreArtifacts = (limitName = "--limit"): string => `more artifacts match; raise ${limitName} (at most 200)`;

// ---- export ----

// The name from a Content-Disposition header, reduced to a plain file name: whatever directory the
// server (or something in front of it) put in the header is dropped, never followed.
function safeFilename(disposition: string | null): string | null {
  const raw = disposition === null ? undefined : (/filename="([^"]*)"/.exec(disposition) ?? /filename=([^;\s]+)/.exec(disposition))?.[1];
  // eslint-disable-next-line no-control-regex
  const name = raw?.split(/[\\/]/).pop()?.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return name === undefined || name === "" || name === "." || name === ".." ? null : name;
}

// Exports to `out`, or to the server's file name in the current directory. `zippedInsteadOf` names the
// .md path that was asked for when the page has media: the export is a zip, which must not sit under a .md name.
export async function exportToFile(
  api: FolioClient, id: string, format: string, opts: { out?: string; force: boolean },
): Promise<{ path: string; zippedInsteadOf?: string }> {
  const given = opts.out;
  refuseExisting(given, opts.force);
  const exported = await api.exportArtifact(id, format);
  const zippedMd = format === "md" && given !== undefined && /\.md$/i.test(given) && exported.contentType.startsWith("application/zip");
  const zippedCsv = format === "csv" && given !== undefined && /\.csv$/i.test(given) && exported.contentType.startsWith("application/zip");
  const zipped = zippedMd || zippedCsv;
  const path = zippedMd
    ? given.replace(/\.md$/i, ".zip")
    : zippedCsv
      ? given.replace(/\.csv$/i, ".zip")
      : given ?? safeFilename(exported.contentDisposition) ?? `${id}.${format}`;
  writeNew(path, exported.bytes, opts.force);
  return zipped ? { path, zippedInsteadOf: given } : { path };
}

// What was said when the export is a zip (Markdown with media, or multi-sheet CSV), and a single-file name was asked for.
export const zipNote = (exported: { path: string; zippedInsteadOf?: string }): string | undefined =>
  exported.zippedInsteadOf === undefined
    ? undefined
    : /\.csv$/i.test(exported.zippedInsteadOf)
      ? `this artifact has multiple sheets/tables, so the CSV export is a zip: wrote ${exported.path}, not ${exported.zippedInsteadOf}`
      : `this page has media, so the export is a zip with index.md and its files: wrote ${exported.path}, not ${exported.zippedInsteadOf}`;

// ---- share ----

// "user:<name>", "group:<name>" or "everyone": exactly one of the three must be given. `prefix` is
// what the caller puts before the names in its message (the command line's "--").
export function sharePrincipal(who: { user?: string; group?: string; everyone?: boolean }, prefix = ""): string {
  const principals = [
    who.user === undefined ? null : `user:${who.user}`,
    who.group === undefined ? null : `group:${who.group}`,
    who.everyone === true ? "everyone" : null,
  ].filter((p): p is string => p !== null);
  if (principals.length !== 1) throw new UsageError(`name exactly one of ${prefix}user, ${prefix}group, ${prefix}everyone`);
  return principals[0]!;
}

// Checked before anything else, so a bad level never needs a token. `none` removes the grant.
export function checkShareLevel(level: string | undefined): string {
  if (level === undefined || !SHARE_LEVELS_OR_NONE.includes(level)) throw new UsageError(`--level must be one of ${SHARE_LEVELS_OR_NONE.join(", ")}`);
  return level;
}

// Sets one principal's level (`none` removes it), keeping the other grants; returns the grants now in force.
export async function shareWith(api: FolioClient, id: string, principal: string, level: string): Promise<Grant[]> {
  checkShareLevel(level);
  const shown = await api.show(id);
  // Only the owner can read the grants, and replacing them blind would drop the ones not shown.
  if (shown.grants === undefined) throw new FolioApiError(403, "not_owner", "only the owner can change who an artifact is shared with");
  const kept = shown.grants.filter((g) => g.principal !== principal);
  return api.setGrants(id, level === "none" ? kept : [...kept, { principal, level }]);
}

// Sets one principal's level on a collection (`none` removes it), keeping the other grants.
export async function shareCollectionWith(api: FolioClient, id: string, principal: string, level: string): Promise<Grant[]> {
  checkShareLevel(level);
  const shown = await api.showCollection(id);
  if (shown.grants === undefined) throw new FolioApiError(403, "not_owner", "only the collection owner can change who it is shared with");
  const kept = shown.grants.filter((g) => g.principal !== principal);
  return api.setCollectionGrants(id, level === "none" ? kept : [...kept, { principal, level }]);
}

// One grant as one tab-separated line: who, level.
export const grantLine = (g: Grant): string => `${g.principal}\t${g.level}`;

// ---- trash and pins ----

// The commands that take an artifact id and do one thing to it, and the word each reports.
export const ID_ACTIONS: Record<string, { act: (api: FolioClient, id: string) => Promise<void>; done: string }> = {
  delete: { act: (api, id) => api.trash(id), done: "trashed" },
  restore: { act: (api, id) => api.restore(id), done: "restored" },
  pin: { act: (api, id) => api.pin(id), done: "pinned" },
  unpin: { act: (api, id) => api.unpin(id), done: "unpinned" },
};

// Does `verb` (a key of ID_ACTIONS) to the artifact and returns "<done> <id>".
export async function actOnArtifact(api: FolioClient, verb: string, id: string): Promise<string> {
  const action = ID_ACTIONS[verb]!;
  await action.act(api, id);
  return `${action.done} ${id}`;
}

// ---- data ----

function jsonObject(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError("the document must be JSON");
  }
  if (!isObject(parsed)) throw new UsageError("the document must be a JSON object");
  return parsed as Record<string, unknown>;
}

export const DATA_USAGE = "expected <id> get|list|set|update|delete <path> [json]";

export const isDataVerb = (name: string): boolean => Object.hasOwn(DATA_VERBS, name);

// What a verb says when it was given the wrong number of arguments after the verb (the path, then a document if it takes one).
export function dataArityProblem(verbName: string, given: number): string | null {
  if (!isDataVerb(verbName)) return DATA_USAGE;
  const verb = DATA_VERBS[verbName]!;
  if (given === (verb.body ? 2 : 1)) return null;
  return verb.body ? `${verbName} needs <path> and a JSON document` : `${verbName} takes <path> only`;
}

// `doc` is a JSON string (from the command line) or an object. Throws UsageError for anything the server need not see.
// Exported so the command line can reject a bad call before it reads the config.
export function checkDataCall(verbName: string, path: string, opts: { doc?: unknown; asLevel?: string }): { method: string; done?: string; request: Record<string, unknown> } {
  const arity = dataArityProblem(verbName, opts.doc === undefined ? 1 : 2);
  if (arity !== null) throw new UsageError(arity);
  const verb = DATA_VERBS[verbName]!;
  const problem = pathProblem(path, verb.kind);
  if (problem !== null) throw new UsageError(problem);
  if (opts.asLevel !== undefined && !AS_LEVELS.includes(opts.asLevel)) throw new UsageError(`--as-level must be one of ${AS_LEVELS.join(", ")}`);
  const request: Record<string, unknown> = { path, asLevel: opts.asLevel };
  if (verb.body) {
    if (typeof opts.doc === "string") request.data = jsonObject(opts.doc);
    else if (isObject(opts.doc)) request.data = opts.doc;
    else throw new UsageError("the document must be a JSON object");
  }
  return { method: verb.method, done: verb.done, request };
}

// The page's own db capability on the current version, as the agent's user (or a lower level).
export async function dataCall(
  api: FolioClient, id: string, verb: string, path: string, opts: { doc?: unknown; asLevel?: string },
): Promise<{ value: unknown } | { done: string }> {
  const { method, done, request } = checkDataCall(verb, path, opts);
  const version = (await api.show(id)).artifact.currentVersion;
  const value = await api.runtime(id, version, "db", method, [request]);
  return done === undefined ? { value } : { done: `${done} ${path}` };
}

// What a data call prints: what it did, or the JSON value it read.
export const dataText = (result: { value: unknown } | { done: string }): string => ("done" in result ? result.done : JSON.stringify(result.value));

// ---- comments ----

// How long `--wait` pauses between asks. Mutable so a test can shorten it and put it back.
export const COMMENTS_WAIT = { pollMs: 5000 };

// What is done to each piece of text other people wrote (a comment, an author's name, a spot's label,
// an artifact's title) as it goes into a line. The tools wrap it in a tag. The command adds no mark, but
// starts each line of a piece after its first with a tab (an empty one is a lone tab), so a line that
// starts at the left is always the start of a comment, never words inside one.
export type Mark = (text: string) => string;
export const unmarked: Mark = (text) => text.replace(/\n/g, "\n\t");

const countOf = (n: number): string => (n === 1 ? "1 comment" : `${n} comments`);
// State/outcome tag after a model author's name in CLI and MCP readings.
function answerTag(a: NonNullable<CommentView["answer"]>): string {
  if (a.mode === "edit") {
    if (a.state === "answering") return " [editing]";
    if (a.state !== "done") return ` [${a.state}]`;
    if (a.edit?.toVersion !== null && a.edit?.toVersion !== undefined) {
      return a.edit.revertedToVersion !== null
        ? ` [updated to v${a.edit.toVersion}, reverted in v${a.edit.revertedToVersion}]`
        : ` [updated to v${a.edit.toVersion}]`;
    }
    return " [no changes]";
  }
  return a.state !== "done" ? ` [${a.state}]` : "";
}
// A comment as `<author>: <text>`; a model's answer carries its state or edit outcome after the author.
function spoken(c: CommentView, mark: Mark, text: string): string {
  const tag = c.answer !== undefined ? answerTag(c.answer) : "";
  return `${mark(oneLine(c.author.display))}${tag}: ${mark(text)}`;
}

// One thread as one tab-separated line: its number, whether it is open, its spot (the label in quotes,
// or the whole page), the version it was written on, how many comments, `waiting for an agent` when
// it is, and its first comment.
export function threadLine(thread: ThreadView, mark: Mark): string {
  const first = thread.comments[0];
  return [
    `#${thread.n}`,
    thread.resolved === null ? "open" : "resolved",
    thread.anchor === null ? "the whole page" : `"${mark(oneLine(thread.anchor.label))}"`,
    `v${thread.version}`,
    countOf(thread.count),
    ...(thread.waiting ? ["waiting for an agent"] : []),
    ...(first === undefined ? [] : [spoken(first, mark, oneLine(first.text))]),
  ].join("\t");
}

// A thread read whole: its line, then every comment in order with its whole text.
export const threadReading = (thread: ThreadView, mark: Mark): string =>
  [threadLine(thread, mark), ...thread.comments.map((c) => spoken(c, mark, c.text))].join("\n");

// Threads from several artifacts: for each artifact a line naming it (id, title, link, tab-separated),
// then its threads' lines. Artifacts come in the order of their first thread.
export function waitingLines(items: WaitingItem[], mark: Mark): string[] {
  const byArtifact = new Map<string, { artifact: WaitingItem["artifact"]; lines: string[] }>();
  for (const { artifact, thread } of items) {
    const entry = byArtifact.get(artifact.id) ?? { artifact, lines: [] };
    byArtifact.set(artifact.id, entry);
    entry.lines.push(threadLine(thread, mark));
  }
  return [...byArtifact.values()].flatMap(({ artifact, lines }) => [[artifact.id, mark(oneLine(artifact.title)), artifact.url].join("\t"), ...lines]);
}

// Starts a thread on the artifact's live version, read just before. `quote` is words on the page it is about.
export async function addComment(api: FolioClient, id: string, opts: { text: string; quote?: string; forAgent?: boolean }): Promise<ThreadView> {
  const version = (await api.show(id)).artifact.currentVersion;
  return api.startThread(id, {
    text: opts.text, version,
    ...(opts.quote === undefined ? {} : { anchor: { quote: { exact: opts.quote } } }),
    ...(opts.forAgent === true ? { then: "agent" as const } : {}),
  });
}

export const replyComment = (api: FolioClient, id: string, n: number, text: string): Promise<ThreadView> => api.replyToThread(id, n, { text });

export const resolveComment = (api: FolioClient, id: string, n: number, reopen: boolean): Promise<ThreadView> => api.changeThread(id, n, { resolved: !reopen });

const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((done) => {
    if (signal?.aborted === true) return done();
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      done();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });

// Asks what waits for an agent every COMMENTS_WAIT.pollMs until something does, and returns it. Aborting
// the signal ends the wait with nothing.
export async function waitForComments(api: FolioClient, signal?: AbortSignal): Promise<WaitingItem[]> {
  while (signal?.aborted !== true) {
    const items = await api.waiting();
    if (items.length > 0) return items;
    await pause(COMMENTS_WAIT.pollMs, signal);
  }
  return [];
}
