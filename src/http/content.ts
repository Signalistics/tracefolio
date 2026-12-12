// HTTP routing for the content port: the untrusted pages, their files, assets, CDN copies and the
// page runtime. Pages run in an opaque-origin sandboxed iframe; the headers set here (CSP, nosniff,
// no referrer) apply to every response, errors included, and are what keep a page contained.
// Access is decided by the view token alone: it names the one version this URL may read.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Config } from "../config";
import { accessEpoch, getArtifact, getVersion, type ManifestEntry } from "../domain/artifacts";
import { isDisabled } from "../domain/accounts";
import { ASSET_PATH, POSTER_TYPE, findAsset } from "../domain/assets";
import { cdnEntry } from "../domain/cdn";
import { isPageType, isTextType } from "../domain/mediatype";
import { PAGE_PREFIX, pageAddress } from "../domain/paths";
import { isTabId, readStorage, storageScript } from "../domain/storage";
import { verifyViewToken, type ViewGrant } from "../domain/viewtoken";
import { blobPath, hasBlob } from "../store/blobs";
import { errorResponse } from "./errors";
import { serveBlob } from "./ranges";
import { SANDBOX_TOKENS } from "./sandbox";

const RUNTIME_VERSION = "0.2.99";
const RUNTIME_ROUTE = `/_runtime/${RUNTIME_VERSION}.js`;
const RUNTIME_ENTRY = join(import.meta.dir, "..", "..", "runtime", "src", "index.ts");
const RUNTIME_TAG = `<script src="${RUNTIME_ROUTE}"></script>`;
const THEME_ROUTE = "/_theme/obsidian.css";
const ARTICLE_CSS_PATH = join(import.meta.dir, "..", "ui", "article.css");

// The page runtime is TypeScript under runtime/src, bundled once per process into the one script pages load.
// An IIFE, so its helpers never leak onto a page's global scope. A failed build is not cached: the next
// request tries again, and the error shows in the log rather than serving a page nothing.
let runtime: Promise<string> | undefined;
export function buildRuntime(): Promise<string> {
  runtime ??= Bun.build({ entrypoints: [RUNTIME_ENTRY], target: "browser", format: "iife", minify: false, sourcemap: "none" })
    .then(async (out) => {
      if (!out.success || out.outputs.length !== 1) throw new Error(`runtime build failed: ${out.logs.join("; ")}`);
      return out.outputs[0]!.text();
    })
    .catch((err) => {
      runtime = undefined;
      throw err;
    });
  return runtime;
}

// Only the viewer shell, on the app origin, may frame a page. The CSP sandbox gives a page opened
// top-level (a /_blob/ link to an HTML or SVG asset, say) the same opaque origin the iframe's
// sandbox attribute gives it, so its script never runs as the content origin.
function securityHeaders(cfg: Config): Record<string, string> {
  return {
    "Content-Security-Policy":
      "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
      `frame-ancestors ${cfg.publicAppOrigin}; sandbox ${SANDBOX_TOKENS}`,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), display-capture=(), accelerometer=(), gyroscope=(), magnetometer=()",
  };
}
const IMMUTABLE = "public, max-age=31536000, immutable";
const PAGE_FILE = "private, max-age=300";

const SHA = /^[0-9a-f]{64}$/;

// How a route's successful responses are cached and whether a page may fetch them cross-origin
// (the page's opaque origin makes its own fetch('data.json') cross-origin).
type Route = { cache: string; cors: boolean };
const NO_ROUTE: Route = { cache: "no-store", cors: false };

const notFound = () => errorResponse(404, "not_found", "not found");
const EXPIRED_MESSAGE = "this view link has expired; reopen the artifact";

// The routes a page may fetch cross-origin (its opaque origin makes even its own files cross-origin).
const CORS_PREFIXES = [PAGE_PREFIX, "/_blob/", "/_cdn/"];
// An HTTP field-name list, "x-requested-with, content-type": only this is echoed back to a preflight.
const HEADER_LIST = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:[ \t]*,[ \t]*[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/;
const PREFLIGHT_MAX_AGE_SEC = "600";

// A page's fetch with a non-safelisted header (jQuery's X-Requested-With, a JSON Content-Type) is
// preflighted. The answer carries no content, so it checks no token and looks nothing up.
function preflight(req: Request): Response {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, HEAD",
    "Access-Control-Max-Age": PREFLIGHT_MAX_AGE_SEC,
  };
  const asked = req.headers.get("access-control-request-headers");
  if (asked !== null && HEADER_LIST.test(asked)) headers["Access-Control-Allow-Headers"] = asked;
  return new Response(null, { status: 204, headers });
}

