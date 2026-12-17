// folio: the command line agents use to publish pages to Folio. It parses arguments, calls the API
// through FolioClient, and prints; the rules live on the server. It is compiled to a single binary,
// so it imports no server code (only the pure path and media-type rules).
// Exit codes: 0 ok, 1 failure, 2 usage error, 3 conflict (live files saved for a merge).
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { mediaType } from "../domain/mediatype";
import { INDEX_FILE } from "../domain/paths";
import { isObject } from "../domain/values";
import {
  actOnArtifact, addComment, artifactId, artifactLine, checkDataCall, checkShareLevel, collectionId, collectionLine, conflictMessage, dataArityProblem, dataCall, DATA_USAGE, dataText, exportToFile, grantLine, isDataVerb, moreArtifacts,
  publishPage, publishTarget, refuseExisting, replyComment, requireFile, resolveComment, shareCollectionWith, shareWith, sharePrincipal, threadLine, threadReading, UsageError, unmarked, uploadFor, waitForComments, waitingLines, writeNew,
  zipNote,
} from "./actions";
import { FolioApiError, FolioClient, type Details, type FileUpload } from "./client";
import { importClaudeDir, summarize } from "./importclaude";
import { ConfigError, loadConfig, type Env } from "./state";

const USAGE = `usage:
  folio publish <page> [--file pub/path=local/path]... [--title t] [--description d] [--icon i]
                       [--label l] [--url <id|link>] [--base <n>] [--collection <id|link>] [--capabilities <json>]
  folio list [--scope mine|shared|all|pinned] [--collection <id|link>] [--unfiled] [--q text] [--limit n] [--json]
  folio read <id> [--path p] [--version n] [-o file [--force]]
  folio delete <id>            folio restore <id>
  folio pin <id>               folio unpin <id>
  folio move <artifact-id> <collection-id|none>
  folio collections [--scope mine|shared|all] [--q text] [--json]
  folio collection list [--scope mine|shared|all] [--q text] [--json]
  folio collection create <title> [--description d]
  folio collection show <id>
  folio collection rename <id> <title> [--description d]
  folio collection delete <id>
  folio collection share <id> (--user name | --group g | --everyone) --level view|comment|interact|admin|none
  folio collection add <collection-id> <artifact-id>...
  folio collection remove <artifact-id>...
  folio asset <id> <file>...
  folio video <file> [--title t] [--description d] [--collection <id|link>]
  folio create docs|slides|spreadsheet|dashboard|design|design-system [file] [--title t] [--description d] [--collection <id|link>]
  folio export <id> --format pdf|png|md|html|zip|docx|pptx|xlsx|csv|json|css [-o out] [--force]
  folio share <id> (--user name | --group g | --everyone) --level view|comment|interact|admin|none
  folio import <bundle.zip>
  folio data <id> get|list|set|update|delete <path> [json] [--as-level view|interact|admin]
  folio comments <id> [--all | --resolved | --waiting]         (a text of - is read from standard input)
  folio comments --waiting [--wait]                            (every artifact; --wait asks until something waits)
  folio comments <id> read|resolve|reopen <n>
  folio comments <id> add <text> [--quote text] [--for-agent]
  folio comments <id> reply <n> <text>
  folio import-claude <dir> [--dry-run]
  folio mcp                    (an MCP server on stdin/stdout, for agents: claude mcp add folio -- folio mcp)
config: $FOLIO_CONFIG or ~/.config/folio, cli.json {server, token}; FOLIO_SERVER, FOLIO_TOKEN override
exit: 0 ok, 1 failure, 2 usage, 3 conflict`;

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const EXIT_CONFLICT = 3;
const RESUMABLE_THRESHOLD_BYTES = 8 * 1024 * 1024; // files above 8 MiB use resumable chunked upload automatically

// `stdin` reads all of standard input; a caller that has none leaves it out.
export type Io = { out: (text: string) => void; err: (text: string) => void; bytes: (data: Uint8Array) => void; stdin?: () => Promise<string> };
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

