// Shared HTTP request parsing, authorization, and response helpers for the app port.
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { atLeast, levelFor, type Level } from "../domain/access";
import type { FileIn } from "../domain/artifacts";
import { ROLES, type Role } from "../domain/accounts";
import { isBearerRequest, type Viewer } from "../domain/identity";
import { INDEX_FILE } from "../domain/paths";
import type { RoomPeerMeta } from "../domain/room/hub";
import type { createThrottle } from "../domain/throttle";
import type { VideoTranscoder } from "../domain/transcode";
import { isObject } from "../domain/values";
import type { ThumbnailMaker } from "../export/thumbnail";
import { HttpError, NOT_FOUND_MESSAGE } from "./errors";

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
export const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
export const POSITIVE_INT = /^[1-9]\d{0,15}$/;
export const NON_NEG_INT = /^(0|[1-9]\d{0,15})$/;
// The multipart publish routes and the zip import read a whole body into memory, so a body of
// unknown or excessive length is refused before it is read (assets stream and have their own limits).
export const MAX_BUFFERED_BYTES = 256 * 2 ** 20;
// The JSON bodies (a page's capability call relayed by the shell, a downloads check, a grant set). A page
// can push anything it likes through the shell, and nothing a call may carry comes near this (a db
// document is at most 256 KiB; a storage write, the largest, holds at most two 5 MiB areas' worth).
export const MAX_JSON_BYTES = 32 * 2 ** 20;
// A sign-in or welcome body is a few short strings; anyone may send one, so it is held far smaller.
// So is every body read through readFields: the account, people, update, models and comments routes'.
export const SIGNIN_JSON_BYTES = 64 * 1024;
export const SESSION_ID = /^[0-9a-f]{64}$/;
export const WRONG_CREDENTIALS = "wrong name or password";
export const SCALAR_FIELDS = ["title", "description", "icon", "label"] as const;
// An Artifact type name: also safe as a column value and a label.
export const TYPE_NAME = /^[a-z0-9-]{1,32}$/;

export type Handler = () => Response | Promise<Response>;
// The parts of Bun's server a handler uses: the client's address, lifting the idle timeout for one
// long request, and upgrading a WebSocket (optional in tests that call the handler directly).
export type AddressSource = {
  requestIP(req: Request): { address: string } | null;
  timeout?(req: Request, seconds: number): void;
  upgrade?(req: Request, options: { data: RoomPeerMeta }): boolean;
};

export type AppContext = {
  db: Database;
  cfg: Config;
  builtin: boolean;
  throttle: ReturnType<typeof createThrottle>;
  artifactUrl: (id: string) => string;
  collectionUrl: (id: string) => string;
  restartForUpdate: (to: string) => boolean;
  thumbnails: Pick<ThumbnailMaker, "wake" | "available">;
  transcoder?: Pick<VideoTranscoder, "enqueue">;
};

export const notFound = () => new HttpError(404, "not_found", NOT_FOUND_MESSAGE);
export const badRequest = (message: string, code = "bad_request") => new HttpError(400, code, message);

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function byMethod(req: Request, handlers: Record<string, Handler>): Promise<Response> | Response {
  const handler = handlers[req.method];
  if (handler) return handler();
  throw new HttpError(405, "method_not_allowed", `use ${Object.keys(handlers).join(", ")}`, { Allow: Object.keys(handlers).join(", ") });
}

// A page the viewer opened must never act as the viewer: the browser sends the viewer's sign-in (the
// gateway's, or a session cookie) with a cross-site form or fetch. So every request that can change
// something is checked before anyone is signed in, sign-in itself included. Agents send a bearer
// token a page cannot obtain (a cross-site page cannot set Authorization without a preflight this
// server never grants), so a request carrying one is exempt, unless it also carries a gateway key
// (then it is a gateway user's request, whatever else it says).
export function checkSameSite(req: Request, cfg: Config): void {
  if (SAFE_METHODS.has(req.method) || isBearerRequest(req.headers)) return;
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  if ((site !== null && site !== "same-origin") || (origin !== null && origin !== cfg.publicAppOrigin)) {
    const message = openedElsewhere(req, origin) ? `open TraceFolio at ${cfg.publicAppOrigin}` : "this request did not come from the TraceFolio app";
    throw new HttpError(403, "cross_site", message);
  }
}

// The request was refused, but its page came from this same server under another address (opened at
// 127.0.0.1 while the app origin says localhost, say): the Origin names the very host the request was
// sent to. That only picks the message; the refusal above stands either way.
export function openedElsewhere(req: Request, origin: string | null): boolean {
  return origin !== null && URL.canParse(origin) && new URL(origin).host === req.headers.get("host");
}