// `anonymous` is for a render whose picture every viewer will see (a thumbnail): its pages carry no
// one's saved storage, and a link whose user was disabled still serves. Only the render, in this
// process, passes it; the network content port never does.
export function contentHandler(db: Database, cfg: Config, opts: { anonymous?: boolean } = {}): (req: Request) => Promise<Response> {
  const anonymous = opts.anonymous === true;
  const security = securityHeaders(cfg);
  void buildRuntime().catch(() => {}); // start now; a failure is reported by the request that needs it
  return async (req) => {
    let route = NO_ROUTE;
    let res: Response;
    try {
      const path = new URL(req.url).pathname;
      if (req.method === "OPTIONS" && CORS_PREFIXES.some((p) => path.startsWith(p))) {
        route = { cache: "no-store", cors: true };
        res = preflight(req);
      } else if (req.method !== "GET" && req.method !== "HEAD") {
        res = errorResponse(405, "method_not_allowed", "the content port only serves GET and HEAD", { Allow: "GET, HEAD" });
      } else {
        if (path.startsWith(PAGE_PREFIX)) {
          route = { cache: PAGE_FILE, cors: true };
          res = await pageFile(db, cfg, req, path.slice(PAGE_PREFIX.length), route, anonymous);
        } else if (path.startsWith("/_blob/")) {
          route = { cache: IMMUTABLE, cors: true };
          res = asset(db, cfg, req, path.slice("/_blob/".length), route);
        } else if (path.startsWith("/_cdn/")) {
          route = { cache: IMMUTABLE, cors: true };
          res = cdnFile(db, cfg, req, path.slice("/_cdn/".length));
        } else if (path === RUNTIME_ROUTE) {
          route = { cache: "no-cache", cors: false };
          res = new Response(await buildRuntime(), { headers: { "Content-Type": textType("application/javascript") } });
        } else if (path === THEME_ROUTE) {
          route = { cache: "no-cache", cors: true };
          res = new Response(Bun.file(ARTICLE_CSS_PATH), { headers: { "Content-Type": textType("text/css") } });
        } else {
          res = notFound();
        }
      }
    } catch (err) {
      console.error("content port:", err);
      res = errorResponse(500, "internal", "internal error");
    }
    return finish(req, res, route, security);
  };
}

// Headers are set on the response in place: re-wrapping res.body would lose a file slice's bounds
// (Bun streams a sliced file's body from the slice start to the end of the file).
function finish(req: Request, res: Response, route: Route, security: Record<string, string>): Response {
  for (const [name, value] of Object.entries(security)) res.headers.set(name, value);
  if (route.cors) res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Cache-Control", res.status >= 400 ? "no-store" : route.cache);
  return req.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
}

// Text types are served as UTF-8 unless they say otherwise, so a page never has its charset guessed.
function textType(type: string): string {
  return isTextType(type) && !/;\s*charset=/i.test(type) ? `${type}; charset=utf-8` : type;
}

function blob(cfg: Config, req: Request, sha: string, type: string): Response {
  if (!hasBlob(cfg.dataDir, sha)) return notFound();
  return serveBlob(req, blobPath(cfg.dataDir, sha), textType(type));
}

