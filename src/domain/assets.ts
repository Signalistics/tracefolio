// Domain: uploaded assets, served by id at /_blob/<id>. Owns the assets table, the size classes,
// SVG sanitizing and video preparation order. Plain values in and out; no HTTP types.
import type { Database } from "bun:sqlite";
import createDOMPurify from "dompurify";
import { JSDOM, type DOMWindow } from "jsdom";
import type { Config } from "../config";
import { blobPath, putBlob } from "../store/blobs";
import { ACTION_LEVELS, actingUser, atLeast, levelFor, type Level } from "./access";
import { getVersion, holdBlob, releaseBlobs, type Capabilities } from "./artifacts";
import { configOf, declares } from "./capabilities";
import type { Viewer } from "./identity";
import { newAssetId } from "./ids";
import { baseType, isContentType, isTextType } from "./mediatype";
import { prepareVideo, probeVideo, type VideoFacts } from "./video";

export type AssetRef = { sha: string; contentType: string; artifactId: string; posterSha: string | null };

export type AssetRow = {
  id: string;
  artifactId: string;
  sha: string;
  contentType: string;
  size: number;
  uploader: string;
  filename: string;
  createdAt: string;
  playable: boolean | null; // null for anything that is not a video
  durationSec: number | null;
  vcodec: string | null;
  acodec: string | null;
  width: number | null;
  height: number | null;
  posterSha: string | null;
};

function quotaError(usage: AssetUsage): AssetError {
  return new AssetError("quota_exceeded", `this artifact stores at most ${usage.maxFiles} assets and ${usage.maxBytes} bytes`);
}

export type AssetIn = { stream: ReadableStream<Uint8Array>; contentType: string; filename: string };

export type AssetErrorCode = "asset_too_large" | "bad_content_type" | "bad_request" | "not_uploader" | "quota_exceeded" | "bad_svg";
export class AssetError extends Error {
  constructor(readonly code: AssetErrorCode, message: string) {
    super(message);
    this.name = "AssetError";
  }
}

// What follows /_blob/ in an asset's address: its id, then /poster for a video's poster.
export const ASSET_PATH = /^([0-9a-f]{32})(\/poster)?$/;
export const POSTER_TYPE = "image/webp";

const SVG_BYTES = 2 * 2 ** 20;
const MAX_FILENAME = 255;
const CONTROL = /[\u0000-\u001f\u007f]/;

function checkContentType(contentType: string): string {
  const trimmed = contentType.trim();
  if (!isContentType(trimmed)) throw new AssetError("bad_content_type", "Content-Type must be a media type such as image/png");
  return trimmed;
}

function checkFilename(filename: string): string {
  if (filename === "") throw new AssetError("bad_request", "X-Filename is required");
  if (filename.length > MAX_FILENAME) throw new AssetError("bad_request", `X-Filename is at most ${MAX_FILENAME} characters`);
  if (CONTROL.test(filename)) throw new AssetError("bad_request", "X-Filename must not contain control characters");
  if (/[/\\]/.test(filename) || filename === "." || filename === "..") {
    throw new AssetError("bad_request", "X-Filename must be a file name, not a path");
  }
  return filename;
}

// A file name a page's own File carries (whatever the viewer's disk allows) made into one `checkFilename`
// accepts: the part after the last `/` or `\`, control characters replaced by `_`, cut to the limit on a
// character boundary (a surrogate pair is never split), and "upload" when nothing is left.
export function filenameFromPage(raw: string): string {
  const name = (raw.split(/[/\\]/).pop() ?? "").replace(new RegExp(CONTROL, "g"), "_");
  let out = "";
  for (const ch of name) {
    if (out.length + ch.length > MAX_FILENAME) break;
    out += ch;
  }
  return out === "" || out === "." || out === ".." ? "upload" : out;
}

// The size limit that applies to a media type, and what to call it when it is exceeded.
function sizeClass(cfg: Config, type: string): { max: number; label: string } {
  const base = baseType(type);
  if (base.startsWith("video/")) return { max: cfg.limits.videoBytes, label: "video" };
  if (base === "image/svg+xml") return { max: SVG_BYTES, label: "SVG" };
  if (isTextType(base)) return { max: cfg.limits.textBytes, label: "text" };
  return { max: cfg.limits.binaryBytes, label: "binary" };
}