function exactly(positionals: string[], count: number, what: string): string[] {
  if (positionals.length !== count) throw new UsageError(`expected ${what}`);
  return positionals;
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
  return uploadFor(spec.slice(0, eq), spec.slice(eq + 1));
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

async function publish(args: string[], env: Env, io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, {
    file: { type: "string", multiple: true }, title: { type: "string" }, description: { type: "string" }, icon: { type: "string" },
    label: { type: "string" }, url: { type: "string" }, base: { type: "string" }, collection: { type: "string" }, capabilities: { type: "string" },
  });
  const [pageArg] = exactly(positionals, 1, "one <page>");
  const page = realpathSync(requireFile(pageArg!));
  const files = ((values.file as string[] | undefined) ?? []).map(parseFileFlag);
  const details = parseDetails(values);
  const rawCollection = str(values, "collection");
  if (rawCollection !== undefined) {
    details.collectionId = collectionId(rawCollection, "--collection as a collection id or a link ending /c/<id>");
  }
  const urlId = str(values, "url") === undefined ? undefined : artifactId(str(values, "url")!, "--url as an artifact id or a link ending /a/<id>");
  const explicitBase = str(values, "base") === undefined ? undefined : positiveInt(str(values, "base")!, "--base");

  publishTarget(env, page, urlId, explicitBase); // a bad --base is a usage error before the config is read
  const outcome = await publishPage(client(), env, { page, files, details, urlId, base: explicitBase });
  if (outcome.kind === "conflict") {
    io.err(`folio: conflict: ${conflictMessage(outcome)}\n`);
    return EXIT_CONFLICT;
  }
  io.out(outcome.url + "\n");
  return 0;
}

// ---- the other commands ----

async function list(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, {
    scope: { type: "string" }, q: { type: "string" }, limit: { type: "string" },
    collection: { type: "string" }, unfiled: { type: "boolean" }, json: { type: "boolean" },
  });
  exactly(positionals, 0, "no arguments");
  const limit = str(values, "limit") === undefined ? undefined : positiveInt(str(values, "limit")!, "--limit");
  const rawCol = str(values, "collection");
  const colId = rawCol === undefined ? undefined : collectionId(rawCol, "--collection as a collection id or a link ending /c/<id>");
  const result = await client().list({
    scope: str(values, "scope"), q: str(values, "q"), limit, collection: colId, unfiled: values.unfiled === true ? true : undefined,
  });
  if (values.json === true) {
    io.out(JSON.stringify(result) + "\n");
    return 0;
  }
  for (const a of result.items) io.out(artifactLine(a) + "\n");
  if (result.next !== null) io.err(`folio: ${moreArtifacts()}\n`);
  return 0;
}

async function read(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { path: { type: "string" }, version: { type: "string" }, o: { type: "string", short: "o" }, force: { type: "boolean" } });
  const id = artifactId(exactly(positionals, 1, "one <id>")[0]!);
  const version = str(values, "version") === undefined ? undefined : positiveInt(str(values, "version")!, "--version");
  const out = str(values, "o");
  const force = values.force === true;
  refuseExisting(out, force);
  const data = await client().file(id, str(values, "path") ?? INDEX_FILE, version);
  if (out === undefined) io.bytes(data);
  else writeNew(out, data, force);
  return 0;
}

// delete, restore, pin and unpin: one id, one call, one line saying what happened.
async function byId(args: string[], io: Io, verb: string, client: () => FolioClient): Promise<number> {
  const id = artifactId(exactly(parse(args, {}).positionals, 1, "one <id>")[0]!);
  io.out(await actOnArtifact(client(), verb, id) + "\n");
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
    const size = statSync(path).size;
    const contentType = mediaType(name, undefined);
    // Bun.file is read from disk as it is sent, never loaded whole; large files use resumable chunks.
    const uploaded = size > RESUMABLE_THRESHOLD_BYTES
      ? (await api.uploadFileResumable(id, { data: Bun.file(path), filename: name, contentType, size })).asset
      : await api.uploadAsset(id, { data: Bun.file(path), filename: name, contentType });
    io.out(uploaded.url + "\n");
    if (uploaded.posterUrl !== null) io.out(uploaded.posterUrl + "\n");
  }
  return 0;
}