// rest is the address after PAGE_PREFIX (see pageAddress).
async function pageFile(db: Database, cfg: Config, req: Request, rest: string, route: Route, anonymous: boolean): Promise<Response> {
  const { token, file: filePath } = pageAddress(rest);
  if (token === "") return notFound();
  const grant = verifyViewToken(cfg, token, new Date());
  if ("error" in grant) {
    const message = grant.error === "token_expired" ? EXPIRED_MESSAGE : "this view link is not valid";
    return errorResponse(401, grant.error, message);
  }
  const artifact = getArtifact(db, grant.artifactId);
  if (!artifact || artifact.deletedAt !== null) return notFound();
  // Who may see it changed since this link was made: the viewer shell asks for a new one, and gets
  // one only if they still have access.
  if (grant.epoch !== accessEpoch(db, grant.artifactId)) return errorResponse(401, "token_expired", EXPIRED_MESSAGE);
  // So is a link whose user's account was disabled since: the same answer, and no new one follows.
  if (!anonymous && isDisabled(db, grant.user)) return errorResponse(401, "token_expired", EXPIRED_MESSAGE);
  const version = getVersion(db, grant.artifactId, grant.version);
  if (!version) return notFound();

  // Own properties only: a path such as "constructor" must not find something on Object.prototype.
  if (filePath === null || !Object.hasOwn(version.manifest, filePath)) return notFound();
  const entry = version.manifest[filePath] as ManifestEntry;
  if (!isPageType(entry.type)) return blob(cfg, req, entry.sha, entry.type);
  const res = await htmlFile(db, cfg, req, entry, grant, route, anonymous);
  res.headers.append("Vary", "Sec-Fetch-Dest"); // one URL, two bodies: a cached one must not answer the other kind of request
  return res;
}

// What goes in front of a page's own markup: the viewer's storage for it, then the runtime. The
// viewer is the token's user (an agent's link names the user it acts for); `tab` is the shell's
// browser-tab id from the address, ignored unless it is one.
function pageScripts(db: Database, url: URL, grant: ViewGrant, anonymous: boolean): string {
  if (anonymous) return storageScript({ local: {}, session: {}, tab: null }) + RUNTIME_TAG;
  const tab = url.searchParams.get("tab");
  const snapshot = readStorage(db, grant.user, grant.artifactId, isTabId(tab) ? tab : null);
  return storageScript({ ...snapshot, tab: isTabId(tab) ? tab : null }) + RUNTIME_TAG;
}

// Every HTML file is a page the viewer can land on, so a navigation to one gets the runtime and the
// viewer's storage, and is never cached (the storage changes under it). Anything else asking for it
// (a page's fetch of a fragment, say) gets the file exactly as stored.
async function htmlFile(
  db: Database, cfg: Config, req: Request, entry: ManifestEntry, grant: ViewGrant, route: Route, anonymous: boolean,
): Promise<Response> {
  if (!isNavigation(req)) return blob(cfg, req, entry.sha, entry.type);
  if (!hasBlob(cfg.dataDir, entry.sha)) return notFound();
  route.cache = "no-store";
  // The viewer shell checks a link with HEAD every few seconds: the page itself need not be read.
  if (req.method === "HEAD") return new Response(null, { headers: { "Content-Type": textType(entry.type) } });
  const bytes = await Bun.file(blobPath(cfg.dataDir, entry.sha)).bytes();
  const html = strictUtf8(bytes);
  const scripts = pageScripts(db, new URL(req.url), grant, anonymous);
  if (html !== null) return new Response(await withScripts(html, scripts), { headers: { "Content-Type": textType(entry.type) } });
  // Not UTF-8, so the header must not say it is: the document's own BOM or <meta> names its charset.
  return new Response(withScriptsInBytes(bytes, scripts), { headers: { "Content-Type": entry.type } });
}

// A request with no Sec-Fetch-Dest (an older client, a direct request) is taken for a navigation.
function isNavigation(req: Request): boolean {
  const dest = req.headers.get("sec-fetch-dest");
  return dest === null || dest === "document" || dest === "iframe";
}

function strictUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

// Puts the scripts (the viewer's storage, then the runtime) first in <head>, so it runs before any of the page's own scripts. Without a
// <head> it goes first in <html> (the parser opens the head for it), else straight after a doctype,
// else at the very start.
async function withScripts(html: string, scripts: string): Promise<string> {
  for (const tag of ["head", "html"]) {
    let found = false;
    const out = await new HTMLRewriter()
      .on(tag, {
        element(el) {
          if (found) return;
          found = true;
          el.prepend(scripts, { html: true });
        },
      })
      .transform(new Response(html))
      .text();
    if (found) return out;
  }
  const doctype = /^﻿?\s*<!doctype\b[^>]*>/i.exec(html)?.[0] ?? "";
  return doctype + scripts + html.slice(doctype.length);
}

