// folio: the command line agents use to publish pages to Folio. It parses arguments, calls the API
// through FolioClient, and prints; the rules live on the server. It is compiled to a single binary,
// so it imports no server code (only the pure path and media-type rules).
// Exit codes: 0 ok, 1 failure, 2 usage error, 3 conflict (live files saved for a merge).
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { pathProblem } from "../domain/db/paths";
import { DB_LEVELS } from "../domain/db/rules";
import { artifactIdFrom } from "../domain/ids";
import { mediaType } from "../domain/mediatype";
import { safePath } from "../domain/paths";
import { isObject } from "../domain/values";
import { FolioApiError, FolioClient, type Details, type FileUpload } from "./client";
import { importClaudeDir, summarize } from "./importclaude";
import { ConfigError, loadConfig, loadState, recordPublish } from "./state";

const USAGE = `usage:
  folio publish <page> [--file pub/path=local/path]... [--title t] [--description d] [--icon i]
                       [--label l] [--url <id|link>] [--base <n>] [--capabilities <json>]
  folio list [--scope mine|shared|all] [--q text] [--limit n] [--json]
  folio read <id> [--path p] [--version n] [-o file [--force]]
  folio delete <id>            folio restore <id>
  folio pin <id>               folio unpin <id>
  folio asset <id> <file>...
  folio export <id> --format pdf|png|md|html|zip [-o out] [--force]
  folio share <id> (--user name | --group g | --everyone) --level view|comment|interact|admin|none
  folio import <bundle.zip>
  folio data <id> get|list|set|update|delete <path> [json] [--as-level view|interact|admin]
  folio import-claude <dir> [--dry-run]
config: $FOLIO_CONFIG or ~/.config/folio, cli.json {server, token}; FOLIO_SERVER, FOLIO_TOKEN override
exit: 0 ok, 1 failure, 2 usage, 3 conflict`;

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const EXIT_CONFLICT = 3;
const LIVE_DIR = ".folio-live";
const LEVELS = ["view", "comment", "interact", "admin"];

class UsageError extends Error {}

export type Io = { out: (text: string) => void; err: (text: string) => void; bytes: (data: Uint8Array) => void };
type Env = Record<string, string | undefined>;
type Opts = Record<string, string | boolean | (string | boolean)[] | undefined>;
type Spec = Record<string, { type: "string" | "boolean"; multiple?: boolean; short?: string }>;

// ---- argument parsing ----

function parse(args: string[], options: Spec): { values: Opts; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
    return { values: values as Opts, positionals };
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

function positiveInt(value: string, name: string): number {
  if (!/^[1-9]\d{0,15}$/.test(value)) throw new UsageError(`${name} must be a positive integer, got ${JSON.stringify(value)}`);
  return Number(value);
}

// A bare id, or a link whose path ends /a/<id> (what publish prints and the viewer shows).
function artifactId(value: string, what = "an artifact id or a link ending /a/<id>"): string {
  const id = artifactIdFrom(value);
  if (id === null) throw new UsageError(`expected ${what}, got ${JSON.stringify(value)}`);
  return id;
}

function exactly(positionals: string[], count: number, what: string): string[] {
  if (positionals.length !== count) throw new UsageError(`expected ${what}`);
  return positionals;
}

function requireFile(path: string): string {
  if (!existsSync(path) || !statSync(path).isFile()) throw new UsageError(`no such file: ${path}`);
  return path;
}

function str(values: Opts, name: string): string | undefined {
  const v = values[name];
  return typeof v === "string" ? v : undefined;
}

// ---- publish ----

// "pub/path=local/path", split on the first "=" so a local path may contain one.
function parseFileFlag(spec: string): FileUpload {
  const eq = spec.indexOf("=");
  if (eq <= 0 || eq === spec.length - 1) throw new UsageError(`--file needs pub/path=local/path, got ${JSON.stringify(spec)}`);
  const path = spec.slice(0, eq);
  try {
    safePath(path);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  return { path, data: Bun.file(requireFile(spec.slice(eq + 1))) };
}

function parseDetails(values: Opts): Details {
  const details: Details = {};
  for (const key of ["title", "description", "icon", "label"] as const) details[key] = str(values, key);
  const raw = str(values, "capabilities");
  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UsageError("--capabilities must be JSON");
    }
    if (!isObject(parsed)) throw new UsageError("--capabilities must be a JSON object");
    details.capabilities = parsed as Record<string, unknown>;
  }
  return details;
}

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
async function saveLive(client: FolioClient, pageDir: string, id: string, live: unknown, manifest: unknown): Promise<string> {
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
  return root;
}

