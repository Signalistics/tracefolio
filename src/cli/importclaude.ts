// folio import-claude: publishes artifacts downloaded from claude.ai (see docs/import-from-claude.md).
// It is an HTTP client of Folio, like the rest of the CLI: it reads folders on disk and calls the API
// through FolioClient, and imports no server code. Everything it creates is private (no grants).
//
// Two passes, because a page may link to another page that does not exist in Folio yet:
//   1. every artifact not yet in import-map.json is created from its files as downloaded;
//   2. once all ids are known: assets are uploaded, asset URLs and cross-links are rewritten, a new
//      version carries only the files that changed (none, when nothing needed rewriting), and any
//      db.json rows are written through the runtime API (with the same URL/link rewrites).
// import-map.json (in the import dir) records what was imported, written after each artifact and db
// row, so a run that stops half way resumes and never makes a second artifact for the same claude id.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Marked, type Token } from "marked";
import { isDeclarable } from "../domain/capabilities";
import { filesConfigProblem } from "../domain/files/rules";
import { mcpConfigProblem } from "../domain/mcp/rules";
import { pathProblem } from "../domain/db/paths";
import { ARTIFACT_ID } from "../domain/ids";
import { mediaType } from "../domain/mediatype";
import { INDEX_FILE, safePath } from "../domain/paths";
import { decodeEntities, escapeHtml } from "../domain/skeleton";
import { isObject } from "../domain/values";
import { FolioApiError, type Details, type FileUpload, type FolioClient } from "./client";
import { ConfigError } from "./state";

export type ImportReport = {
  imported: { claudeId: string; folioId: string; version: number }[]; // a dry run reports folioId "" and version 0
  unchanged: string[];
  typed: string[];
  failed: { claudeId: string; error: string }[];
  skipped: { claudeId: string; path: string }[]; // symlinks, which are never followed
  dropped: { claudeId: string; names: string[] }[]; // capability names Folio does not take, left out of the import
  dbRows: number; // db documents written (or that a dry run would write)
  dryRun: boolean;
};

const CLAUDE_ID = /^[A-Za-z0-9_-]{10,64}$/;
const ASSET_FILE = /^([0-9a-f]{32})(\.[A-Za-z0-9]+)?$/;
const TYPE_NAME = /^[a-z0-9-]{1,32}$/;
const TEXT_FILE = /\.(html|css|js|json|md)$/i;
const MAP_FILE = "import-map.json";
const DB_FILE = "db.json";
const SELF_SEG = "{self}";
const META_COPY = "claude-meta.json";
const ARTIFACT_LINK = /https:\/\/claude\.ai\/(?:code\/)?artifact\/([A-Za-z0-9_-]{10,64})(?![A-Za-z0-9_-])/g;
const SHELL_DIR = "artifact-type";

type Meta = { url: string; title: string; description: string | null; type: string | null; capabilities: Record<string, unknown> | null };
type Kind = "plain" | "docs" | "typed";
type Asset = { claudeId: string; name: string; path: string };
type DbDocs = Map<string, Record<string, unknown>>;
type Folder = {
  claudeId: string; meta: Meta; metaBytes: Uint8Array; kind: Kind;
  capabilities: Record<string, unknown> | null; // what a plain page declares that Folio takes (typed ones carry none)
  dropped: string[]; // the declared names Folio does not take
  type: string | null; // the Folio artifact type
  files: Map<string, Uint8Array>; // what is kept from the download, by published path
  assets: Asset[]; dbDocs: DbDocs; skipped: string[]; sourceHash: string;
};
type Entry = {
  folioId: string; url: string; sourceHash: string; version: number; sentHash: string;
  assets: Record<string, string>; db?: Record<string, string>;
};
type ImportMap = Record<string, Entry>;
type Rewrite = (text: string) => string;

// ---- small helpers ----

const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

// One hash for a set of files: their paths and contents, in path order. The meta copy is left out: it
// carries the volatile `updated`, and what matters in it is already in the page and the source hash.
function treeHash(files: Iterable<[string, Uint8Array]>): string {
  const lines = [...files].filter(([path]) => path !== META_COPY).map(([path, data]) => `${path}\0${sha256(data)}`).sort();
  return sha256(lines.join("\n"));
}