// Passes the stream through, failing it as soon as more than max bytes have gone by, so an
// oversized upload is cut off at the limit rather than read to the end.
function limited(src: ReadableStream<Uint8Array>, max: number, error: () => AssetError): ReadableStream<Uint8Array> {
  let seen = 0;
  return src.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.length;
        if (seen > max) throw error();
        controller.enqueue(chunk);
      },
    }),
  );
}

// ---- SVG ----

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

type Svg = { window: DOMWindow; purify: ReturnType<typeof createDOMPurify> };
let svgTools: Svg | null = null;

// jsdom is the DOM DOMPurify supports on a server. Built on first use, so startup does not pay for it.
function tools(): Svg {
  if (svgTools) return svgTools;
  const window = new JSDOM("").window;
  const purify = createDOMPurify(window as unknown as Parameters<typeof createDOMPurify>[0]);
  // <use> may only point inside the file: an outside file it names could bring its own scripts.
  purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.localName !== "use") return;
    for (const a of [...node.attributes]) if (a.localName === "href" && !a.value.trim().startsWith("#")) node.removeAttributeNode(a);
  });
  return (svgTools = { window, purify });
}

// Browsers read image/svg+xml as XML, so DOMPurify works on the XML parse, not an HTML one. Its
// allowlist knows elements by their usual names: <svg:rect> becomes <rect>, an XLink attribute
// takes the xlink: prefix, and CDATA (common around <style>) becomes the plain text it stands for.
function normalize(doc: Document, node: Node): void {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === 4 /* CDATA_SECTION_NODE */) {
      child.replaceWith(doc.createTextNode((child as CharacterData).data));
      continue;
    }
    if (child.nodeType !== 1 /* ELEMENT_NODE */) continue;
    let el = child as Element;
    if (el.namespaceURI === SVG_NS && el.prefix !== null) {
      const plain = doc.createElementNS(SVG_NS, el.localName);
      for (const a of [...el.attributes]) plain.setAttributeNodeNS(a.cloneNode() as Attr);
      plain.append(...el.childNodes);
      el.replaceWith(plain);
      el = plain;
    }
    for (const a of [...el.attributes]) {
      if (a.namespaceURI === XLINK_NS && a.prefix !== "xlink") {
        el.removeAttributeNode(a);
        el.setAttributeNS(XLINK_NS, `xlink:${a.localName}`, a.value);
      }
    }
    normalize(doc, el);
  }
}

// Keeps what draws and drops what runs: scripts, foreignObject, event attributes, javascript: links,
// animations that rewrite a link, and <use> of outside files (DOMPurify's SVG allowlist, plus <use>).
// A file that is not well-formed SVG is refused, as a browser would refuse to draw it. The content
// port's sandbox is the real boundary; this keeps the stored file clean.
export function sanitizeSvg(svg: string): string {
  const { window, purify } = tools();
  const doc = new window.DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (doc.getElementsByTagName("parsererror").length > 0) throw new AssetError("bad_svg", "an SVG must be well-formed XML");
  if (root.namespaceURI !== SVG_NS || root.localName !== "svg") throw new AssetError("bad_svg", "an SVG file must have <svg> as its root");
  normalize(doc, doc);
  const body = purify.sanitize(doc.documentElement, {
    USE_PROFILES: { svg: true, svgFilters: true }, ADD_TAGS: ["use"], RETURN_DOM: true,
  });
  const out = new window.XMLSerializer();
  return [...body.childNodes].map((n) => out.serializeToString(n)).join("");
}

async function readSvg(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const bytes = await new Response(body).bytes();
  if (bytes.length === 0) throw new AssetError("bad_request", "the upload body is empty");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AssetError("bad_svg", "an SVG must be UTF-8 text");
  }
  return new TextEncoder().encode(sanitizeSvg(text));
}

// ---- who may use assets ----

// What a viewer's assets calls reach: every asset ("all"), or only the ones they uploaded ("own").
export type AssetScope = "all" | "own";

// The one rule for who may upload, list and delete (runtime/types/assets.d.ts): whoever holds
// the level `assets.write` needs reaches every asset; a Contributor reaches their own when the version
// declares `{upload: "interact"}`; no one else reaches any. A page is served `assets` when it declares
// it and the viewer has a scope; the routes use the scope alone, so an editor may still upload (the
// CLI does) to a page that declares nothing.
export function assetScope(caps: Capabilities | null, level: Level | null): AssetScope | null {
  if (atLeast(level, ACTION_LEVELS["assets.write"])) return "all";
  if (configOf(caps, "assets")?.upload === "interact" && atLeast(level, "interact")) return "own";
  return null;
}

