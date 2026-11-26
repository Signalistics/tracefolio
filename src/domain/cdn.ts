// Domain: CDN localizer. A published page must load nothing from the internet when viewed, so the
// allowed CDN references in a page or stylesheet are fetched once, at publish, stored as blobs and
// rewritten to `/_cdn/<sha>` (the content port serves them by the type recorded in cdn_cache).
// Rules owned here: which URLs may be fetched, that they are pinned to a version, redirect and size
// limits, how a CDN stylesheet's own url()/@import references are localized in turn, and how an
// import map's entries (and the module graph behind them) become local copies.
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { blobPath, hasBlob, putBlob } from "../store/blobs";
import { baseType, mediaType } from "./mediatype";
import { decodeEntities } from "./skeleton";
import { isObject } from "./values";

export type Fetcher = (url: string) => Promise<Response>;
export type CdnErrorCode = "unversioned" | "not_allowed" | "fetch_failed";

export class CdnError extends Error {
  constructor(readonly url: string, readonly code: CdnErrorCode, message: string) {
    super(`${url}: ${message}`);
    this.name = "CdnError";
  }
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_BYTES = 50 * 2 ** 20;
const MAX_REDIRECTS = 5;
const MAX_CSS_DEPTH = 4;
const MAX_MODULES = 512; // files one import map may pull in, so a module graph cannot run away
// These serve stylesheets whose URLs carry no version (the family list is the key) and font files
// addressed by content, so the version rule does not apply to them.
const VERSION_EXEMPT = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);
// `@1.2.3`, a `/1.2.3/` segment (cdnjs), a trailing `/1.2.3` (tailwind play CDN) or `-1.2.3.` in a
// file name (code.jquery.com), optionally with a prerelease tag.
const VERSIONED = /(?:^|[/@-])\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?=[/.]|$)/;
// three.js names its releases r128; on cdnjs that path segment is as exact as a semver.
const CDNJS = "cdnjs.cloudflare.com";
const CDNJS_RELEASE = /\/r\d+\//;
// The content port's own routes for stored files: a page may name them by their full public URL.
const OWN_ROUTE = /^\/_(?:blob|cdn)\//;
// The <link rel> values that load a file. preconnect, canonical, alternate and the like are left alone.
// The script types a browser runs as JavaScript (no type at all is the common one).
const JS_SCRIPT_TYPE = /^(?:|module|(?:text|application)\/(?:java|ecma)script)$/i;
const LOADING_RELS = new Set(["stylesheet", "preload", "modulepreload", "icon", "apple-touch-icon", "prefetch"]);