async function publish(args: string[], env: Env, io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, {
    file: { type: "string", multiple: true }, title: { type: "string" }, description: { type: "string" }, icon: { type: "string" },
    label: { type: "string" }, url: { type: "string" }, base: { type: "string" }, capabilities: { type: "string" },
  });
  const [pageArg] = exactly(positionals, 1, "one <page>");
  const page = realpathSync(requireFile(pageArg!));
  const files = ((values.file as string[] | undefined) ?? []).map(parseFileFlag);
  const details = parseDetails(values);
  const urlId = str(values, "url") === undefined ? undefined : artifactId(str(values, "url")!, "--url as an artifact id or a link ending /a/<id>");
  const explicitBase = str(values, "base") === undefined ? undefined : positiveInt(str(values, "base")!, "--base");

  // What was last published from this page; an entry for a different artifact than --url names says nothing about it.
  const known = loadState(env)[page];
  const id = urlId ?? known?.id;
  const stored = known !== undefined && known.id === id ? known.version : undefined;
  if (id === undefined && explicitBase !== undefined) throw new UsageError("--base needs --url, or a page already published");

  const api = client();
  const pageBlob = Bun.file(page);
  const pageDir = dirname(page);
  const refuse = async (live: unknown, manifest: unknown, why: string): Promise<number> => {
    const dir = await saveLive(api, pageDir, id!, live, manifest);
    io.err(`folio: conflict: ${why} The live files are saved in ${dir}. Merge them into your page, then publish again with --base ${live}.\n`);
    return EXIT_CONFLICT;
  };

  if (id === undefined) {
    const created = await api.create(pageBlob, details, files);
    recordPublish(env, page, { id: created.id, version: created.version });
    io.out(created.url + "\n");
    return 0;
  }
  const base = explicitBase ?? stored;
  if (base === undefined) {
    // Never guess the live version: the user has not seen it.
    const { live, manifest } = await api.liveManifest(id);
    return refuse(live, manifest, `${id} is at version ${live}, and this page has not published it before.`);
  }
  try {
    const result = await api.publish(id, base, pageBlob, details, files);
    recordPublish(env, page, { id, version: result.version });
    io.out(result.url + "\n");
    return 0;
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

// ---- the other commands ----

const oneLine = (text: string): string => text.replace(/[\t\r\n]+/g, " ");

async function list(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { scope: { type: "string" }, q: { type: "string" }, limit: { type: "string" }, json: { type: "boolean" } });
  exactly(positionals, 0, "no arguments");
  const limit = str(values, "limit") === undefined ? undefined : positiveInt(str(values, "limit")!, "--limit");
  const result = await client().list({ scope: str(values, "scope"), q: str(values, "q"), limit });
  if (values.json === true) {
    io.out(JSON.stringify(result) + "\n");
    return 0;
  }
  for (const a of result.items) io.out(`${a.id}\t${a.updatedAt}\t${oneLine(a.title)}\t${a.url}\n`);
  if (result.next !== null) io.err("folio: more artifacts match; raise --limit (at most 200)\n");
  return 0;
}

async function read(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { path: { type: "string" }, version: { type: "string" }, o: { type: "string", short: "o" }, force: { type: "boolean" } });
  const id = artifactId(exactly(positionals, 1, "one <id>")[0]!);
  const version = str(values, "version") === undefined ? undefined : positiveInt(str(values, "version")!, "--version");
  const out = str(values, "o");
  const force = values.force === true;
  if (out !== undefined && !force && existsSync(out)) throw new FolioApiError(0, "exists", `${out} already exists; use --force to overwrite it`);
  const data = await client().file(id, str(values, "path") ?? "index.html", version);
  if (out === undefined) io.bytes(data);
  else writeNew(out, data, force);
  return 0;
}

// delete, restore, pin and unpin: one id, one call, one line saying what happened.
async function byId(args: string[], io: Io, act: (api: FolioClient, id: string) => Promise<void>, done: string, client: () => FolioClient): Promise<number> {
  const id = artifactId(exactly(parse(args, {}).positionals, 1, "one <id>")[0]!);
  await act(client(), id);
  io.out(`${done} ${id}\n`);
  return 0;
}