// The viewer's level on the artifact, or the refusal: 404 when they may not know it exists
// (no access, trashed, absent: one body for all three), 403 naming what is missing otherwise.
export function requireLevel(db: Database, viewer: Viewer, id: string, need: Level): Level {
  const have = levelFor(db, viewer, id);
  if (have === null) throw notFound();
  if (!atLeast(have, need)) {
    throw need === "owner"
      ? new HttpError(403, "not_owner", "only the owner can do this")
      : new HttpError(403, "not_writer", `this needs ${need} access; you have ${have}`);
  }
  return have;
}

// ---- request parsing ----

const jsonTooLarge = (max: number) => new HttpError(413, "too_large", `a JSON body here is at most ${max} bytes`);

// The body as JSON, refused with 413 past `max` bytes: from its Content-Length before any of it is
// read, else (a chunked body) as soon as the bytes read pass it.
export async function readJson(req: Request, max = MAX_JSON_BYTES): Promise<unknown> {
  const length = req.headers.get("content-length");
  if (length !== null && /^\d+$/.test(length) && Number(length) > max) throw jsonTooLarge(max);
  const chunks: Uint8Array[] = [];
  let seen = 0;
  if (req.body !== null) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += value.length;
      if (seen > max) {
        await reader.cancel();
        throw jsonTooLarge(max);
      }
      chunks.push(value);
    }
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    throw badRequest("the body must be JSON");
  }
}

export function integerParam(value: string | null, name: string): number | undefined {
  if (value === null) return undefined;
  if (!POSITIVE_INT.test(value)) throw badRequest(`${name} must be a positive integer, got ${JSON.stringify(value)}`);
  return Number(value);
}

export function nonNegIntParam(value: string | null, name: string): number {
  if (value === null || !NON_NEG_INT.test(value)) {
    throw badRequest(`${name} must be a non-negative integer, got ${JSON.stringify(value)}`);
  }
  return Number(value);
}

export function parseJsonField(raw: string, name: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw badRequest(`${name} must be JSON`);
  }
}

export function requireBoundedBody(req: Request): void {
  const length = req.headers.get("content-length");
  if (length === null || !/^\d+$/.test(length) || Number(length) > MAX_BUFFERED_BYTES) {
    throw new HttpError(413, "too_large", `send a Content-Length of at most ${MAX_BUFFERED_BYTES} bytes; use the asset upload for large files`);
  }
}

export type Upload = {
  page?: Uint8Array;
  files: FileIn[];
  details: { title?: string; description?: string; icon?: string; label?: string; capabilities?: unknown };
  type?: string;
  collectionId?: string;
  baseVersion?: number;
  remove?: string[];
  ifMatch?: Record<string, string | null>;
  strict?: boolean;
};