async function videoCommand(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { title: { type: "string" }, description: { type: "string" }, collection: { type: "string" } });
  const filePath = requireFile(exactly(positionals, 1, "one <video-file>")[0]!);
  const rawCol = str(values, "collection");
  const colId = rawCol === undefined ? undefined : collectionId(rawCol, "--collection as a collection id or a link ending /c/<id>");
  const size = statSync(filePath).size;
  if (size <= 0) throw new UsageError(`video file is empty: ${filePath}`);
  const filename = basename(filePath);
  const contentType = mediaType(filename, undefined);
  const api = client();
  const created = await api.createVideoArtifact({
    filename,
    contentType,
    size,
    title: str(values, "title"),
    description: str(values, "description"),
    ...(colId !== undefined ? { collectionId: colId } : {}),
  });
  let uploaded;
  try {
    ({ asset: uploaded } = await api.uploadFileResumable(
      created.artifact.id,
      { data: Bun.file(filePath), filename, contentType, size },
      created.upload,
    ));
  } catch (err) {
    await api.cancelUpload(created.artifact.id, created.upload.id).catch(() => {});
    await api.trash(created.artifact.id).catch(() => {});
    throw err;
  }
  if (uploaded.transcodeStatus === "pending" || uploaded.transcodeStatus === "converting") {
    io.err("folio: converting video to H.264/AAC in the background (original kept intact)\n");
  }
  io.out(created.artifact.url + "\n");
  return 0;
}

const CREATE_KINDS = ["docs", "slides", "spreadsheet", "dashboard", "design", "design-system"] as const;
type CreateKind = (typeof CREATE_KINDS)[number];

async function createTypedCommand(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { title: { type: "string" }, description: { type: "string" }, collection: { type: "string" } });
  if (positionals.length < 1 || positionals.length > 2) {
    throw new UsageError("expected create docs|slides|spreadsheet|dashboard|design|design-system [file]");
  }
  const kind = positionals[0]!;
  if (!(CREATE_KINDS as readonly string[]).includes(kind)) {
    throw new UsageError(`type must be one of ${CREATE_KINDS.join(", ")}`);
  }
  const rawTitle = str(values, "title");
  if (rawTitle !== undefined && rawTitle.trim() === "") {
    throw new UsageError("--title must not be empty");
  }
  const rawCol = str(values, "collection");
  const colId = rawCol === undefined ? undefined : collectionId(rawCol, "--collection as a collection id or a link ending /c/<id>");
  const fileArg = positionals[1];
  let data: unknown;
  let defaultTitle = `Untitled ${kind}`;
  if (fileArg !== undefined) {
    const filePath = requireFile(fileArg);
    const size = statSync(filePath).size;
    if (size > 5 * 1024 * 1024) throw new UsageError(`${filePath} is too large (max 5 MB)`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(filePath));
    } catch {
      throw new UsageError(`${filePath} must be UTF-8 text`);
    }
    const base = basename(filePath).replace(/\.[^.]+$/, "");
    if (base) defaultTitle = base;
    if (kind === "docs") {
      data = { markdown: text };
    } else if (kind === "spreadsheet" && /\.csv$/i.test(filePath)) {
      data = { csv: text, name: base || "Sheet1" };
    } else {
      try {
        data = JSON.parse(text);
      } catch {
        throw new UsageError(`${filePath} must be valid JSON`);
      }
    }
  }
  const title = rawTitle?.trim() ?? defaultTitle;
  const created = await client().createTyped({
    type: kind as CreateKind,
    title,
    description: str(values, "description"),
    ...(data !== undefined ? { data } : {}),
    ...(colId !== undefined ? { collectionId: colId } : {}),
  });
  io.out(created.url + "\n");
  return 0;
}