async function asset(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { positionals } = parse(args, {});
  if (positionals.length < 2) throw new UsageError("expected <id> and at least one <file>");
  const id = artifactId(positionals[0]!);
  const paths = positionals.slice(1).map(requireFile);
  const api = client();
  for (const path of paths) {
    const name = basename(path);
    // Bun.file is read from disk as it is sent, never loaded whole.
    const uploaded = await api.uploadAsset(id, { data: Bun.file(path), filename: name, contentType: mediaType(name, undefined) });
    io.out(uploaded.url + "\n");
    if (uploaded.posterUrl !== null) io.out(uploaded.posterUrl + "\n");
  }
  return 0;
}

// The name from a Content-Disposition header, reduced to a plain file name: whatever directory the
// server (or something in front of it) put in the header is dropped, never followed.
function safeFilename(disposition: string | null): string | null {
  const raw = disposition === null ? undefined : (/filename="([^"]*)"/.exec(disposition) ?? /filename=([^;\s]+)/.exec(disposition))?.[1];
  // eslint-disable-next-line no-control-regex
  const name = raw?.split(/[\\/]/).pop()?.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return name === undefined || name === "" || name === "." || name === ".." ? null : name;
}

function writeNew(path: string, data: Uint8Array, force: boolean): void {
  try {
    writeFileSync(path, data, { flag: force ? "w" : "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new FolioApiError(0, "exists", `${path} already exists; use --force to overwrite it`);
    throw err;
  }
}

async function exportCommand(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { format: { type: "string" }, o: { type: "string", short: "o" }, force: { type: "boolean" } });
  const id = artifactId(exactly(positionals, 1, "one <id>")[0]!);
  const format = str(values, "format");
  if (format === undefined) throw new UsageError("export needs --format pdf|png|md|html|zip");
  const force = values.force === true;
  const given = str(values, "o");
  if (given !== undefined && !force && existsSync(given)) throw new FolioApiError(0, "exists", `${given} already exists; use --force to overwrite it`);
  const exported = await client().exportArtifact(id, format);
  // A page with media exports as a zip of the text and its files, which must not sit under a .md name.
  const zipped = format === "md" && given !== undefined && /\.md$/i.test(given) && exported.contentType.startsWith("application/zip");
  const path = zipped ? given.replace(/\.md$/i, ".zip") : given ?? safeFilename(exported.contentDisposition) ?? `${id}.${format}`;
  writeNew(path, exported.bytes, force);
  if (zipped) io.err(`folio: this page has media, so the export is a zip with index.md and its files: wrote ${path}, not ${given}\n`);
  io.out(path + "\n");
  return 0;
}

async function share(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, {
    user: { type: "string" }, group: { type: "string" }, everyone: { type: "boolean" }, level: { type: "string" },
  });
  const id = artifactId(exactly(positionals, 1, "one <id>")[0]!);
  const principals = [
    str(values, "user") === undefined ? null : `user:${str(values, "user")}`,
    str(values, "group") === undefined ? null : `group:${str(values, "group")}`,
    values.everyone === true ? "everyone" : null,
  ].filter((p): p is string => p !== null);
  if (principals.length !== 1) throw new UsageError("name exactly one of --user, --group, --everyone");
  const level = str(values, "level");
  if (level === undefined || ![...LEVELS, "none"].includes(level)) throw new UsageError(`--level must be one of ${[...LEVELS, "none"].join(", ")}`);

  const api = client();
  const shown = await api.show(id);
  // Only the owner can read the grants, and replacing them blind would drop the ones not shown.
  if (shown.grants === undefined) throw new FolioApiError(403, "not_owner", "only the owner can change who an artifact is shared with");
  const kept = shown.grants.filter((g) => g.principal !== principals[0]);
  const grants = await api.setGrants(id, level === "none" ? kept : [...kept, { principal: principals[0]!, level }]);
  for (const g of grants) io.out(`${g.principal}\t${g.level}\n`);
  return 0;
}

async function importCommand(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const bundle = requireFile(exactly(parse(args, {}).positionals, 1, "one <bundle.zip>")[0]!);
  const created = await client().importZip(Bun.file(bundle));
  io.out(created.url + "\n");
  return 0;
}