export function assetsServed(caps: Capabilities | null, level: Level | null, current: Capabilities | null): boolean {
  return declares(caps, "assets") && assetScope(current, level) !== null;
}

// The viewer's scope on the artifact now: the current version's declaration, and their level.
export function assetScopeFor(db: Database, viewer: Viewer, artifactId: string): AssetScope | null {
  return assetScope(getVersion(db, artifactId, undefined)?.capabilities ?? null, levelFor(db, viewer, artifactId));
}

// What is recorded as the uploader: an agent uploads as the user it acts for, so that user's own
// assets include its uploads.
export const uploaderOf = (viewer: Viewer): string => actingUser(viewer);

// The uploader a scope is held to, or undefined when it reaches every asset.
export const onlyUploader = (scope: AssetScope, viewer: Viewer): string | undefined => (scope === "own" ? uploaderOf(viewer) : undefined);

// ---- the table ----

type DbRow = {
  id: string; artifact_id: string; sha: string; content_type: string; size: number; uploader: string;
  filename: string; created_at: string; playable: number | null; duration_sec: number | null;
  vcodec: string | null; acodec: string | null; width: number | null; height: number | null; poster_sha: string | null;
};

function toRow(r: DbRow): AssetRow {
  return {
    id: r.id, artifactId: r.artifact_id, sha: r.sha, contentType: r.content_type, size: r.size,
    uploader: r.uploader, filename: r.filename, createdAt: r.created_at,
    playable: r.playable === null ? null : r.playable === 1,
    durationSec: r.duration_sec, vcodec: r.vcodec, acodec: r.acodec, width: r.width, height: r.height,
    posterSha: r.poster_sha,
  };
}

export function findAsset(db: Database, id: string): AssetRef | null {
  const row = db.query("SELECT sha, content_type, artifact_id, poster_sha FROM assets WHERE id = ?").get(id) as
    | { sha: string; content_type: string; artifact_id: string; poster_sha: string | null }
    | null;
  return row ? { sha: row.sha, contentType: row.content_type, artifactId: row.artifact_id, posterSha: row.poster_sha } : null;
}

// The public address of an asset (its poster, for a video that has one) on the content origin.
export function assetUrl(cfg: Pick<Config, "publicContentOrigin">, id: string, poster = false): string {
  return `${cfg.publicContentOrigin}/_blob/${id}${poster ? "/poster" : ""}`;
}

// The asset id an address names (a content-origin URL or a /_blob/ path, not a poster's), or null.
export function assetIdFrom(cfg: Pick<Config, "publicContentOrigin">, address: string): string | null {
  let url: URL;
  try {
    url = new URL(address, cfg.publicContentOrigin);
  } catch {
    return null;
  }
  if (url.origin !== new URL(cfg.publicContentOrigin).origin || !url.pathname.startsWith("/_blob/")) return null;
  const m = ASSET_PATH.exec(url.pathname.slice("/_blob/".length));
  return m && m[2] === undefined ? m[1]! : null;
}

// What a page may name an asset by: its id, or a url naming it (as an upload or a listing gave it).
export function assetIdOfRef(cfg: Pick<Config, "publicContentOrigin">, ref: string): string | null {
  const bare = ASSET_PATH.exec(ref);
  return bare ? (bare[2] === undefined ? bare[1]! : null) : assetIdFrom(cfg, ref);
}

// The public address of the poster stored for the video at `address`, or null when it is not a
// Folio asset or has none.
export function storedPosterUrl(db: Database, cfg: Pick<Config, "publicContentOrigin">, address: string): string | null {
  const id = assetIdFrom(cfg, address);
  return id !== null && findAsset(db, id)?.posterSha ? assetUrl(cfg, id, true) : null;
}

// The artifact's assets, oldest first; only `uploader`'s when one is named.
export function listAssets(db: Database, artifactId: string, uploader?: string): AssetRow[] {
  const rows = (uploader === undefined
    ? db.query("SELECT * FROM assets WHERE artifact_id = ? ORDER BY created_at, id").all(artifactId)
    : db.query("SELECT * FROM assets WHERE artifact_id = ? AND uploader = ? ORDER BY created_at, id").all(artifactId, uploader)) as DbRow[];
  return rows.map(toRow);
}