const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

function errorText(err: unknown): string {
  if (err instanceof FolioApiError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

// ---- the map file ----

function loadMap(path: string): ImportMap {
  if (!existsSync(path)) return {};
  const damaged = (why: string) =>
    new ConfigError(`${path} is damaged (${why}). Repair it or restore a backup: starting over would import every artifact again as a new one`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw damaged("not valid JSON");
  }
  if (!isObject(raw)) throw damaged("not an object");
  for (const [claudeId, entry] of Object.entries(raw)) {
    const e = entry as Partial<Entry> | null;
    const assets = e?.assets;
    const db = e?.db;
    const dbOk = db === undefined || (isObject(db) && Object.values(db).every((v) => typeof v === "string"));
    const ok =
      CLAUDE_ID.test(claudeId) && typeof e?.folioId === "string" && ARTIFACT_ID.test(e.folioId) && typeof e.url === "string" &&
      typeof e.sourceHash === "string" && typeof e.sentHash === "string" && Number.isInteger(e.version) && e.version! >= 1 &&
      isObject(assets) && Object.values(assets).every((v) => typeof v === "string") && dbOk;
    if (!ok) throw damaged(`the entry for ${claudeId} is malformed`);
  }
  return raw as ImportMap;
}

// Written to a temp file and renamed over the real one, so a crash never leaves half a map.
function saveMap(path: string, map: ImportMap): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(map, null, 2) + "\n");
  renameSync(temp, path);
}

// ---- reading one downloaded folder ----

// Every regular file under `dir` as [published path, absolute path]; symlinks are listed apart, never followed.
function walk(dir: string, prefix = ""): { files: [string, string][]; links: string[] } {
  const files: [string, string][] = [];
  const links: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = prefix + entry.name;
    if (entry.isSymbolicLink()) links.push(rel);
    else if (entry.isDirectory()) {
      const inner = walk(join(dir, entry.name), rel + "/");
      files.push(...inner.files);
      links.push(...inner.links);
    } else if (entry.isFile()) files.push([rel, join(dir, entry.name)]);
    else links.push(rel); // a socket, a device: not a file Folio can hold
  }
  return { files, links };
}

function parseMeta(bytes: Uint8Array): Meta {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    throw new Error("meta.json is not valid JSON");
  }
  if (!isObject(raw)) throw new Error("meta.json must be a JSON object");
  const nullableString = (name: string): string | null => {
    const v = raw[name] ?? null;
    if (v !== null && typeof v !== "string") throw new Error(`meta.json: ${name} must be a string or null`);
    return v;
  };
  if (typeof raw.url !== "string" || typeof raw.title !== "string") throw new Error("meta.json needs a string url and title");
  const caps = raw.capabilities ?? null;
  if (caps !== null && !isObject(caps)) throw new Error("meta.json: capabilities must be an object or null");
  return { url: raw.url, title: raw.title, description: nullableString("description"), type: nullableString("type"), capabilities: caps as Meta["capabilities"] };
}

// "Docs" -> docs, "My Type" -> my-type.
function typeSlug(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!TYPE_NAME.test(slug)) throw new Error(`meta.json: type ${JSON.stringify(name)} cannot be made an artifact type name`);
  return slug;
}

function checkDbPath(path: string): void {
  // Replace `{self}` with a same-length legal segment so the db path grammar and byte cap apply unchanged.
  const substituted = path.split("/").map((s) => (s === SELF_SEG ? "self00" : s)).join("/");
  const problem = pathProblem(substituted, "document");
  if (problem !== null) throw new Error(`${DB_FILE} path ${JSON.stringify(path)}: ${problem}`);
}

const hasSelfSegment = (path: string): boolean => path.split("/").includes(SELF_SEG);
const resolveDbPath = (path: string, selfId: string): string => path.split("/").map((s) => (s === SELF_SEG ? selfId : s)).join("/");

