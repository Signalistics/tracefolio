// Pure error mapping, publish serialization, and asset upload helpers for src/ui/bridge.js.
import { ApiError, api, notifySignedOut } from "./api.js";
import { fileSize } from "./format.js";

export function underLink(href, src) {
  return typeof href === "string" && href.startsWith(src.slice(0, src.lastIndexOf("/") + 1));
}

// How long the shell waits for the page in the frame to save its storage before it moves the frame on.
export const FLUSH_WAIT_MS = 1000;

// ---- what a refused call tells the page (runtime/types/claude.d.ts) ----
// A capability's own refusal comes back from the runtime route as a 400 with the capability's code, and
// reaches the page as it is. Anything else is the route's (or the network's), never a capability's own
// code: a 404 means this view's access is gone, so the page hears `revoked`; any other (a lapsed sign-in,
// a gateway error, a body too large, the server failing, no connection) is `unavailable`, which a page
// may retry. The publish and upload tables below are their capabilities' own, and take precedence.
const ROUTE_CODES = { 404: "revoked" };

export function relayError(err) {
  if (err instanceof ApiError && err.status === 400 && err.code !== "bad_request") return err.detail;
  const status = err instanceof ApiError ? err.status : null;
  const code = Object.hasOwn(ROUTE_CODES, status) ? ROUTE_CODES[status] : "unavailable";
  return { code, message: String(err?.message ?? err) };
}

// ---- the artifact capability's publish (runtime/types/artifact.d.ts) ----
// The page's argument is untrusted: its shape is checked here, and the server decides the rest
// (the viewer's level, paths, types, sizes, the file count, whether the page is a whole document).

// The code the page gets for each server refusal; any other is upstream_error.
const INVALID_CONTENT = new Set(["bad_path", "bad_type", "not_a_document", "not_utf8"]);
const TOO_LARGE = new Set(["page_too_large", "file_too_large", "too_large"]);

export function publishError(err) {
  const detail = err instanceof ApiError ? err.detail : { code: "upstream_error", message: String(err?.message ?? err) };
  const { code, message } = detail;
  if (code === "conflict") {
    return {
      code, message, live: String(detail.live),
      ...(detail.paths ? { paths: detail.paths } : {}), ...(detail.changed ? { changed: detail.changed } : {}),
    };
  }
  if (code === "not_writer") return { code, message };
  if (TOO_LARGE.has(code)) return { code: "too_large", message };
  if (code === "too_many_files") return { code: "invalid_content", message, limit: { kind: "files", max: detail.max } };
  if (INVALID_CONTENT.has(code)) return { code: "invalid_content", message };
  return { code: "upstream_error", message };
}

class Malformed extends Error {}

export const isPlainObject = (v) => typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));
export const onlyKeys = (v, keys) => Object.keys(v).every((k) => keys.includes(k));
export const isContent = (v) => typeof v === "string" || v instanceof Blob;
// A Blob's own type stands in for a contentType it was not given; its parameters (";charset=...") are
// not part of the media type.
export const typeOf = (content) => (content instanceof Blob && content.type ? content.type.split(";")[0].trim() : undefined);

// One files-form entry as {remove, content, type, ifMatch} (ifMatch undefined: none given).
export function fileEntry(path, entry) {
  if (entry === null) return { remove: true };
  if (isContent(entry)) return { content: entry, type: typeOf(entry) };
  if (isPlainObject(entry) && entry.delete === true && onlyKeys(entry, ["delete", "ifMatch"])) {
    if (entry.ifMatch !== undefined && typeof entry.ifMatch !== "string") throw new Malformed(`${path}: a delete's ifMatch is a sha256`);
    return { remove: true, ifMatch: entry.ifMatch };
  }
  if (isPlainObject(entry) && isContent(entry.content) && onlyKeys(entry, ["content", "contentType", "ifMatch"])) {
    const { content, contentType, ifMatch } = entry;
    if (contentType !== undefined && typeof contentType !== "string") throw new Malformed(`${path}: contentType is a media type`);
    if (ifMatch !== undefined && ifMatch !== null && typeof ifMatch !== "string") throw new Malformed(`${path}: ifMatch is a sha256 or null`);
    return { content, type: contentType ?? typeOf(content), ifMatch };
  }
  throw new Malformed(`${path}: a file is a string, a Blob, {content, contentType?, ifMatch?}, null or {delete: true, ifMatch?}`);
}