// Production fetcher: redirects are handed back so the localizer can check each hop against the allowlist.
export const defaultFetcher: Fetcher = (url) =>
  fetch(url, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

// What one localize call carries through its recursion.
type Run = { db: Database; cfg: Config; fetcher: Fetcher; fetched: string[] };

// ---- which URLs ----

// The absolute https URL a reference means, or null when it is none of our business: relative (with
// no CDN stylesheet to be relative to), data:, blob:, an anchor, or any scheme but http(s).
function absoluteUrl(raw: string, base: string | null): URL | null {
  // Browsers drop tab, CR and LF anywhere in a URL and trim the ends, so `ht\ntps://x` is `https://x`.
  const value = raw.replace(/[\t\r\n]/g, "").trim();
  if (value === "" || value.startsWith("#")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (scheme !== undefined && scheme !== "http" && scheme !== "https") return null;
  const protocolRelative = /^[\\/]{2}/.test(value); // browsers read `/\host` the same way as `//host`
  if (scheme === undefined && !protocolRelative && base === null) return null;
  let url: URL;
  try {
    url = new URL(value, base ?? "https://placeholder.invalid/");
  } catch {
    throw new CdnError(value, "not_allowed", "not a valid URL");
  }
  url.protocol = "https:";
  url.hash = ""; // never sent to a server, and `#iefix` must not make two cache keys
  return url;
}

function onAllowlist(cfg: Config, url: URL): boolean {
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return false;
  return cfg.cdnAllowlist.some((entry) => {
    const slash = entry.indexOf("/");
    const host = slash < 0 ? entry : entry.slice(0, slash);
    const prefix = slash < 0 ? "/" : entry.slice(slash);
    return url.hostname === host && url.pathname.startsWith(prefix);
  });
}

function assertAllowed(cfg: Config, url: URL): void {
  if (!onAllowlist(cfg, url)) throw new CdnError(url.href, "not_allowed", "not on the CDN allowlist");
}

function assertVersioned(url: URL): void {
  if (VERSION_EXEMPT.has(url.hostname) || VERSIONED.test(url.pathname)) return;
  if (url.hostname === CDNJS && CDNJS_RELEASE.test(url.pathname)) return;
  throw new CdnError(url.href, "unversioned", "pin a version (name@1.2.3 or a /1.2.3/ path segment), so the copy never changes under the page");
}

// ---- fetching ----

function fetchFailed(url: string, why: string): CdnError {
  return new CdnError(url, "fetch_failed", why);
}

async function readCapped(url: string, res: Response): Promise<Uint8Array> {
  const tooBig = fetchFailed(url, "response is over the 50 MiB limit");
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) throw tooBig;
  if (!res.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw tooBig;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// Follows redirects by hand: each hop must itself be on the allowlist, so a CDN cannot bounce the
// publish to a host that is not.
async function download(run: Run, start: URL): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  let current = start;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    let res: Response;
    try {
      res = await run.fetcher(current.href);
    } catch (err) {
      throw fetchFailed(current.href, err instanceof Error ? err.message : String(err));
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      const location = res.headers.get("location");
      if (!location) throw fetchFailed(current.href, `HTTP ${res.status} without a Location`);
      const next = absoluteUrl(location, current.href);
      if (!next) throw fetchFailed(current.href, `redirects to ${location}`);
      assertAllowed(run.cfg, next);
      current = next;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw fetchFailed(current.href, `HTTP ${res.status}`);
    }
    const bytes = await readCapped(current.href, res);
    return { bytes, contentType: res.headers.get("content-type")?.trim() || null };
  }
  throw fetchFailed(start.href, `more than ${MAX_REDIRECTS} redirects`);
}

// ---- one URL to one blob ----

// Fetches (or finds in cdn_cache) the file at `url` and returns the sha of what is stored for it. A
// stylesheet is stored localized, so its own references are local too. `ancestors` are the
// stylesheets being localized above this one.
async function localSha(run: Run, url: URL, isCss: boolean, ancestors: string[]): Promise<string> {
  assertAllowed(run.cfg, url);
  assertVersioned(url);
  const key = url.href;
  if (ancestors.includes(key)) throw fetchFailed(key, "circular @import");
  const hit = run.db.query("SELECT sha FROM cdn_cache WHERE url = ?").get(key) as { sha: string } | null;
  if (hit && hasBlob(run.cfg.dataDir, hit.sha)) return hit.sha;

  const { bytes, contentType } = await download(run, url);
  const type = contentType ?? (isCss ? "text/css" : mediaType(url.pathname, undefined));
  let stored = bytes;
  if (isCss || baseType(type) === "text/css") {
    if (ancestors.length >= MAX_CSS_DEPTH) throw fetchFailed(key, `stylesheets nest deeper than ${MAX_CSS_DEPTH}`);
    const css = await rewriteCss(run, new TextDecoder().decode(bytes), key, [...ancestors, key]);
    stored = new TextEncoder().encode(css);
  }
  const { sha } = await putBlob(run.cfg.dataDir, stored);
  run.db
    .query(
      "INSERT INTO cdn_cache (url, sha, content_type, fetched_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(url) DO UPDATE SET sha = excluded.sha, content_type = excluded.content_type, fetched_at = excluded.fetched_at",
    )
    .run(key, sha, type, new Date().toISOString());
  run.fetched.push(key);
  return sha;
}

// The root-relative path of a full URL to one of Folio's own stored files (what the API returns for
// an asset), or null for anything else. Any other path on the content origin is not a file to keep.
function ownFilePath(cfg: Config, raw: string): string | null {
  const value = raw.replace(/[\t\r\n]/g, "").trim();
  if (!/^(?:https?:)?[\\/]{2}/i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, cfg.publicContentOrigin);
  } catch {
    return null;
  }
  if (url.origin !== new URL(cfg.publicContentOrigin).origin || url.username !== "" || url.password !== "") return null;
  return OWN_ROUTE.test(url.pathname) ? url.pathname + url.search + url.hash : null;
}