async function exportCommand(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { format: { type: "string" }, o: { type: "string", short: "o" }, force: { type: "boolean" } });
  const id = artifactId(exactly(positionals, 1, "one <id>")[0]!);
  const format = str(values, "format");
  if (format === undefined) throw new UsageError("export needs --format pdf|png|md|html|zip|docx|pptx|xlsx|csv|json|css");
  const [out, force] = [str(values, "o"), values.force === true];
  refuseExisting(out, force); // before the config is read, as a usage error is
  const exported = await exportToFile(client(), id, format, { out, force });
  const note = zipNote(exported);
  if (note !== undefined) io.err(`folio: ${note}\n`);
  io.out(exported.path + "\n");
  return 0;
}

async function share(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, {
    user: { type: "string" }, group: { type: "string" }, everyone: { type: "boolean" }, level: { type: "string" },
  });
  const id = artifactId(exactly(positionals, 1, "one <id>")[0]!);
  const principal = sharePrincipal({ user: str(values, "user"), group: str(values, "group"), everyone: values.everyone === true }, "--");
  const level = checkShareLevel(str(values, "level"));
  for (const g of await shareWith(client(), id, principal, level)) io.out(grantLine(g) + "\n");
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

// ---- collections ----

async function moveCommand(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const [rawArt, rawTarget] = exactly(parse(args, {}).positionals, 2, "<artifact-id> <collection-id|none>");
  const artId = artifactId(rawArt!);
  const targetId = rawTarget === "none" ? null : collectionId(rawTarget!, "a collection id, /c/<id> link, or \"none\"");
  const moved = await client().moveArtifact(artId, targetId);
  io.out(moved.collection === null ? `unfiled ${artId}\n` : `moved ${artId} -> ${moved.collection.id}\t${moved.collection.title}\n`);
  return 0;
}

async function listCollectionsCommand(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { scope: { type: "string" }, q: { type: "string" }, json: { type: "boolean" } });
  exactly(positionals, 0, "no arguments");
  const cols = await client().listCollections({ scope: str(values, "scope"), q: str(values, "q") });
  if (values.json === true) {
    io.out(JSON.stringify({ collections: cols }) + "\n");
    return 0;
  }
  for (const c of cols) io.out(collectionLine(c) + "\n");
  return 0;
}