function parseDb(bytes: Uint8Array): DbDocs {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Error(`${DB_FILE} is not valid JSON`);
  }
  if (!isObject(raw)) throw new Error(`${DB_FILE} must be a JSON object mapping document paths to objects`);
  const docs: DbDocs = new Map();
  for (const path of Object.keys(raw).sort()) {
    checkDbPath(path);
    const body = raw[path];
    if (!isObject(body)) throw new Error(`${DB_FILE} entry ${JSON.stringify(path)} must be a JSON object`);
    docs.set(path, body);
  }
  return docs;
}

// Rewrites asset URLs and cross-links inside string leaves of a db document without touching key names
// or mutating prototypes when a document holds a "__proto__" key.
function rewriteJson(value: unknown, rewrite: Rewrite): unknown {
  if (typeof value === "string") return rewrite(value);
  if (Array.isArray(value)) return value.map((item) => rewriteJson(item, rewrite));
  if (isObject(value)) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value)) out[k] = rewriteJson(v, rewrite);
    return out;
  }
  return value;
}

// A typed download is claude.ai's viewer around the real content: the viewer is never imported.
const isShell = (path: string): boolean => path === "SKILL.md" || path === "index.html" || path.startsWith(SHELL_DIR + "/");

function loadFolder(root: string, claudeId: string): Folder {
  if (!CLAUDE_ID.test(claudeId)) throw new Error("the folder name is not a claude artifact id (10-64 letters, digits, - and _)");
  const dir = join(root, claudeId);
  const { files: found, links } = walk(dir);
  const sources = new Map(found);
  const metaPath = sources.get("meta.json");
  if (metaPath === undefined) throw new Error("no meta.json");
  const metaBytes = readFileSync(metaPath);
  const meta = parseMeta(metaBytes);
  const type = meta.type === null ? null : typeSlug(meta.type);
  const kind: Kind = type === null ? "plain" : type === "docs" ? "docs" : "typed";
  const dbPath = sources.get(DB_FILE);
  const dbDocs: DbDocs = dbPath === undefined ? new Map() : parseDb(readFileSync(dbPath));

  const files = new Map<string, Uint8Array>();
  const assets: Asset[] = [];
  for (const [path, abs] of found) {
    if (path === "meta.json" || path === DB_FILE) continue;
    if (path.startsWith("assets/")) {
      const m = ASSET_FILE.exec(path.slice("assets/".length));
      if (m === null) throw new Error(`${path} is not named <asset id>.<ext>`);
      assets.push({ claudeId: m[1]!, name: basename(path), path: abs });
      continue;
    }
    if (kind !== "plain" && isShell(path)) continue;
    if (kind === "docs" && path !== "document.md") continue;
    safePath(path);
    if (kind !== "plain" && path === META_COPY) throw new Error(`${META_COPY} is reserved`);
    files.set(path, readFileSync(abs));
  }
  if (kind === "plain" && !files.has(INDEX_FILE)) throw new Error(`no ${INDEX_FILE}`);
  // claude.ai declares names Folio refuses (flags, paste, desktop...) or incompatible shapes for
  // files/mcp (e.g. `files: true` or `mcp: {}`): the page is imported without them.
  const declared = kind === "plain" ? meta.capabilities : null;
  const keepCapability = (name: string, val: unknown): boolean => {
    if (!isDeclarable(name)) return false;
    if (name === "files") return isObject(val) && filesConfigProblem(val) === null;
    if (name === "mcp") return isObject(val) && mcpConfigProblem(val) === null;
    return true;
  };
  const dropped = declared === null ? [] : Object.entries(declared).filter(([name, val]) => !keepCapability(name, val)).map(([name]) => name);
  const capabilities = declared === null ? null : Object.fromEntries(Object.entries(declared).filter(([name, val]) => keepCapability(name, val)));
  if (kind === "docs" && !files.has("document.md")) throw new Error("a Docs folder needs document.md");
  if (dbDocs.size > 0) {
    if (kind !== "plain") throw new Error(`typed artifacts cannot import ${DB_FILE} rows`);
    if (capabilities === null || !Object.hasOwn(capabilities, "db")) throw new Error(`${DB_FILE} has rows, but meta.json does not declare db`);
    if ([...dbDocs.keys()].some(hasSelfSegment) && !Object.hasOwn(capabilities, "user")) {
      throw new Error(`${DB_FILE} uses ${SELF_SEG}, but meta.json does not declare user`);
    }
  }

  // The importable files decide whether the download changed. A typed page and its title come from
  // the meta, so those fields count too, but never `updated`: a re-download that only moves the date
  // makes no new version.
  const hashed: [string, Uint8Array][] = [...files];
  if (kind !== "plain") hashed.push(["\0meta", new TextEncoder().encode(JSON.stringify([meta.title, meta.description, meta.type, meta.url]))]);
  return { claudeId, meta, metaBytes, kind, type, capabilities, dropped, files, assets, dbDocs, skipped: links, sourceHash: treeHash(hashed) };
}