// The local path for a reference, or null when the reference is left as it is. Only the artifact's
// own markup (no base) may name Folio's files; a stylesheet fetched from a CDN may not.
async function localPath(run: Run, raw: string, base: string | null, isCss: boolean, ancestors: string[]): Promise<string | null> {
  if (base === null) {
    const own = ownFilePath(run.cfg, raw);
    if (own !== null) return own;
  }
  const url = absoluteUrl(raw, base);
  return url ? `/_cdn/${await localSha(run, url, isCss, ancestors)}` : null;
}

// ---- css ----

// Comments and @namespace rules are matched first so a url() inside one is skipped (a namespace's URL
// is a name, never fetched). Groups: 1-3 @import url(), 4-5 @import "string", 6-8 plain url().
const CSS_REF =
  /\/\*[\s\S]*?\*\/|@namespace\b[^;]*;?|@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)|"([^"]*)"|'([^']*)')|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']*))\s*\)/gi;

// One reference in a stylesheet: where it sits, what it points at, and which form it was written in.
export type CssRef = { start: number; end: number; raw: string; kind: "import-url" | "import-string" | "url" };

// Every url() and @import in `css`, in order; references inside comments are not listed. The one
// place the stylesheet reference syntax is read, for the localizer and for single-file export.
export function cssRefs(css: string): CssRef[] {
  const refs: CssRef[] = [];
  for (const m of css.matchAll(CSS_REF)) {
    if (m[0].startsWith("/*") || /^@namespace/i.test(m[0])) continue;
    const importUrl = m[1] ?? m[2] ?? m[3];
    const importString = m[4] ?? m[5];
    const plain = m[6] ?? m[7] ?? m[8];
    refs.push({
      start: m.index,
      end: m.index + m[0].length,
      raw: importUrl ?? importString ?? plain ?? "",
      kind: importString !== undefined ? "import-string" : importUrl !== undefined ? "import-url" : "url",
    });
  }
  return refs;
}

// The reference spelled in its own form with `value` as its target.
export function cssRefText(kind: CssRef["kind"], value: string): string {
  return kind === "import-string" ? `@import "${value}"` : kind === "import-url" ? `@import url("${value}")` : `url("${value}")`;
}

async function rewriteCss(run: Run, css: string, base: string | null, ancestors: string[]): Promise<string> {
  let out = "";
  let last = 0;
  for (const ref of cssRefs(css)) {
    const local = await localPath(run, ref.raw, base, ref.kind !== "url", ancestors);
    if (local === null) continue;
    out += css.slice(last, ref.start) + cssRefText(ref.kind, local);
    last = ref.end;
  }
  return out + css.slice(last);
}

// `baseUrl` is the URL the stylesheet was served from (relative references resolve against it), or
// null for a stylesheet that is part of the published artifact, whose relative references stay as written.
export async function localizeCss(
  db: Database, cfg: Config, css: string, baseUrl: string | null, fetcher: Fetcher = defaultFetcher,
): Promise<{ css: string; fetched: string[] }> {
  const run: Run = { db, cfg, fetcher, fetched: [] };
  return { css: await rewriteCss(run, css, baseUrl, []), fetched: run.fetched };
}

// ---- import maps ----
// A browser resolves a module specifier through the page's import map, so the map is where CDN
// modules are made local. Module bytes are stored as published: a module's relative imports are
// redirected with a `scopes` entry for that one importer, which also copes with import cycles (a
// rewritten file's hash would depend on itself).

type PageScripts = { inline: string[]; remoteModules: string[]; ownModules: boolean };
type ImportEntries = Record<string, unknown>;