// Publishes the artifacts downloaded from claude.ai into <dir>; exits 1 if any folder failed.
async function importClaude(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { "dry-run": { type: "boolean" } });
  const dir = exactly(positionals, 1, "one <dir>")[0]!;
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`no such directory: ${dir}`);
  const report = await importClaudeDir(client(), realpathSync(dir), { dryRun: values["dry-run"] === true });
  const { out, err } = summarize(report);
  io.out(out);
  if (err !== "") io.err(err);
  return report.failed.length > 0 ? EXIT_FAILURE : 0;
}

// ---- data ----

// The db levels below the owner's: --as-level can only lower a level, and only the owner is above them all.
const AS_LEVELS: readonly string[] = DB_LEVELS.filter((level) => level !== "owner");
// What each verb sends as the db capability's method, whether it takes a JSON body, and what it prints.
const DATA_VERBS: Record<string, { method: string; kind: "document" | "collection"; body: boolean; done?: string }> = {
  get: { method: "get", kind: "document", body: false },
  list: { method: "query", kind: "collection", body: false },
  set: { method: "set", kind: "document", body: true, done: "set" },
  update: { method: "update", kind: "document", body: true, done: "updated" },
  delete: { method: "delete", kind: "document", body: false, done: "deleted" },
};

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

// The page's own db capability on the current version, as the agent's user (or a lower level).
async function data(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { "as-level": { type: "string" } });
  const [rawId, verbName, path, json] = positionals;
  const verb = verbName !== undefined && Object.hasOwn(DATA_VERBS, verbName) ? DATA_VERBS[verbName]! : undefined;
  if (rawId === undefined || verb === undefined || path === undefined) throw new UsageError("expected <id> get|list|set|update|delete <path> [json]");
  const id = artifactId(rawId);
  if (positionals.length !== (verb.body ? 4 : 3)) throw new UsageError(verb.body ? `${verbName} needs <path> and a JSON document` : `${verbName} takes <path> only`);
  const problem = pathProblem(path, verb.kind);
  if (problem !== null) throw new UsageError(problem);
  const asLevel = str(values, "as-level");
  if (asLevel !== undefined && !AS_LEVELS.includes(asLevel)) throw new UsageError(`--as-level must be one of ${AS_LEVELS.join(", ")}`);
  const request: Record<string, unknown> = { path, asLevel };
  if (verb.body) request.data = jsonObject(json!);

  const api = client();
  const v = (await api.show(id)).artifact.currentVersion;
  const value = await api.runtime(id, v, "db", verb.method, [request]);
  io.out(verb.done === undefined ? JSON.stringify(value) + "\n" : `${verb.done} ${path}\n`);
  return 0;
}

// ---- entry ----

export async function run(argv: string[], env: Env, io: Io): Promise<number> {
  const [command, ...args] = argv;
  try {
    if (command === undefined) throw new UsageError("missing command");
    if (command === "--help" || command === "-h" || command === "help") {
      io.out(USAGE + "\n");
      return 0;
    }
    // Arguments and local files are checked before the config is read, so a usage error never needs a token.
    let cached: FolioClient | undefined;
    const client = (): FolioClient => (cached ??= new FolioClient(loadConfig(env)));
    switch (command) {
      case "publish": return await publish(args, env, io, client);
      case "list": return await list(args, io, client);
      case "read": return await read(args, io, client);
      case "delete": return await byId(args, io, (api, id) => api.trash(id), "trashed", client);
      case "restore": return await byId(args, io, (api, id) => api.restore(id), "restored", client);
      case "pin": return await byId(args, io, (api, id) => api.pin(id), "pinned", client);
      case "unpin": return await byId(args, io, (api, id) => api.unpin(id), "unpinned", client);
      case "asset": return await asset(args, io, client);
      case "export": return await exportCommand(args, io, client);
      case "share": return await share(args, io, client);
      case "import": return await importCommand(args, io, client);
      case "import-claude": return await importClaude(args, io, client);
      case "data": return await data(args, io, client);
      default: throw new UsageError(`unknown command: ${command}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`folio: usage: ${err.message}\nrun "folio --help" for the commands\n`);
      return EXIT_USAGE;
    }
    if (err instanceof FolioApiError) io.err(`folio: ${err.code}: ${err.message}\n`);
    else if (err instanceof ConfigError) io.err(`folio: config: ${err.message}\n`);
    else io.err(`folio: error: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_FAILURE;
  }
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2), process.env, {
    out: (text) => void process.stdout.write(text),
    err: (text) => void process.stderr.write(text),
    bytes: (data) => void process.stdout.write(data),
  });
}