// ---- generated pages for typed artifacts ----

const PAGE_STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1d1d1f;--muted:#5f6368;--rule:#d9dce0;--code:#f3f4f6;--link:#0b57d0}
@media (prefers-color-scheme:dark){:root{--bg:#17181a;--fg:#e8eaed;--muted:#9aa0a6;--rule:#3c4043;--code:#25272a;--link:#8ab4f8}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,sans-serif}
main{max-width:46rem;margin:0 auto;padding:1.5rem 1rem 4rem}
.notice{margin:0 0 2rem;padding:.6rem .9rem;border:1px solid var(--rule);border-radius:.5rem;color:var(--muted);font-size:.9rem}
a{color:var(--link)}
h1,h2,h3{line-height:1.25}
img{max-width:100%}
pre,code{background:var(--code);border-radius:.3rem;font:.9em ui-monospace,monospace}
code{padding:.1em .3em}pre{padding:.8rem;overflow:auto}pre code{padding:0}
table{border-collapse:collapse;display:block;overflow-x:auto}
th,td{border:1px solid var(--rule);padding:.35rem .6rem;text-align:left}
blockquote{margin-left:0;padding-left:1rem;border-left:3px solid var(--rule);color:var(--muted)}
@media print{:root{--bg:#fff;--fg:#000;--muted:#333;--code:#eee;--link:#000}.notice{display:none}main{max-width:none;padding:0}a{text-decoration:none}}`;

// The original is linked only when it really is a claude.ai page.
function originalLink(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" && u.hostname === "claude.ai") return ` <a href="${escapeHtml(u.href)}">View the original</a>.`;
  } catch {
    // Not a URL: no link.
  }
  return "";
}

function pageShell(title: string, body: string): Uint8Array {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body><main>${body}</main></body></html>\n`;
  return new TextEncoder().encode(html);
}

// Raw HTML in a document is shown as text, except comments, which show nothing. A comment of the form
// <!-- tab: NAME --> marks where a tab of a multi-tab doc starts; it becomes a rule, unless it is the
// first thing in the document.
const HTML_COMMENT = /^\s*<!--[\s\S]*?-->\s*$/;
const TAB_MARKER = /^\s*<!--\s*tab:/i;
const markdown = new Marked({ gfm: true, async: false });
markdown.use({ renderer: { html: (token) => (HTML_COMMENT.test(token.text) ? "" : escapeHtml(token.text)) } });

function markTabs(tokens: Token[]): Token[] {
  let seenContent = false;
  return tokens.map((token) => {
    if (token.type === "html" && HTML_COMMENT.test(token.text)) {
      const rule = TAB_MARKER.test(token.text) && seenContent;
      return { type: rule ? "hr" : "space", raw: token.raw } as Token;
    }
    if (token.type !== "space") seenContent = true;
    return token;
  });
}

// A link or image goes only to https:, http:, mailto:, a #fragment or a relative path. The address is
// judged after entities are decoded and the whitespace browsers ignore inside a scheme is gone; a
// relative path may not hold a colon or an ampersand before its first / ? or # (that is how a scheme
// hides behind &#106; or &colon;).
function safeHref(href: string): boolean {
  // eslint-disable-next-line no-control-regex
  const seen = decodeEntities(href).replace(/[\u0000-\u0020]/g, "");
  if (/^(https?:|mailto:)/i.test(seen)) return true;
  if (seen.startsWith("#")) return true;
  return !/[:&]/.test(href.split(/[/?#]/, 1)[0]!);
}

function cleanLinks(token: Token): void {
  if ((token.type === "link" || token.type === "image") && !safeHref(token.href)) token.href = "";
}

function docsPage(meta: Meta, text: string): Uint8Array {
  const tokens = markdown.lexer(text);
  markdown.walkTokens(tokens, cleanLinks);
  const notice = `<p class="notice">Imported copy of a claude.ai doc. Embedded charts and widgets are not included.${originalLink(meta.url)}</p>`;
  return pageShell(meta.title, notice + markdown.parser(markTabs(tokens)));
}

function placeholderPage(meta: Meta, files: string[]): Uint8Array {
  const links = files.map((f) => `<li><a href="${escapeHtml(encodePath(f))}">${escapeHtml(f)}</a></li>`).join("");
  const body =
    `<h1>${escapeHtml(meta.title)}</h1>` +
    `<p class="notice">TraceFolio does not show the ${escapeHtml(meta.type ?? "")} type. This is a placeholder; the files from claude.ai are kept.${originalLink(meta.url)}</p>` +
    (links === "" ? "" : `<h2>Files</h2><ul>${links}</ul>`);
  return pageShell(meta.title, body);
}

// ---- turning a folder into the files to publish ----

// The folder's files with `rewrite` applied to its text files (the meta copy is never touched), and
// for a typed artifact the generated page built from those rewritten files.
function render(folder: Folder, rewrite: Rewrite): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (const [path, data] of folder.files) {
    let next = data;
    if (TEXT_FILE.test(path)) {
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
        const changed = rewrite(text);
        if (changed !== text) next = new TextEncoder().encode(changed);
      } catch {
        // Not UTF-8 text: its bytes are kept as they are.
      }
    }
    out.set(path, next);
  }
  if (folder.kind === "plain") return out;
  out.set(META_COPY, folder.metaBytes);
  const shown = [...out.keys()].filter((p) => p !== META_COPY);
  out.set(INDEX_FILE, folder.kind === "docs" ? docsPage(folder.meta, new TextDecoder().decode(out.get("document.md")!)) : placeholderPage(folder.meta, shown));
  return out;
}

const identity: Rewrite = (text) => text;

// Asset URLs (any URL containing the claude asset id) become /_blob/<folio asset id>; claude.ai links
// to artifacts that were imported become that artifact's Folio link. Links to other artifacts stay.
function rewriter(assets: Record<string, string>, links: Map<string, string>): Rewrite {
  const assetUrls = Object.entries(assets).map(([claudeId, folioId]) => ({
    pattern: new RegExp(`[^\\s"'()<>\\\\\`,;]*${claudeId}[^\\s"'()<>\\\\\`,;]*`, "g"),
    to: `/_blob/${folioId}`,
  }));
  return (text) => {
    let out = text;
    for (const { pattern, to } of assetUrls) out = out.replace(pattern, to);
    return out.replace(ARTIFACT_LINK, (whole, id: string) => links.get(id) ?? whole);
  };
}

const blob = (data: Uint8Array): Blob => new Blob([data as BlobPart]);

const toUploads = (files: Map<string, Uint8Array>, skip: string): FileUpload[] =>
  [...files].filter(([path]) => path !== skip).map(([path, data]) => ({ path, data: blob(data) }));

// ---- the import ----

export async function importClaudeDir(client: FolioClient, root: string, opts: { dryRun: boolean }): Promise<ImportReport> {
  const mapPath = join(root, MAP_FILE);
  const map = loadMap(mapPath); // a damaged map stops everything, before any folder is read
  const report: ImportReport = { imported: [], unchanged: [], typed: [], failed: [], skipped: [], dropped: [], dbRows: 0, dryRun: opts.dryRun };
  const failed = new Set<string>();
  const fail = (claudeId: string, err: unknown) => {
    failed.add(claudeId);
    report.failed.push({ claudeId, error: errorText(err) });
  };
  const label = `imported from claude.ai ${new Date().toISOString().slice(0, 10)}`;

  const folders: Folder[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isSymbolicLink()) report.skipped.push({ claudeId: entry.name, path: "" });
    else if (entry.isDirectory()) {
      try {
        const folder = loadFolder(root, entry.name);
        for (const path of folder.skipped) report.skipped.push({ claudeId: entry.name, path });
        if (folder.dropped.length > 0) report.dropped.push({ claudeId: entry.name, names: folder.dropped });
        render(folder, identity); // generating a page can fail, and a dry run should say so
        folders.push(folder);
      } catch (err) {
        fail(entry.name, err);
      }
    }
  }
  // Typed artifacts that could be imported (those that failed are listed as failed).
  const listTyped = () => (report.typed = folders.filter((f) => f.type !== null && !failed.has(f.claudeId)).map((f) => f.claudeId));

  if (opts.dryRun) {
    const knownLinks = new Map(Object.entries(map).map(([claudeId, e]) => [claudeId, e.url]));
    for (const f of folders) {
      const entry = map[f.claudeId];
      const pendingDb = entry === undefined ? f.dbDocs.size : pendingDbRows(f.dbDocs, entry, rewriter(entry.assets, knownLinks)).length;
      report.dbRows += pendingDb;
      if (entry?.sourceHash === f.sourceHash && pendingDb === 0) report.unchanged.push(f.claudeId);
      else report.imported.push({ claudeId: f.claudeId, folioId: entry?.folioId ?? "", version: 0 });
    }
    listTyped();
    return report;
  }

  // Pass 1: create what is not in the map yet.
  const created = new Set<string>();
  for (const f of folders) {
    if (map[f.claudeId] !== undefined) continue;
    try {
      const files = render(f, identity);
      const details: Details = { title: f.meta.title, label };
      if (f.meta.description !== null) details.description = f.meta.description;
      if (f.type !== null) details.type = f.type;
      if (f.capabilities !== null) details.capabilities = f.capabilities;
      const made = await client.create(blob(files.get(INDEX_FILE)!), details, toUploads(files, INDEX_FILE));
      map[f.claudeId] = { folioId: made.id, url: made.url, sourceHash: f.sourceHash, version: made.version, sentHash: treeHash(files), assets: {} };
      saveMap(mapPath, map);
      created.add(f.claudeId);
    } catch (err) {
      fail(f.claudeId, err);
    }
  }

  // Pass 2: every id is known now.
  const links = new Map(Object.entries(map).map(([claudeId, e]) => [claudeId, e.url]));
  for (const f of folders) {
    if (failed.has(f.claudeId)) continue;
    const entry = map[f.claudeId]!;
    const before = entry.version;
    let dbWritten = 0;
    try {
      dbWritten = await settle(client, f, entry, links, label, () => saveMap(mapPath, map));
    } catch (err) {
      fail(f.claudeId, err);
      continue;
    }
    report.dbRows += dbWritten;
    if (created.has(f.claudeId) || entry.version !== before || dbWritten > 0) {
      report.imported.push({ claudeId: f.claudeId, folioId: entry.folioId, version: entry.version });
    } else {
      report.unchanged.push(f.claudeId);
    }
  }
  listTyped();
  return report;
}