const moduleScanner = new Bun.Transpiler({ loader: "js" });
const URL_LIKE = /^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i;
// import(name) or import("a" + b): a target no scan can read.
const COMPUTED_IMPORT = /\bimport\s*\(\s*(?:[^'"`\s)]|(?:'[^']*'|"[^"]*"|`[^`]*`)\s*[^\s)])/;
const isJavaScript = (type: string) => /javascript|ecmascript/i.test(baseType(type));

function scanModule(code: string) {
  try {
    return moduleScanner.scanImports(code);
  } catch {
    return null; // not parseable here, so it will not run in the browser either
  }
}

export function parseMap(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null; // a browser ignores a map that is not JSON, and so does this
  }
}

// True when the value is a URL the localizer must fetch. Throws nothing: the fetch applies the rules.
const remoteValue = (cfg: Config, value: unknown): value is string =>
  typeof value === "string" && ownFilePath(cfg, value) === null && absoluteUrl(value, null) !== null;

const mapRefused = (key: string, why: string) => new CdnError(key, "not_allowed", why);

function mapEntries(map: Record<string, unknown>): ImportEntries[] {
  const scopes = isObject(map.scopes) ? Object.values(map.scopes).filter(isObject) : [];
  return [isObject(map.imports) ? map.imports : {}, ...scopes];
}

const hasRemoteEntry = (cfg: Config, map: Record<string, unknown>) =>
  mapEntries(map).some((entries) => Object.values(entries).some((v) => remoteValue(cfg, v)));

// A full URL to one of Folio's own files, which is shortened to its root-relative path.
const hasOwnUrl = (cfg: Config, map: Record<string, unknown>) =>
  mapEntries(map).some((entries) => Object.values(entries).some((v) => typeof v === "string" && ownFilePath(cfg, v) !== null));

// A prefix entry maps a whole directory, which no single blob can stand for, so it is turned into
// exact entries for what the page imports through it. That is only right if all the page's module
// code can be read here.
function assertPrefixesReadable(prefixes: [string, URL][], scripts: PageScripts): void {
  if (prefixes.length === 0) return;
  const key = prefixes[0]![0];
  const refuse = (what: string) =>
    mapRefused(key, `import map prefix ${key} cannot be made local because ${what}; list each file as an exact entry instead`);
  if (scripts.ownModules) throw refuse("the page loads its own module files, whose imports Folio does not read");
  for (const code of scripts.inline) {
    if (COMPUTED_IMPORT.test(code)) throw refuse("a script computes an import target");
    const imports = scanModule(code);
    if (imports === null) throw refuse("a module script could not be read");
    if (imports.some((i) => /^\.{0,2}\//.test(i.path))) throw refuse("a module imports the page's own files");
  }
}

async function localizeImportMap(run: Run, source: string, scripts: PageScripts): Promise<string> {
  const map = parseMap(source);
  if (map === null || (!hasRemoteEntry(run.cfg, map) && !hasOwnUrl(run.cfg, map))) return source;
  if (isObject(map.scopes) && Object.values(map.scopes).some((e) => isObject(e) && Object.values(e).some((v) => remoteValue(run.cfg, v)))) {
    throw mapRefused("scopes", "import map scopes that point at a CDN are not supported; use top-level entries");
  }

  const given: ImportEntries = isObject(map.imports) ? map.imports : {};
  const kept: Record<string, unknown> = {};
  const exact = new Map<string, URL>();
  const prefixes: [string, URL][] = [];
  for (const [key, value] of Object.entries(given)) {
    if (typeof value === "string" && ownFilePath(run.cfg, value) !== null) {
      kept[key] = ownFilePath(run.cfg, value);
    } else if (!remoteValue(run.cfg, value)) {
      kept[key] = value;
    } else {
      const url = absoluteUrl(value, null)!;
      if (!key.endsWith("/")) exact.set(key, url);
      else if (url.pathname.endsWith("/")) prefixes.push([key, url]);
      else throw mapRefused(key, `import map prefix ${key} must map to a URL ending in /`);
    }
  }
  prefixes.sort((a, b) => b[0].length - a[0].length); // the longest match wins, as in a browser
  assertPrefixesReadable(prefixes, scripts);

  const imports: Record<string, string> = {};
  const scopes: Record<string, Record<string, string>> = {};
  const seen = new Map<string, string>();
  const usedPrefixes = new Set<string>();

  const addScoped = (importer: string, key: string, path: string) => {
    const scope = (scopes[`/_cdn/${importer}`] ??= {});
    if (scope[key] !== undefined && scope[key] !== path) throw fetchFailed(key, "two imports of one module resolve to the same local path");
    scope[key] = path;
  };

  // What a bare specifier means through this map: an entry here, or null for one the map has no CDN
  // entry for (the browser reports that as it would have anyway).
  const followBare = async (specifier: string): Promise<void> => {
    const direct = exact.get(specifier);
    if (direct) {
      imports[specifier] = `/_cdn/${await follow(direct)}`;
      return;
    }
    const prefix = prefixes.find(([key]) => specifier.startsWith(key));
    if (!prefix) return;
    usedPrefixes.add(prefix[0]);
    const target = new URL(specifier.slice(prefix[0].length), prefix[1]);
    if (!target.href.startsWith(prefix[1].href)) throw mapRefused(specifier, "this import leaves the directory its import map prefix maps");
    imports[specifier] = `/_cdn/${await follow(target)}`;
  };

  // Stores a module and everything it imports; the answer is its sha.
  const follow = async (url: URL): Promise<string> => {
    const known = seen.get(url.href);
    if (known) return known;
    if (seen.size >= MAX_MODULES) throw fetchFailed(url.href, `an import map pulls in more than ${MAX_MODULES} files`);
    const sha = await localSha(run, url, false, []);
    seen.set(url.href, sha);
    const entry = cdnEntry(run.db, sha);
    if (!entry || !isJavaScript(entry.contentType)) return sha;
    for (const { path, kind } of scanModule(await Bun.file(blobPath(run.cfg.dataDir, sha)).text()) ?? []) {
      try {
        if (!URL_LIKE.test(path)) {
          await followBare(path);
          continue;
        }
        const target = absoluteUrl(path, url.href);
        if (!target) continue; // data: and the like need no copy
        const local = `/_cdn/${await follow(target)}`;
        const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(path);
        addScoped(sha, isAbsolute ? target.href : new URL(path, `https://placeholder.invalid/_cdn/${sha}`).pathname, local);
      } catch (err) {
        // A lazy import the rules refuse fails when it runs; the page may never ask for it.
        if (kind !== "dynamic-import" || !(err instanceof CdnError)) throw err;
      }
    }
    return sha;
  };

  for (const specifier of exact.keys()) await followBare(specifier);
  for (const src of scripts.remoteModules) {
    const url = absoluteUrl(src, null);
    if (url) await follow(url);
  }
  for (const code of scripts.inline) {
    for (const { path } of scanModule(code) ?? []) if (!URL_LIKE.test(path)) await followBare(path);
  }
  for (const [key] of prefixes) {
    if (!usedPrefixes.has(key)) {
      throw mapRefused(key, `nothing on the page visibly imports through import map prefix ${key}; list each file as an exact entry instead`);
    }
  }

  const out: Record<string, unknown> = { ...map, imports: { ...kept, ...imports } };
  if (Object.keys(scopes).length > 0) out.scopes = { ...(isObject(map.scopes) ? map.scopes : {}), ...scopes };
  return JSON.stringify(out).replace(/</g, "\\u003c"); // this text sits inside a <script>
}

// ---- html ----

type Ref = { value: string; css: boolean };
// HTMLRewriter hands attribute values back as written, so `&amp;` in a URL is still `&amp;`.
const attr = (el: HTMLRewriterTypes.Element, name: string): string => decodeEntities(el.getAttribute(name)!);
const refKey = (ref: Ref) => `${ref.css ? "css" : "file"}\0${ref.value}`;

function loadingLink(rel: string | null): { css: boolean } | null {
  const tokens = (rel ?? "").toLowerCase().split(/\s+/);
  return tokens.some((t) => LOADING_RELS.has(t)) ? { css: tokens.includes("stylesheet") } : null;
}

// Two passes over the page, since HTMLRewriter handlers are synchronous: the first reads every
// reference and <style> block, the localizer resolves them, the second writes the results back.
export async function localize(
  db: Database, cfg: Config, html: string, fetcher: Fetcher = defaultFetcher,
): Promise<{ html: string; fetched: string[] }> {
  const refs = new Map<string, Ref>();
  const styles = new Set<string>();
  const maps = new Set<string>();
  const scripts: PageScripts = { inline: [], remoteModules: [], ownModules: false };
  let styleText = "";
  let mapText = "";
  let inlineCode: string | null = null;
  await new HTMLRewriter()
    .on("script[src]", {
      element(el) {
        const ref = { value: attr(el, "src"), css: false };
        refs.set(refKey(ref), ref);
        if (el.getAttribute("type")?.toLowerCase() === "module") {
          if (absoluteUrl(ref.value, null) === null) scripts.ownModules = true;
          else scripts.remoteModules.push(ref.value);
        }
      },
    })
    .on('script[type="importmap" i]', {
      text(chunk) {
        mapText += chunk.text;
        if (chunk.lastInTextNode) {
          maps.add(mapText);
          mapText = "";
        }
      },
    })
    .on("script:not([src])", {
      element(el) {
        inlineCode = JS_SCRIPT_TYPE.test(el.getAttribute("type") ?? "") ? "" : null;
      },
      text(chunk) {
        if (inlineCode === null) return;
        inlineCode += chunk.text;
        if (chunk.lastInTextNode) {
          scripts.inline.push(inlineCode);
          inlineCode = null;
        }
      },
    })
    .on("link[href]", {
      element(el) {
        const link = loadingLink(el.getAttribute("rel"));
        if (link) {
          const ref = { value: attr(el, "href"), css: link.css };
          refs.set(refKey(ref), ref);
        }
      },
    })
    .on("style", {
      text(chunk) {
        styleText += chunk.text;
        if (chunk.lastInTextNode) {
          styles.add(styleText);
          styleText = "";
        }
      },
    })
    .transform(new Response(html))
    .text();

  const run: Run = { db, cfg, fetcher, fetched: [] };
  if ([...maps].filter((text) => { const map = parseMap(text); return map !== null && hasRemoteEntry(cfg, map); }).length > 1) {
    throw mapRefused("importmap", "a page may have one import map with CDN URLs; merge them into one");
  }
  const localMap = new Map<string, string>();
  for (const text of maps) localMap.set(text, await localizeImportMap(run, text, scripts));
  const local = new Map<string, string | null>();
  for (const [key, ref] of refs) local.set(key, await localPath(run, ref.value, null, ref.css, []));
  const localStyle = new Map<string, string>();
  for (const css of styles) localStyle.set(css, await rewriteCss(run, css, null, []));

  const swap = (el: HTMLRewriterTypes.Element, name: string, css: boolean) => {
    const path = local.get(refKey({ value: attr(el, name), css }));
    if (path) {
      el.setAttribute(name, path);
      el.removeAttribute("integrity"); // the hash was of the CDN's bytes; a localized stylesheet differs
    }
  };
  let buffered = "";
  let bufferedMap = "";
  const out = await new HTMLRewriter()
    .on("script[src]", { element: (el) => swap(el, "src", false) })
    .on('script[type="importmap" i]', {
      text(chunk) {
        bufferedMap += chunk.text;
        chunk.remove();
        if (chunk.lastInTextNode) {
          chunk.replace(localMap.get(bufferedMap) ?? bufferedMap, { html: true }); // raw text: nothing to escape
          bufferedMap = "";
        }
      },
    })
    .on("link[href]", {
      element(el) {
        const link = loadingLink(el.getAttribute("rel"));
        if (link) swap(el, "href", link.css);
      },
    })
    .on("style", {
      text(chunk) {
        buffered += chunk.text;
        chunk.remove();
        if (chunk.lastInTextNode) {
          chunk.replace(localStyle.get(buffered) ?? buffered, { html: true }); // raw text: nothing to escape
          buffered = "";
        }
      },
    })
    .transform(new Response(html))
    .text();
  const differs = ([before, after]: [string, string]) => before !== after;
  const changed = [...local.values()].some((path) => path !== null) || [...localStyle].some(differs) || [...localMap].some(differs);
  return { html: changed ? out : html, fetched: run.fetched };
}

// ---- serving ----

// The type a localized CDN file is served with, or null when no cache entry stores that sha.
export function cdnEntry(db: Database, sha: string): { contentType: string } | null {
  const row = db.query("SELECT content_type FROM cdn_cache WHERE sha = ? ORDER BY fetched_at DESC LIMIT 1").get(sha) as { content_type: string } | null;
  return row ? { contentType: row.content_type } : null;
}