// Reads the multipart body. Every part is accounted for: an unknown part name is refused rather
// than ignored, so a misspelled field never silently does nothing. A file's media type comes from
// the `types` part (path -> type), else from its published path (domain/mediatype): Bun's
// formData() discards a part's own Content-Type header (the type it reports is a guess from the
// filename), so a type the sender states has to travel on its own. The `text` part lists the files
// the sender gave as text (a string), which may only be stored as a text type.
export async function readUpload(req: Request, republish: boolean): Promise<Upload> {
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
    throw badRequest("send multipart/form-data");
  }
  requireBoundedBody(req);
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw badRequest("the multipart body could not be read");
  }

  const upload: Upload = { files: [], details: {} };
  const seen = new Set<string>();
  let types: Record<string, unknown> = {};
  let text: string[] = [];
  for (const [name, part] of form.entries() as IterableIterator<[string, string | Blob]>) {
    if (name.startsWith("file:")) {
      if (typeof part === "string") throw badRequest(`${name} must be a file`);
      upload.files.push({ path: name.slice("file:".length), data: part.stream() });
      continue;
    }
    if (seen.has(name)) throw badRequest(`${name} was sent twice`);
    seen.add(name);
    if (name === "page") {
      upload.page = typeof part === "string" ? new TextEncoder().encode(part) : await part.bytes();
      continue;
    }
    if (typeof part !== "string") throw badRequest(`${name} must be text, not a file`);
    if ((SCALAR_FIELDS as readonly string[]).includes(name)) {
      upload.details[name as (typeof SCALAR_FIELDS)[number]] = part;
    } else if (name === "capabilities") {
      upload.details.capabilities = parseJsonField(part, name); // the domain checks it (a CapabilityError is a 400)
    } else if (!republish && name === "type") {
      if (!TYPE_NAME.test(part)) throw badRequest("type must be 1-32 characters of a-z, 0-9 and -");
      upload.type = part;
    } else if (!republish && name === "collection_id") {
      if (part.trim() === "") throw badRequest("collection_id cannot be empty");
      upload.collectionId = part;
    } else if (republish && name === "base_version") {
      upload.baseVersion = integerParam(part, name);
    } else if (republish && name === "remove") {
      const value = parseJsonField(part, name);
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) throw badRequest("remove must be a JSON array of paths");
      upload.remove = value as string[];
    } else if (republish && name === "if_match") {
      const value = parseJsonField(part, name);
      if (!isObject(value) || !Object.values(value).every((v) => v === null || typeof v === "string")) {
        throw badRequest("if_match must be a JSON object of path to sha256 (or null for a file that must not exist)");
      }
      upload.ifMatch = value as Record<string, string | null>;
    } else if (republish && name === "strict") {
      if (part !== "true") throw badRequest('strict is "true" or not sent');
      upload.strict = true;
    } else if (name === "types") {
      const value = parseJsonField(part, name);
      if (!isObject(value) || !Object.values(value).every((v) => typeof v === "string")) throw badRequest("types must be a JSON object of path to media type");
      types = value;
    } else if (name === "text") {
      const value = parseJsonField(part, name);
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) throw badRequest("text must be a JSON array of paths");
      text = value as string[];
    } else {
      throw badRequest(`unknown field ${JSON.stringify(name)}`);
    }
  }
  for (const file of upload.files) {
    if (Object.hasOwn(types, file.path)) file.contentType = types[file.path] as string;
    if (text.includes(file.path)) file.text = true;
  }
  const notAFile = (path: string) => !upload.files.some((file) => file.path === path);
  for (const [part, paths] of [["types", Object.keys(types)], ["text", text]] as const) {
    const stray = paths.find(notAFile);
    if (stray !== undefined) throw badRequest(`${part} names ${JSON.stringify(stray)}, which is not a file part`);
  }
  return upload;
}

// ---- sign-in ----

// The client's address for the throttle: the socket's, or with a trusted proxy in front, the last
// X-Forwarded-For entry (the one that proxy added; earlier entries are whatever the client sent).
export function clientAddress(req: Request, server: AddressSource, cfg: Pick<Config, "trustProxy">): string {
  if (cfg.trustProxy) {
    const last = (req.headers.get("x-forwarded-for") ?? "").split(",").at(-1)!.trim();
    if (last !== "") return last;
  }
  const socket = server.requestIP(req);
  if (socket === null) throw new Error("the request has no client address");
  return socket.address;
}

// Characters a browser drops from a URL or treats as a separator, which could turn "/\t/x" into "//x".
const URL_CONTROL = /[\u0000-\u0020\u007f\\]/;

// Where to return after signing in: a path on this origin, or "/" for anything else ("//host" and
// "/\host" name another host; so would a path the browser rewrites into one).
export function safeNext(raw: string | null, cfg: Pick<Config, "publicAppOrigin">): string {
  if (raw === null || !raw.startsWith("/") || raw.startsWith("//") || URL_CONTROL.test(raw)) return "/";
  const app = new URL(cfg.publicAppOrigin);
  return new URL(raw, app).origin === app.origin ? raw : "/";
}

// A small JSON object of the named fields only: an unknown field is refused rather than ignored, so a
// misspelled one never silently does nothing.
export async function readFields(req: Request, allowed: readonly string[], usage: string): Promise<Record<string, unknown>> {
  return fieldsOf(await readJson(req, SIGNIN_JSON_BYTES), allowed, usage);
}

export function fieldsOf(body: unknown, allowed: readonly string[], usage: string): Record<string, unknown> {
  if (!isObject(body)) throw badRequest(usage);
  const unknown = Object.keys(body).find((k) => !allowed.includes(k));
  if (unknown !== undefined) throw badRequest(`unknown field ${JSON.stringify(unknown)}; ${usage}`);
  return body;
}

// A body field that may be left out, but is text when sent.
export const optionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";
export const isRole = (v: unknown): v is Role => (ROLES as readonly unknown[]).includes(v);

export function noContent(headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 204, headers: { ...headers, "Cache-Control": "no-store" } });
}


export async function readBoundedRequestBody(req: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const length = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > maxBytes) {
    throw new HttpError(413, "too_large", "the audio upload is too large");
  }
  if (req.body === null) return new Uint8Array(new ArrayBuffer(0));
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "too_large", "the audio upload is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};