type PendingDbRow = { rawPath: string; data: Record<string, unknown>; hash: string };

function pendingDbRows(dbDocs: DbDocs, entry: Entry, rewrite: Rewrite): PendingDbRow[] {
  const pending: PendingDbRow[] = [];
  for (const [rawPath, body] of dbDocs) {
    const data = rewriteJson(body, rewrite) as Record<string, unknown>;
    const hash = sha256(JSON.stringify(data));
    if (entry.db?.[rawPath] !== hash) pending.push({ rawPath, data, hash });
  }
  return pending;
}

// Uploads the folder's assets, publishes one new version if its files changed (all of them when the
// download changed since the last import, otherwise only those the rewrite touched), and seeds any
// new or changed db.json rows through the runtime API. Returns how many db rows were written.
async function settle(client: FolioClient, f: Folder, entry: Entry, links: Map<string, string>, label: string, save: () => void): Promise<number> {
  for (const asset of f.assets) {
    if (entry.assets[asset.claudeId] !== undefined) continue;
    const name = asset.name;
    const uploaded = await client.uploadAsset(entry.folioId, { data: Bun.file(asset.path), filename: name, contentType: mediaType(name, undefined) });
    entry.assets[asset.claudeId] = uploaded.id;
    save();
  }

  const rw = rewriter(entry.assets, links);
  const finals = render(f, rw);
  const finalHash = treeHash(finals);
  const sourceChanged = entry.sourceHash !== f.sourceHash;
  if (sourceChanged || finalHash !== entry.sentHash) {
    let result: { version: number } | null = null;
    const details: Details = { label };
    if (sourceChanged) {
      if (f.meta.description !== null) details.description = f.meta.description;
      if (f.capabilities !== null) details.capabilities = f.capabilities;
      const live = await client.liveManifest(entry.folioId);
      const remove = Object.keys(live.manifest).filter((path) => !finals.has(path));
      result = await client.publish(entry.folioId, entry.version, blob(finals.get(INDEX_FILE)!), details, toUploads(finals, INDEX_FILE), remove);
    } else {
      const originals = render(f, identity);
      const changed = new Map([...finals].filter(([path, data]) => !Buffer.from(data).equals(originals.get(path)!)));
      if (changed.size > 0) {
        const page = changed.get(INDEX_FILE);
        result = await client.publish(entry.folioId, entry.version, page === undefined ? undefined : blob(page), details, toUploads(changed, INDEX_FILE));
      }
    }
    if (result !== null) entry.version = result.version;
    entry.sourceHash = f.sourceHash;
    entry.sentHash = finalHash;
    save();
  }

  if (f.dbDocs.size === 0) return 0;
  const pending = pendingDbRows(f.dbDocs, entry, rw);
  if (pending.length === 0) return 0;

  let selfId: string | null = null;
  if (pending.some((row) => hasSelfSegment(row.rawPath))) {
    const me = await client.runtime(entry.folioId, entry.version, "user", "me", []);
    if (!isObject(me) || typeof me.id !== "string" || me.id === "") {
      throw new Error("could not resolve {self} user id for db.json import");
    }
    selfId = me.id;
  }

  let written = 0;
  for (const row of pending) {
    const path = selfId === null ? row.rawPath : resolveDbPath(row.rawPath, selfId);
    await client.runtime(entry.folioId, entry.version, "db", "set", [{ path, data: row.data }]);
    (entry.db ??= {})[row.rawPath] = row.hash;
    save();
    written++;
  }
  return written;
}

// ---- printing ----

export function summarize(report: ImportReport): { out: string; err: string } {
  const verb = report.dryRun ? "would import" : "imported";
  const dbPart = report.dbRows > 0 ? `, db rows ${report.dbRows}` : "";
  const lines = [
    `${report.dryRun ? "dry run, nothing written: " : ""}${verb} ${report.imported.length}, unchanged ${report.unchanged.length}, ` +
      `typed ${report.typed.length}, failed ${report.failed.length}, skipped ${report.skipped.length}${dbPart}`,
  ];
  for (const i of report.imported) lines.push(report.dryRun ? `${verb} ${i.claudeId}` : `${verb} ${i.claudeId} -> ${i.folioId} v${i.version}`);
  for (const s of report.skipped) lines.push(`skipped symlink ${s.claudeId}${s.path === "" ? "" : "/" + s.path}`);
  for (const d of report.dropped) lines.push(`dropped from ${d.claudeId}: ${d.names.join(", ")} (Folio does not take them)`);
  const err = report.failed.map((f) => `failed ${f.claudeId}: ${f.error}\n`).join("");
  return { out: lines.join("\n") + "\n", err };
}