async function collectionCommand(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined) throw new UsageError("expected collection list|create|show|rename|delete|share|add|remove");
  switch (sub) {
    case "list":
      return listCollectionsCommand(rest, io, client);
    case "create": {
      const { values, positionals } = parse(rest, { description: { type: "string" } });
      const title = exactly(positionals, 1, "one <title>")[0]!;
      const created = await client().createCollection({ title, description: str(values, "description") });
      io.out(collectionLine(created) + "\n");
      return 0;
    }
    case "show": {
      const id = collectionId(exactly(parse(rest, {}).positionals, 1, "one <id>")[0]!);
      const api = client();
      const [shown, items] = await Promise.all([api.showCollection(id), api.list({ collection: id, limit: 200 })]);
      io.out(collectionLine(shown.collection) + "\n");
      if (shown.collection.description) io.out(`description:\t${shown.collection.description}\n`);
      if (shown.grants && shown.grants.length > 0) {
        for (const g of shown.grants) io.out(`grant:\t${grantLine(g)}\n`);
      }
      for (const a of items.items) io.out(artifactLine(a) + "\n");
      return 0;
    }
    case "rename": {
      const { values, positionals } = parse(rest, { description: { type: "string" } });
      const [rawId, title] = exactly(positionals, 2, "<id> <title>");
      const id = collectionId(rawId!);
      const desc = str(values, "description");
      const updated = await client().updateCollection(id, { title, ...(desc !== undefined ? { description: desc || null } : {}) });
      io.out(collectionLine(updated) + "\n");
      return 0;
    }
    case "delete": {
      const id = collectionId(exactly(parse(rest, {}).positionals, 1, "one <id>")[0]!);
      const res = await client().deleteCollection(id);
      io.out(`deleted ${id} (unfiled ${res.unfiled})\n`);
      return 0;
    }
    case "share": {
      const { values, positionals } = parse(rest, {
        user: { type: "string" }, group: { type: "string" }, everyone: { type: "boolean" }, level: { type: "string" },
      });
      const id = collectionId(exactly(positionals, 1, "one <id>")[0]!);
      const principal = sharePrincipal({ user: str(values, "user"), group: str(values, "group"), everyone: values.everyone === true }, "--");
      const level = checkShareLevel(str(values, "level"));
      for (const g of await shareCollectionWith(client(), id, principal, level)) io.out(grantLine(g) + "\n");
      return 0;
    }
    case "add": {
      const { positionals } = parse(rest, {});
      if (positionals.length < 2) throw new UsageError("expected <collection-id> and at least one <artifact-id>");
      const colId = collectionId(positionals[0]!);
      const artIds = positionals.slice(1).map((a) => artifactId(a));
      const api = client();
      for (const a of artIds) {
        const moved = await api.moveArtifact(a, colId);
        io.out(`moved ${a} -> ${moved.collection?.id ?? colId}\n`);
      }
      return 0;
    }
    case "remove": {
      const { positionals } = parse(rest, {});
      if (positionals.length < 1) throw new UsageError("expected at least one <artifact-id>");
      const artIds = positionals.map((a) => artifactId(a));
      const api = client();
      for (const a of artIds) {
        await api.moveArtifact(a, null);
        io.out(`unfiled ${a}\n`);
      }
      return 0;
    }
    default:
      throw new UsageError(`unknown collection command: ${sub}`);
  }
}

// ---- data ----

// The page's own db capability on the current version, as the agent's user (or a lower level).
async function data(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, { "as-level": { type: "string" } });
  const [rawId, verb, path, json] = positionals;
  if (rawId === undefined || verb === undefined || path === undefined || !isDataVerb(verb)) throw new UsageError(DATA_USAGE);
  const id = artifactId(rawId);
  const arity = dataArityProblem(verb, positionals.length - 2);
  if (arity !== null) throw new UsageError(arity);
  const opts = { doc: json, asLevel: str(values, "as-level") };
  checkDataCall(verb, path, opts); // everything the server need not see is refused before the config is read
  const result = await dataCall(client(), id, verb, path, opts);
  io.out(dataText(result) + "\n");
  return 0;
}

// ---- comments ----

// A text of "-" is standard input, less the one newline that ends it (the one `echo` adds; CRLF counts as one).
async function textArg(text: string, io: Io): Promise<string> {
  if (text !== "-") return text;
  if (io.stdin === undefined) throw new UsageError("there is no standard input to read here");
  return (await io.stdin()).replace(/\r?\n$/, "");
}

// The flags a form of the command does not take are refused, never quietly ignored.
function onlyFlags(values: Opts, allowed: string[], form: string): void {
  for (const name of Object.keys(values)) if (!allowed.includes(name)) throw new UsageError(`${form} does not take --${name}`);
}

const LIST_FLAGS = ["all", "resolved", "waiting"];
const COMMENT_VERBS = ["read", "add", "reply", "resolve", "reopen"] as const;
const isCommentVerb = (verb: string): verb is (typeof COMMENT_VERBS)[number] => (COMMENT_VERBS as readonly string[]).includes(verb);