// The start of a document, read a byte to a character: ASCII markup keeps its place in any
// ASCII-compatible charset, and nothing past the opening tags is looked at.
const PROLOG_BYTES = 2 ** 20;
const SKIPPED = /(?:[ \t\r\n\f]+|<!--(?:-?>|[\s\S]*?--!?>))*/y;
const DOCTYPE = /<!doctype\b[^>]*>/iy;
const OPEN_HTML = /<html(?=[ \t\r\n\f/>])(?:[^>"']|"[^"]*"|'[^']*')*>/iy;
const OPEN_HEAD = /<head(?=[ \t\r\n\f/>])(?:[^>"']|"[^"]*"|'[^']*')*>/iy;
const UTF8_BOM = "\xEF\xBB\xBF";

// Where the runtime goes in a non-UTF-8 document: after <head>, else after the doctype, else first.
function runtimeOffset(prolog: string): number {
  let at = prolog.startsWith(UTF8_BOM) ? UTF8_BOM.length : 0;
  const skip = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    if (!pattern.test(prolog)) return false;
    at = pattern.lastIndex;
    return true;
  };
  let fallback = at;
  skip(SKIPPED);
  if (skip(DOCTYPE)) fallback = at;
  skip(SKIPPED);
  skip(OPEN_HTML);
  skip(SKIPPED);
  return skip(OPEN_HEAD) ? at : fallback;
}

// The scripts are ASCII, so they can be spliced into a document in an ASCII-compatible charset without
// decoding it. UTF-16 is not one: its bytes are left exactly as they are, and that page runs without
// the runtime (it still displays; its outside links stay blocked by the frame).
function withScriptsInBytes(bytes: Uint8Array<ArrayBuffer>, scripts: string): Uint8Array<ArrayBuffer> {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return bytes;
  const at = runtimeOffset(Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, PROLOG_BYTES)).toString("latin1"));
  const tag = new TextEncoder().encode(scripts);
  const out = new Uint8Array(bytes.length + tag.length);
  out.set(bytes.subarray(0, at));
  out.set(tag, at);
  out.set(bytes.subarray(at), at + tag.length);
  return out;
}

// rest is "<asset id>" (the stored file, possibly remuxed or converted for streaming),
// "<asset id>/poster", or "<asset id>/original" (the untouched uploaded master).
function asset(db: Database, cfg: Config, req: Request, rest: string, route: Route): Response {
  const m = ASSET_PATH.exec(rest);
  if (!m) return notFound();
  const found = findAsset(db, m[1]!);
  if (!found) return notFound();
  const owner = getArtifact(db, found.artifactId);
  if (!owner || owner.deletedAt !== null) return notFound();
  if (m[2] === "info") {
    route.cache = "no-store";
    return Response.json({
      playable: found.playable,
      transcodeStatus: found.transcodeStatus,
      transcodeError: found.transcodeError,
      durationSec: found.durationSec,
      vcodec: found.vcodec,
      acodec: found.acodec,
      width: found.width,
      height: found.height,
      fps: found.fps,
      size: found.size,
      filename: found.filename,
      hasPoster: found.posterSha !== null,
      hasOriginal: found.originalSha !== null,
    });
  }
  if (m[2] === "poster") {
    return found.posterSha === null ? notFound() : blob(cfg, req, found.posterSha, POSTER_TYPE);
  }
  if (m[2] === "original") {
    const sha = found.originalSha ?? found.sha;
    const res = blob(cfg, req, sha, found.originalSha ? "application/octet-stream" : found.contentType);
    if (res.status >= 400) return res;
    const asciiFallback = found.filename.replace(/[^\x20-\x7e]|["\\]/g, "_") || "download";
    const utf8Encoded = encodeURIComponent(found.filename).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    res.headers.set("Content-Disposition", `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`);
    return res;
  }
  // While background conversion is running, sha will switch to the playable MP4 once ready: do not cache immutable.
  if (found.transcodeStatus === "pending" || found.transcodeStatus === "converting") {
    route.cache = "no-store";
  }
  return blob(cfg, req, found.sha, found.contentType);
}

function cdnFile(db: Database, cfg: Config, req: Request, sha: string): Response {
  if (!SHA.test(sha)) return notFound();
  const entry = cdnEntry(db, sha);
  return entry ? blob(cfg, req, sha, entry.contentType) : notFound();
}