// Removes the row only; the blob goes when purgeTrash finds nothing referencing it. False when the
// artifact has no such asset. With `onlyBy`, an asset someone else uploaded is refused (not_uploader).
export function deleteAsset(db: Database, artifactId: string, assetId: string, onlyBy?: string): boolean {
  return db.transaction(() => {
    const row = db.query("SELECT uploader FROM assets WHERE id = ? AND artifact_id = ?").get(assetId, artifactId) as { uploader: string } | null;
    if (!row) return false;
    if (onlyBy !== undefined && row.uploader !== onlyBy) throw new AssetError("not_uploader", "this asset was uploaded by someone else");
    db.query("DELETE FROM assets WHERE id = ? AND artifact_id = ?").run(assetId, artifactId);
    return true;
  })();
}

export type AssetUsage = { files: number; bytes: number; maxFiles: number; maxBytes: number };

// What the whole artifact stores (every uploader's), against its limits.
export function assetUsage(db: Database, cfg: Pick<Config, "limits">, artifactId: string): AssetUsage {
  const { files, bytes } = db.query("SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM assets WHERE artifact_id = ?").get(artifactId) as
    { files: number; bytes: number };
  return { files, bytes, maxFiles: cfg.limits.assetFiles, maxBytes: cfg.limits.assetBytes };
}

// ---- upload ----

export async function uploadAsset(
  db: Database,
  cfg: Config,
  artifactId: string,
  uploader: string,
  input: AssetIn,
): Promise<AssetRow> {
  const contentType = checkContentType(input.contentType);
  const filename = checkFilename(input.filename);
  const { max, label } = sizeClass(cfg, contentType);
  // Refused before a byte is read when the artifact is already full, and cut off if the body would fill it.
  const usage = assetUsage(db, cfg, artifactId);
  const room = usage.maxBytes - usage.bytes;
  if (usage.files >= usage.maxFiles || room <= 0) throw quotaError(usage);
  const body = limited(
    limited(input.stream, room, () => quotaError(usage)),
    max, () => new AssetError("asset_too_large", `a ${label} asset is at most ${max} bytes`),
  );
  const isVideo = baseType(contentType).startsWith("video/");

  const stored = await putBlob(cfg.dataDir, baseType(contentType) === "image/svg+xml" ? await readSvg(body) : body);
  if (stored.size === 0) throw new AssetError("bad_request", "the upload body is empty");
  const held = [stored.sha];
  holdBlob(stored.sha);
  try {
    let sha = stored.sha;
    let facts: VideoFacts | null = null;
    let posterSha: string | null = null;
    if (isVideo) {
      facts = await probeVideo(blobPath(cfg.dataDir, sha));
      if (facts.playable) {
        const prepared = await prepareVideo(cfg, sha, facts.durationSec);
        sha = prepared.sha;
        posterSha = prepared.posterSha ?? null;
        for (const s of [sha, posterSha]) if (s !== null && !held.includes(s)) { held.push(s); holdBlob(s); }
      }
    }
    const row: AssetRow = {
      id: newAssetId(), artifactId, sha, contentType,
      size: sha === stored.sha ? stored.size : Bun.file(blobPath(cfg.dataDir, sha)).size,
      uploader, filename, createdAt: new Date().toISOString(),
      playable: facts ? facts.playable : null,
      durationSec: facts?.durationSec ?? null, vcodec: facts?.vcodec ?? null, acodec: facts?.acodec ?? null,
      width: facts?.width ?? null, height: facts?.height ?? null, posterSha,
    };
    // The room is checked by the insert itself, so two uploads that both found room cannot both take it.
    const inserted = db.query(
      `INSERT INTO assets (id, artifact_id, sha, content_type, size, uploader, filename, created_at,
         playable, duration_sec, vcodec, acodec, width, height, poster_sha)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM assets WHERE artifact_id = ?) < ?
         AND (SELECT COALESCE(SUM(size), 0) FROM assets WHERE artifact_id = ?) + ? <= ?`,
    ).run(
      row.id, row.artifactId, row.sha, row.contentType, row.size, row.uploader, row.filename, row.createdAt,
      row.playable === null ? null : row.playable ? 1 : 0,
      row.durationSec, row.vcodec, row.acodec, row.width, row.height, row.posterSha,
      artifactId, usage.maxFiles, artifactId, row.size, usage.maxBytes,
    );
    if (inserted.changes === 0) throw quotaError(usage);
    return row;
  } finally {
    releaseBlobs(held);
  }
}