async function comments(args: string[], io: Io, client: () => FolioClient): Promise<number> {
  const { values, positionals } = parse(args, {
    all: { type: "boolean" }, resolved: { type: "boolean" }, waiting: { type: "boolean" }, wait: { type: "boolean" },
    quote: { type: "string" }, "for-agent": { type: "boolean" },
  });
  const [rawId, verb, ...rest] = positionals;
  const printed = (lines: string[]): number => {
    for (const line of lines) io.out(line + "\n");
    return 0;
  };

  if (rawId === undefined) {
    onlyFlags(values, ["waiting", "wait"], "comments with no <id>");
    if (values.waiting !== true) throw new UsageError("comments needs an <id>, or --waiting for every artifact");
    const items = values.wait === true ? await waitForComments(client()) : await client().waiting();
    return printed(waitingLines(items, unmarked));
  }
  const id = artifactId(rawId);

  if (verb === undefined) {
    onlyFlags(values, LIST_FLAGS, "comments <id>");
    const shown = LIST_FLAGS.filter((name) => values[name] === true);
    if (shown.length > 1) throw new UsageError(`name only one of ${shown.map((name) => `--${name}`).join(", ")}`);
    return printed((await client().threads(id, shown[0])).map((thread) => threadLine(thread, unmarked)));
  }

  if (!isCommentVerb(verb)) throw new UsageError(`unknown comments command: ${verb}`);
  onlyFlags(values, verb === "add" ? ["quote", "for-agent"] : [], `comments ${verb}`);
  switch (verb) {
    case "read": {
      const n = positiveInt(exactly(rest, 1, "comments <id> read <n>")[0]!, "<n>");
      return printed([threadReading(await client().thread(id, n), unmarked)]);
    }
    case "add": {
      const text = await textArg(exactly(rest, 1, "comments <id> add <text>")[0]!, io);
      const thread = await addComment(client(), id, { text, quote: str(values, "quote"), forAgent: values["for-agent"] === true });
      return printed([threadLine(thread, unmarked)]);
    }
    case "reply": {
      const [rawN, rawText] = exactly(rest, 2, "comments <id> reply <n> <text>");
      const n = positiveInt(rawN!, "<n>");
      const text = await textArg(rawText!, io);
      return printed([threadLine(await replyComment(client(), id, n, text), unmarked)]);
    }
    case "resolve":
    case "reopen": {
      const n = positiveInt(exactly(rest, 1, `comments <id> ${verb} <n>`)[0]!, "<n>");
      return printed([threadLine(await resolveComment(client(), id, n, verb === "reopen"), unmarked)]);
    }
  }
}

// ---- mcp ----

// Serves the tools on stdin/stdout until the client closes the input. stdout is the protocol's: nothing else writes to it.
async function mcp(args: string[], env: Env): Promise<number> {
  exactly(parse(args, {}).positionals, 0, "no arguments");
  // Loaded here so the other commands never load the SDK, zod or ajv.
  const [{ folioMcpServer }, { StdioServerTransport }] = await Promise.all([import("./mcp"), import("@modelcontextprotocol/sdk/server/stdio.js")]);
  const server = folioMcpServer(env);
  const transport = new StdioServerTransport();
  const closed = new Promise<void>((done) => { server.server.onclose = done; });
  await server.connect(transport);
  // The transport reads stdin but does not notice its end; without this the process would wait forever.
  process.stdin.once("end", () => void server.close());
  await closed;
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
      case "delete": return await byId(args, io, "delete", client);
      case "restore": return await byId(args, io, "restore", client);
      case "pin": return await byId(args, io, "pin", client);
      case "unpin": return await byId(args, io, "unpin", client);
      case "move": return await moveCommand(args, io, client);
      case "collections": return await listCollectionsCommand(args, io, client);
      case "collection": return await collectionCommand(args, io, client);
      case "asset": return await asset(args, io, client);
      case "video": return await videoCommand(args, io, client);
      case "create": return await createTypedCommand(args, io, client);
      case "export": return await exportCommand(args, io, client);
      case "share": return await share(args, io, client);
      case "import": return await importCommand(args, io, client);
      case "import-claude": return await importClaude(args, io, client);
      case "data": return await data(args, io, client);
      case "comments": return await comments(args, io, client);
      case "mcp": return await mcp(args, env);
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
    stdin: () => Bun.stdin.text(),
  });
}