// A browser escapes these in a multipart field name (as %22, %0D, %0A) and the server reads the escape
// as it stands, so a file part named with one would be stored under a path the page never named.
const UNSENDABLE_IN_NAME = /["\r\n]/;

// The versions route's form for the page's argument: a whole page (the html form) or an object of
// files. `strict`: the server refuses a page that is not a whole document and a file with no type.
// `text` lists the files the page gave as strings, which the server stores only as text types.
export function publishForm(arg, baseVersion) {
  const form = new FormData();
  form.set("base_version", String(baseVersion));
  form.set("strict", "true");
  if (typeof arg === "string") {
    form.set("page", new Blob([arg])); // a string field would have its line breaks sent as CRLF
    return { form, html: true };
  }
  if (!isPlainObject(arg)) throw new Malformed("publish takes a whole HTML page, or an object of files");
  const remove = [];
  const types = {};
  const text = [];
  const ifMatch = {};
  let checked = false;
  for (const [path, entry] of Object.entries(arg)) {
    const file = fileEntry(path, entry);
    if (file.ifMatch !== undefined) {
      ifMatch[path] = file.ifMatch;
      checked = true;
    }
    if (file.remove) {
      remove.push(path);
      continue;
    }
    const blob = typeof file.content === "string" ? new Blob([file.content]) : file.content;
    // The entry file's name: INDEX_FILE in src/domain/paths.ts, written again here because the shell is
    // served as plain JS modules and cannot import it (tests/hygiene.test.ts holds the two equal).
    if (path === "index.html") {
      form.set("page", blob); // the page always travels as `page`
      continue;
    }
    if (UNSENDABLE_IN_NAME.test(path)) throw new Malformed(`${JSON.stringify(path)}: a file's path cannot hold a quote, a carriage return or a line feed`);
    form.append(`file:${path}`, blob);
    if (file.type !== undefined) types[path] = file.type;
    if (typeof file.content === "string") text.push(path);
  }
  if (remove.length > 0) form.set("remove", JSON.stringify(remove));
  if (Object.keys(types).length > 0) form.set("types", JSON.stringify(types));
  if (text.length > 0) form.set("text", JSON.stringify(text));
  if (checked) form.set("if_match", JSON.stringify(ifMatch));
  return { form, html: false };
}

// ---- the assets capability's upload (runtime/types/assets.d.ts) ----
// The Blob is streamed to the assets route as the viewer; the server decides the type, the size, the
// quota and whether this viewer may upload. This checks only the call's shape.

// The code the page gets for each server refusal; any other is upstream_error.
const ASSET_CODES = {
  asset_too_large: "too_large", bad_content_type: "unsupported_type", bad_request: "invalid_request",
  bad_svg: "unsupported_type", // a body declared as SVG that is not an SVG document
  quota_exceeded: "quota_or_state", not_found: "quota_or_state", // the artifact is gone
  not_writer: "not_granted", session_expired: "upstream_auth",
};

export function assetError(err) {
  const { code, message } = err instanceof ApiError ? err.detail : { code: "upstream_error", message: String(err?.message ?? err) };
  return { code: Object.hasOwn(ASSET_CODES, code) ? ASSET_CODES[code] : "upstream_error", message };
}

export const invalidRequest = (message) => ({ ok: false, error: { code: "invalid_request", message } });

// A File's own name goes as it is, for the server to make a stored one (a lone surrogate, which a header
// cannot carry, is the one thing fixed here); a bare Blob has none.
export const assetName = (blob) => (blob instanceof File ? blob.name.toWellFormed() : "");

export async function uploadAsset(mine, base, args) {
  if (!mine.init.serve.includes("assets")) return { ok: false, error: capabilityNotGranted("assets") };
  const [blob, options] = args;
  if (args.length < 1 || args.length > 2 || !(blob instanceof Blob)) return invalidRequest("upload takes a Blob or File, and optionally {type}");
  if (options !== undefined && !(isPlainObject(options) && onlyKeys(options, ["type"]) && (options.type === undefined || typeof options.type === "string"))) {
    return invalidRequest("upload's options are {type?: string}");
  }
  if (blob.size === 0) return invalidRequest("the blob is empty");
  const type = options?.type ?? blob.type;
  if (type === "") return invalidRequest("the blob has no type: pass options.type");
  if (type.includes(";")) return { ok: false, error: { code: "unsupported_type", message: "the type is a bare media type, with no parameters" } };
  try {
    const res = await api(`${base}/assets`, {
      method: "POST", body: blob,
      headers: { "Content-Type": type, "X-Filename": encodeURIComponent(assetName(blob)), "X-Filename-Untrusted": "1" },
    });
    return { ok: true, value: { id: res.id, url: res.url, sizeBytes: res.size, contentType: res.contentType } };
  } catch (err) {
    return { ok: false, error: assetError(err) };
  }
}

// ---- the downloads capability's save (runtime/types/downloads.d.ts) ----
// The server checks the name and size (POST downloads/check); the viewer then confirms the final name
// in the page's <dialog>. Frame code never downloads directly: the file goes out from here, from the
// viewer's own click on Save.

