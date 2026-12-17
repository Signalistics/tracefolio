// HTTP routing for the app port: the JSON API, the built-in sign-in and welcome links, the account,
// people, models, comments and update routes, plus the gallery, viewer, account, models, people, sign-in and
// welcome pages (http/ui.ts). Each route parses the request, asks the domain modules, and writes the
// answer; the rules (levels, limits, conflicts, scopes) live in the domain.
import type { Database } from "bun:sqlite";
import { dispatch, initFor, parseCall, serveList } from "../bridge/dispatch";
import type { Config } from "../config";
import {
  ACTION_LEVELS, GRANT_LEVELS, actingUser, atLeast, collectionLevelFor, levelFor, listCollectionGrants, listGrants, ownerOf, setCollectionGrants, setGrants, type Grant, type Level,
} from "../domain/access";
import {
  ROLES, WELCOME_PATH, accountView, canManagePeople, changePassword, completeLink, inspectLink, invite, isAdmin, issueLink, listAccounts, personExists,
  requirePerson, signIn, updateAccount, welcomeLink, type Role,
} from "../domain/accounts";
import {
  accessEpoch, createArtifact, getArtifact, getVersion, listArtifacts, listVersions, publishVersion, restoreArtifact,
  trashArtifact, type FileIn,
} from "../domain/artifacts";
import {
  assetScopeFor, assetUrl, checkAssetContentType, checkAssetFilename, deleteAsset, filenameFromPage, listAssets, onlyUploader, uploadAsset, uploaderOf, type AssetRow, type AssetScope,
} from "../domain/assets";
import {
  assertCanAddToCollection, collectionIdsInScope, createCollection, deleteCollection, describeCollection, getCollection, listCollections, setArtifactCollection, updateCollection, visibleCollectionRefs, type CollectionSummary,
} from "../domain/collections";
import {
  changeThread, listThreads, openCounts, readThread, removeComment, removeThread, reply, startThread, waitingThreads,
} from "../domain/comments";
import { askAgain, revertEdit, sendToModel, stopAnswer } from "../domain/comments/answers";
import { declares } from "../domain/capabilities";
import {
  DICTATION_LIMITS, assertDictationAllowed, dictationSettingsView, runDictation, setDefaultDictationChoice, setDictationChoice,
  testDictation, withDictationSlot, type DictationChoiceInput,
} from "../domain/dictation";
import { checkDownload } from "../domain/downloads";
import type { RoomPeerMeta } from "../domain/room/hub";
import { actor, isBearerRequest, resolveViewer, sessionCookie, sessionSetCookie, type Viewer } from "../domain/identity";
import { recordPerson } from "../domain/people";
import { listConsentPermissions, setConsent } from "../domain/permissions";
import { isPinned, pin, unpin } from "../domain/pins";
import { INDEX_FILE, PAGE_PREFIX } from "../domain/paths";
import { baseType } from "../domain/mediatype";
import { SampleError, prepareSample } from "../domain/sample";
import type { VideoTranscoder } from "../domain/transcode";
import { buildTypedArtifact } from "../domain/types";
import { isTypedArtifactKind, TYPED_ARTIFACTS } from "../domain/types/schemas";
import { renderVideoReviewPage, renderVideoUploadingPage } from "../domain/types/video";
import { appendUploadChunk, cancelUpload, getUpload, startUpload } from "../domain/uploads";
import { runTts, setDefaultTtsChoice, setTtsChoice, testTts, ttsSettingsView, type TtsChoiceInput } from "../domain/tts";
import { SCOPES, defaultScope, idsInScope, type Scope } from "../domain/scopes";
import { endSession, endSessionOf, listSessions } from "../domain/signins";
import { createThrottle } from "../domain/throttle";
import { currentThumbs, thumbOf } from "../domain/thumbnails";
import { createAgentToken, listAgentTokensFor, revokeAgentToken } from "../domain/tokens";
import { applyUpdate } from "../domain/selfupdate";
import { refreshModels, saveThenDiscover, testRole } from "../domain/models/ask";
import {
  addInstanceProvider, addPersonalKey, removePersonalKey, removeProvider, setPersonalModels, updateInstanceProvider,
} from "../domain/models/providers";
import { LEVELS as MODEL_LEVELS, setChoice, setDefaultChoice, type ModelChoice, type RoleName, type Slot } from "../domain/models/roles";
import { defaultsShown, modelsView, rolesShown } from "../domain/models/view";
import { checkNow, dismiss, installDir, setChecksEnabled, updateStatus } from "../domain/updates";
import {
  createWebhook, deleteWebhook, listDeliveries, listWebhooks, rotateWebhookSecret, sendTestWebhook, updateWebhook,
} from "../domain/webhooks";
import { isObject } from "../domain/values";
import { issueViewToken } from "../domain/viewtoken";
import { FORMATS, PAPERS, exportArtifact, type Format, type Paper } from "../export";
import { importBundle } from "../export/bundle";
import type { ThumbnailMaker } from "../export/thumbnail";
import { blobPath, hasBlob } from "../store/blobs";
import { HttpError, NOT_FOUND_MESSAGE, toResponse } from "./errors";
import { eventStream } from "./events";
import { serveBlob } from "./ranges";
import { uiPages } from "./ui";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const POSITIVE_INT = /^[1-9]\d{0,15}$/;
const NON_NEG_INT = /^(0|[1-9]\d{0,15})$/;
// The multipart publish routes and the zip import read a whole body into memory, so a body of
// unknown or excessive length is refused before it is read (assets stream and have their own limits).
const MAX_BUFFERED_BYTES = 256 * 2 ** 20;
// The JSON bodies (a page's capability call relayed by the shell, a downloads check, a grant set). A page
// can push anything it likes through the shell, and nothing a call may carry comes near this (a db
// document is at most 256 KiB; a storage write, the largest, holds at most two 5 MiB areas' worth).
const MAX_JSON_BYTES = 32 * 2 ** 20;
// A sign-in or welcome body is a few short strings; anyone may send one, so it is held far smaller.
// So is every body read through readFields: the account, people, update, models and comments routes'.
const SIGNIN_JSON_BYTES = 64 * 1024;
const SESSION_ID = /^[0-9a-f]{64}$/;
const WRONG_CREDENTIALS = "wrong name or password";
const SCALAR_FIELDS = ["title", "description", "icon", "label"] as const;
// An Artifact type name: also safe as a column value and a label.
const TYPE_NAME = /^[a-z0-9-]{1,32}$/;

type Handler = () => Response | Promise<Response>;
// The parts of Bun's server a handler uses: the client's address, lifting the idle timeout for one
// long request, and upgrading a WebSocket (optional in tests that call the handler directly).
export type AddressSource = {
  requestIP(req: Request): { address: string } | null;
  timeout?(req: Request, seconds: number): void;
  upgrade?(req: Request, options: { data: RoomPeerMeta }): boolean;
};

const notFound = () => new HttpError(404, "not_found", NOT_FOUND_MESSAGE);
const badRequest = (message: string, code = "bad_request") => new HttpError(400, code, message);

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function byMethod(req: Request, handlers: Record<string, Handler>): Promise<Response> | Response {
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
function checkSameSite(req: Request, cfg: Config): void {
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
function openedElsewhere(req: Request, origin: string | null): boolean {
  return origin !== null && URL.canParse(origin) && new URL(origin).host === req.headers.get("host");
}

// The viewer's level on the artifact, or the refusal: 404 when they may not know it exists
// (no access, trashed, absent: one body for all three), 403 naming what is missing otherwise.
function requireLevel(db: Database, viewer: Viewer, id: string, need: Level): Level {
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
async function readJson(req: Request, max = MAX_JSON_BYTES): Promise<unknown> {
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

function integerParam(value: string | null, name: string): number | undefined {
  if (value === null) return undefined;
  if (!POSITIVE_INT.test(value)) throw badRequest(`${name} must be a positive integer, got ${JSON.stringify(value)}`);
  return Number(value);
}

function nonNegIntParam(value: string | null, name: string): number {
  if (value === null || !NON_NEG_INT.test(value)) {
    throw badRequest(`${name} must be a non-negative integer, got ${JSON.stringify(value)}`);
  }
  return Number(value);
}

function parseJsonField(raw: string, name: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw badRequest(`${name} must be JSON`);
  }
}

function requireBoundedBody(req: Request): void {
  const length = req.headers.get("content-length");
  if (length === null || !/^\d+$/.test(length) || Number(length) > MAX_BUFFERED_BYTES) {
    throw new HttpError(413, "too_large", `send a Content-Length of at most ${MAX_BUFFERED_BYTES} bytes; use the asset upload for large files`);
  }
}

type Upload = {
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
async function readUpload(req: Request, republish: boolean): Promise<Upload> {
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
async function readFields(req: Request, allowed: readonly string[], usage: string): Promise<Record<string, unknown>> {
  return fieldsOf(await readJson(req, SIGNIN_JSON_BYTES), allowed, usage);
}

function fieldsOf(body: unknown, allowed: readonly string[], usage: string): Record<string, unknown> {
  if (!isObject(body)) throw badRequest(usage);
  const unknown = Object.keys(body).find((k) => !allowed.includes(k));
  if (unknown !== undefined) throw badRequest(`unknown field ${JSON.stringify(unknown)}; ${usage}`);
  return body;
}

// A body field that may be left out, but is text when sent.
const optionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";
const isRole = (v: unknown): v is Role => (ROLES as readonly unknown[]).includes(v);

function noContent(headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 204, headers: { ...headers, "Cache-Control": "no-store" } });
}

// ---- routes ----

// `restartForUpdate` is asked once an update is installed, after which the response still goes out;
// it says whether the process restarts (the server's, which knows if systemd will start it again).
// `thumbnails` is the server's background maker: woken by each new version, asked whether it can work.
export function appHandler(
  db: Database, cfg: Config, restartForUpdate: (to: string) => boolean = () => false,
  thumbnails: Pick<ThumbnailMaker, "wake" | "available"> = { wake() {}, available: () => false },
  transcoder?: Pick<VideoTranscoder, "enqueue">,
): (req: Request, server: AddressSource) => Promise<Response> {
  const ui = uiPages(cfg);
  const builtin = cfg.auth === "builtin";
  const throttle = createThrottle(); // this server's own sign-in limits
  // An artifact's link in the app, as every answer that names one gives it.
  const artifactUrl = (id: string): string => `${cfg.publicAppOrigin}/a/${id}`;
  const collectionUrl = (id: string): string => `${cfg.publicAppOrigin}/c/${id}`;

  const collectionJson = (c: CollectionSummary) => ({
    id: c.id,
    owner: c.owner,
    title: c.title,
    description: c.description,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    url: collectionUrl(c.id),
    level: c.level,
    canManage: c.canManage,
    canAdd: c.canAdd,
    artifactCount: c.artifactCount,
    shared: c.shared,
    thumbnails: c.previewThumbs.map((t) => `/api/artifacts/${t.artifactId}/thumbnail/${t.version}`),
  });

  // Hands the browser its new session; the one it had (if any) ends.
  const startedSession = (req: Request, cookie: string): Response => {
    const old = sessionCookie(req.headers, cfg);
    if (old !== null) endSession(db, old);
    return noContent({ "Set-Cookie": sessionSetCookie(cfg, cookie) });
  };

  // A new session every time.
  const signin = async (req: Request, server: AddressSource): Promise<Response> => {
    const body = await readJson(req, SIGNIN_JSON_BYTES);
    const { name, password } = isObject(body) ? body : ({} as Record<string, unknown>);
    if (typeof name !== "string" || typeof password !== "string") throw badRequest('send {"name": ..., "password": ...}');
    const result = await signIn(db, throttle, { name, password, address: clientAddress(req, server, cfg), agent: req.headers.get("user-agent") ?? "" }, new Date());
    if ("refused" in result) {
      throw result.refused === "throttled" ? new HttpError(429, "throttled", WRONG_CREDENTIALS) : new HttpError(401, "bad_credentials", WRONG_CREDENTIALS);
    }
    return startedSession(req, result.cookie);
  };

  // A link's token is a 256-bit secret, so guessing one is not worth throttling; what matters is that every
  // bad one answers alike (accounts.ts), and that the token travels in a body, never in a URL.
  const welcomeBody = async (req: Request): Promise<{ token: string; body: Record<string, unknown> }> => {
    const body = await readJson(req, SIGNIN_JSON_BYTES);
    if (!isObject(body) || typeof body.token !== "string") throw badRequest('send {"token": ...}');
    return { token: body.token, body };
  };

  // The link makes the first admin, or sets the password of the account it was made for, and signs them in.
  const welcome = async (req: Request, server: AddressSource): Promise<Response> => {
    const { token, body } = await welcomeBody(req);
    const { name, displayName, password } = body;
    if (typeof password !== "string" || !optionalString(name) || !optionalString(displayName)) {
      throw badRequest('send {"token": ..., "password": ..., and for the setup link "name": ..., "displayName": ...}');
    }
    const { cookie } = await completeLink(
      db, token, { name, displayName, password },
      { address: clientAddress(req, server, cfg), agent: req.headers.get("user-agent") ?? "" }, new Date(),
    );
    return startedSession(req, cookie);
  };

  // What the link is for, so the page knows which fields to show; nothing is used up.
  const welcomeCheck = async (req: Request): Promise<Response> => {
    const { kind, name } = inspectLink(db, (await welcomeBody(req)).token, new Date());
    return json(name === null ? { kind } : { kind, name });
  };

  const signout = (req: Request): Response => {
    const cookie = sessionCookie(req.headers, cfg);
    if (cookie !== null) endSession(db, cookie);
    return noContent({ "Set-Cookie": sessionSetCookie(cfg, null) });
  };

  // ---- the account page: the viewer's own account, sessions and agent tokens ----

  // Passwords, sessions and people belong to the built-in sign-in; behind a gateway these routes do not exist.
  const requireBuiltin = (): void => {
    if (!builtin) throw new HttpError(404, "not_in_gateway_mode", "the gateway signs people in here, so this is not available");
  };

  // The sign-in session the viewer came in by; an agent has none.
  const sessionOf = (viewer: Viewer): string | undefined => (viewer.kind === "user" ? viewer.session : undefined);

  const password = async (req: Request, server: AddressSource, viewer: Viewer): Promise<Response> => {
    const usage = 'send {"current": ..., "password": ...}';
    const { current, password } = await readFields(req, ["current", "password"], usage);
    if (typeof current !== "string" || typeof password !== "string") throw badRequest(usage);
    const address = clientAddress(req, server, cfg);
    await changePassword(db, throttle, { name: actingUser(viewer), current, password, address, keep: sessionOf(viewer) }, new Date());
    return noContent();
  };

  const sessions = (viewer: Viewer): Response =>
    json({ sessions: listSessions(db, actingUser(viewer), sessionOf(viewer)) });

  const endOwnSession = (id: string, viewer: Viewer): Response => {
    if (!SESSION_ID.test(id) || !endSessionOf(db, actingUser(viewer), id)) throw notFound();
    return noContent();
  };

  // A token acts for whoever made it here: the viewer, or the user an agent acts for.
  const makeToken = async (req: Request, viewer: Viewer): Promise<Response> => {
    const usage = 'send {"name": ...}';
    const { name } = await readFields(req, ["name"], usage);
    if (typeof name !== "string") throw badRequest(usage);
    return json({ token: createAgentToken(db, name, actingUser(viewer)) }, 201);
  };

  const tokens = (viewer: Viewer): Response =>
    json({ tokens: listAgentTokensFor(db, actingUser(viewer)).map(({ name, createdAt, lastUsedAt }) => ({ name, createdAt, lastUsedAt })) });

  // Someone else's token answers as a missing one would, so whether it exists is not told.
  const revokeOwnToken = (name: string, viewer: Viewer): Response => {
    if (!revokeAgentToken(db, name, actingUser(viewer))) throw notFound();
    return noContent();
  };

  // Who I am answers an agent too (a read); the rest needs the person (requirePerson).
  const account = (req: Request, server: AddressSource, rest: string, viewer: Viewer): Promise<Response> | Response => {
    if (rest === "") return byMethod(req, { GET: () => json(accountView(db, viewer, cfg)) });
    if (rest !== "/tokens" && !rest.startsWith("/tokens/")) requireBuiltin();
    requirePerson(viewer);
    if (rest === "/tokens") return byMethod(req, { GET: () => tokens(viewer), POST: () => makeToken(req, viewer) });
    const token = /^\/tokens\/([^/]+)$/.exec(rest)?.[1];
    if (token !== undefined) return byMethod(req, { DELETE: () => revokeOwnToken(token, viewer) });
    if (rest === "/password") return byMethod(req, { POST: () => password(req, server, viewer) });
    if (rest === "/sessions") return byMethod(req, { GET: () => sessions(viewer) });
    const session = /^\/sessions\/([^/]+)$/.exec(rest)?.[1];
    if (session !== undefined) return byMethod(req, { DELETE: () => endOwnSession(session, viewer) });
    throw notFound();
  };

  // ---- the people page: admins add and change accounts ----

  const addPerson = async (req: Request): Promise<Response> => {
    const usage = 'send {"name": ..., "role": "admin" | "member", and optionally "displayName": ..., "email": ...}';
    const { name, displayName, email, role } = await readFields(req, ["name", "displayName", "email", "role"], usage);
    if (typeof name !== "string" || !isRole(role) || !optionalString(displayName) || !optionalString(email)) throw badRequest(usage);
    const { link } = invite(db, { name, displayName, email, role }, cfg.publicAppOrigin, new Date());
    return json({ link }, 201);
  };

  const changePerson = async (req: Request, name: string): Promise<Response> => {
    const usage = 'send any of {"role": "admin" | "member", "disabled": true | false, "groups": [...]}';
    const { role, disabled, groups } = await readFields(req, ["role", "disabled", "groups"], usage);
    const groupsOk = groups === undefined || (Array.isArray(groups) && groups.every((g) => typeof g === "string"));
    if ((role !== undefined && !isRole(role)) || (disabled !== undefined && typeof disabled !== "boolean") || !groupsOk) throw badRequest(usage);
    return json(updateAccount(db, name, { role, disabled, groups: groups as string[] | undefined }));
  };

  const people = (req: Request, rest: string, viewer: Viewer): Promise<Response> | Response => {
    requireBuiltin();
    requirePerson(viewer);
    if (!canManagePeople(db, viewer, cfg)) throw new HttpError(403, "not_admin", "only an admin can manage people");
    if (rest === "") return byMethod(req, { GET: () => json({ people: listAccounts(db) }), POST: () => addPerson(req) });
    const m = /^\/([^/]+)(\/reset)?$/.exec(rest);
    if (!m) throw notFound();
    const name = m[1]!;
    if (m[2] !== undefined) {
      return byMethod(req, { POST: () => json({ link: welcomeLink(cfg.publicAppOrigin, issueLink(db, "reset", name, new Date())) }) });
    }
    return byMethod(req, { PATCH: () => changePerson(req, name) });
  };

  // ---- updates: admins see the install's update state and manage its checks ----

  const dismissUpdate = async (req: Request, name: string): Promise<Response> => {
    const usage = 'send {"version": "X.Y.Z"}';
    const { version } = await readFields(req, ["version"], usage);
    if (typeof version !== "string") throw badRequest(usage);
    dismiss(db, name, version);
    return json(updateStatus(db, name));
  };

  const updateSettings = async (req: Request, name: string): Promise<Response> => {
    const usage = 'send {"checksEnabled": true | false}';
    const { checksEnabled } = await readFields(req, ["checksEnabled"], usage);
    if (typeof checksEnabled !== "boolean") throw badRequest(usage);
    setChecksEnabled(db, checksEnabled);
    return json(updateStatus(db, name));
  };

  // Installs the latest release, named so an admin installs only the version they saw.
  const applyLatest = async (req: Request, server: AddressSource): Promise<Response> => {
    const usage = 'send {"version": "X.Y.Z"}, the latest version';
    const { version } = await readFields(req, ["version"], usage);
    if (typeof version !== "string") throw badRequest(usage);
    server.timeout?.(req, 0); // an install may run longer than the idle timeout (bun install alone has 300 s)
    return json(await applyUpdate(db, cfg, { dir: installDir(), version, bun: process.execPath, restart: restartForUpdate }));
  };

  // Every answer but an install's is the state as this admin sees it (whether they dismissed the latest version).
  const updates = (req: Request, server: AddressSource, rest: string, viewer: Viewer): Promise<Response> | Response => {
    requirePerson(viewer);
    if (!isAdmin(db, viewer, cfg)) throw new HttpError(403, "not_admin", "only an admin can manage updates");
    const name = actingUser(viewer);
    if (rest === "") return byMethod(req, { GET: () => json(updateStatus(db, name)) });
    if (rest === "/check") {
      return byMethod(req, {
        POST: async () => {
          await checkNow(db, cfg);
          return json(updateStatus(db, name));
        },
      });
    }
    if (rest === "/apply") return byMethod(req, { POST: () => applyLatest(req, server) });
    if (rest === "/dismiss") return byMethod(req, { POST: () => dismissUpdate(req, name) });
    if (rest === "/settings") return byMethod(req, { PUT: () => updateSettings(req, name) });
    throw notFound();
  };

  // ---- models: each person's providers, keys and model roles; an admin's instance providers and defaults ----

  // A choice of provider, model and level, or null to clear the role.
  const readChoice = async (req: Request): Promise<ModelChoice | null> => {
    const usage = `send {"providerId": "...", "model": "...", "level": ${[...MODEL_LEVELS.map((l) => `"${l}"`), "null"].join(" | ")}}, or null to clear`;
    const body = await readJson(req, SIGNIN_JSON_BYTES);
    if (body === null) return null;
    const { providerId, model, level } = fieldsOf(body, ["providerId", "model", "level"], usage);
    return { providerId, model, level: level ?? null } as ModelChoice; // the domain checks each part
  };

  const saveKey = async (req: Request, name: string): Promise<Response> => {
    const usage = 'send {"catalogId": "...", "key": "...", "manualModels"?: ["..."]}: the address and API style come from the catalog';
    const { catalogId, key, manualModels } = await readFields(req, ["catalogId", "key", "manualModels"], usage);
    if (typeof catalogId !== "string" || typeof key !== "string") throw badRequest(usage);
    const save = () => addPersonalKey(db, cfg, name, catalogId, key, manualModels as string[] | undefined); // the domain checks the list
    return json(await saveThenDiscover(db, cfg, save, fetch, req.signal));
  };

  // A key's typed models only: the key itself and its address are never sent again here.
  const changeKeyModels = async (req: Request, name: string, id: string): Promise<Response> => {
    const { manualModels } = await readFields(req, ["manualModels"], 'send {"manualModels": ["..."]}');
    return json({ provider: setPersonalModels(db, name, id, manualModels as string[]) });
  };

  const addProvider = async (req: Request): Promise<Response> => {
    const usage = 'send {"name": "...", "baseUrl": "...", "api": "...", "key"?: "...", "manualModels"?: ["..."]}';
    const { name, baseUrl, api, key, manualModels } = await readFields(req, ["name", "baseUrl", "api", "key", "manualModels"], usage);
    const input = { name, baseUrl, api, key, manualModels } as Parameters<typeof addInstanceProvider>[2];
    return json(await saveThenDiscover(db, cfg, () => addInstanceProvider(db, cfg, input), fetch, req.signal), 201);
  };

  // A key of "" removes the provider's key; a field left out stays as it is.
  const changeProvider = async (req: Request, id: string): Promise<Response> => {
    const usage = 'send any of {"name", "baseUrl", "api", "key" ("" removes it), "manualModels"}';
    const { key, ...rest } = await readFields(req, ["name", "baseUrl", "api", "key", "manualModels"], usage);
    if (key !== undefined && typeof key !== "string") throw badRequest(usage);
    const patch = { ...rest, ...(key === undefined ? {} : { key: key === "" ? null : key }) } as Parameters<typeof updateInstanceProvider>[3];
    return json(await saveThenDiscover(db, cfg, () => updateInstanceProvider(db, cfg, id, patch), fetch, req.signal));
  };

  const readTtsChoice = async (req: Request): Promise<TtsChoiceInput | null> => {
    const usage = 'send {"providerId": "...", "model": "...", "voices"?: {"warm"?: "...", "clear"?: "...", "bright"?: "...", "deep"?: "..."}} or {"providerId": null}';
    const { providerId, model, voices } = await readFields(req, ["providerId", "model", "voices"], usage);
    if (providerId === null) {
      if (model !== undefined || voices !== undefined) throw badRequest("send only providerId: null to clear TTS");
      return null;
    }
    if (typeof providerId !== "string" || typeof model !== "string") throw badRequest(usage);
    return { providerId, model, ...(voices === undefined ? {} : { voices: voices as TtsChoiceInput["voices"] }) };
  };

  const readDictationChoice = async (req: Request): Promise<DictationChoiceInput | null> => {
    const usage = 'send {"providerId": "...", "model": "...", "language"?: "..."} or {"providerId": null}';
    const { providerId, model, language } = await readFields(req, ["providerId", "model", "language"], usage);
    if (providerId === null) {
      if (model !== undefined || language !== undefined) throw badRequest("send only providerId: null to clear dictation");
      return null;
    }
    if (typeof providerId !== "string" || typeof model !== "string") throw badRequest(usage);
    return { providerId, model, ...(language === undefined ? {} : { language: language as string }) };
  };

  const models = (req: Request, rest: string, viewer: Viewer): Promise<Response> | Response => {
    requirePerson(viewer);
    const name = actingUser(viewer);
    const admin = isAdmin(db, viewer, cfg);
    const needAdmin = () => {
      if (!admin) throw new HttpError(403, "not_admin", "only an admin can manage the instance's model providers and defaults");
    };
    if (rest === "") return byMethod(req, { GET: () => json(modelsView(db, name, admin)) });
    const [, kind, id, action] = /^\/([a-z]+)(?:\/([^/]+)(?:\/([a-z]+))?)?$/.exec(rest) ?? [];
    if (kind === "keys" && id === undefined) return byMethod(req, { POST: () => saveKey(req, name) });
    if (kind === "keys" && action === undefined) {
      return byMethod(req, {
        PATCH: () => changeKeyModels(req, name, id!),
        DELETE: () => {
          removePersonalKey(db, name, id!);
          return json({ removed: true });
        },
      });
    }
    if (kind === "providers" && id === undefined) {
      return byMethod(req, {
        POST: () => {
          needAdmin();
          return addProvider(req);
        },
      });
    }
    if (kind === "providers" && action === undefined) {
      return byMethod(req, {
        PATCH: () => {
          needAdmin();
          return changeProvider(req, id!);
        },
        DELETE: () => {
          needAdmin();
          removeProvider(db, id!);
          return json({ removed: true });
        },
      });
    }
    if (kind === "providers" && action === "refresh") {
      return byMethod(req, { POST: async () => json({ models: await refreshModels(db, cfg, name, admin, id!, fetch, req.signal) }) });
    }
    if (kind === "roles" && id !== undefined && action === undefined) {
      return byMethod(req, {
        PUT: async () => {
          setChoice(db, name, id as Slot, await readChoice(req));
          return json({ roles: rolesShown(db, name) });
        },
      });
    }
    if (kind === "defaults" && id !== undefined && action === undefined) {
      return byMethod(req, {
        PUT: async () => {
          needAdmin();
          setDefaultChoice(db, id as RoleName, await readChoice(req));
          return json({ defaults: defaultsShown(db) });
        },
      });
    }
    if (kind === "test" && id !== undefined && action === undefined) {
      return byMethod(req, { POST: async () => json(await testRole(db, cfg, name, id as Slot, fetch, req.signal)) });
    }
    if (kind === "tts" && id === undefined) {
      return byMethod(req, {
        PUT: async () => {
          setTtsChoice(db, name, await readTtsChoice(req));
          return json({ tts: ttsSettingsView(db, name, admin) });
        },
        DELETE: () => {
          setTtsChoice(db, name, null);
          return json({ tts: ttsSettingsView(db, name, admin) });
        },
      });
    }
    if (kind === "tts" && id === "default" && action === undefined) {
      return byMethod(req, {
        PUT: async () => {
          needAdmin();
          setDefaultTtsChoice(db, await readTtsChoice(req));
          return json({ tts: ttsSettingsView(db, name, admin) });
        },
        DELETE: () => {
          needAdmin();
          setDefaultTtsChoice(db, null);
          return json({ tts: ttsSettingsView(db, name, admin) });
        },
      });
    }
    if (kind === "tts" && id === "test" && action === undefined) {
      return byMethod(req, { POST: async () => json(await testTts(db, cfg, name, { signal: req.signal })) });
    }
    if (kind === "dictation" && id === undefined) {
      return byMethod(req, {
        PUT: async () => {
          setDictationChoice(db, name, await readDictationChoice(req));
          return json({ dictation: dictationSettingsView(db, name, admin) });
        },
        DELETE: () => {
          setDictationChoice(db, name, null);
          return json({ dictation: dictationSettingsView(db, name, admin) });
        },
      });
    }
    if (kind === "dictation" && id === "default" && action === undefined) {
      return byMethod(req, {
        PUT: async () => {
          needAdmin();
          setDefaultDictationChoice(db, await readDictationChoice(req));
          return json({ dictation: dictationSettingsView(db, name, admin) });
        },
        DELETE: () => {
          needAdmin();
          setDefaultDictationChoice(db, null);
          return json({ dictation: dictationSettingsView(db, name, admin) });
        },
      });
    }
    if (kind === "dictation" && id === "test" && action === undefined) {
      return byMethod(req, { POST: async () => json(await testDictation(db, cfg, name, { signal: req.signal })) });
    }
    throw notFound();
  };

  // ---- webhooks: admin-only Standard Webhooks configuration and delivery log ----

  const webhooks = (req: Request, url: URL, rest: string, viewer: Viewer): Promise<Response> | Response => {
    requirePerson(viewer);
    if (!isAdmin(db, viewer, cfg)) {
      throw new HttpError(403, "not_admin", "only an admin can manage webhooks");
    }
    const name = actingUser(viewer);
    if (rest === "") {
      return byMethod(req, {
        GET: () => json(listWebhooks(db, cfg)),
        POST: async () => {
          const usage = 'send {"name": "...", "url": "https://...", "events": ["..."], "enabled"?: true}';
          const { name: hookName, url: hookUrl, events, enabled } = await readFields(req, ["name", "url", "events", "enabled"], usage);
          return json(createWebhook(db, cfg, { name: hookName, url: hookUrl, events, enabled }, name), 201);
        },
      });
    }
    const [, id, action] = /^\/([^/]+)(?:\/([a-z]+))?$/.exec(rest) ?? [];
    if (id === undefined) throw notFound();
    if (action === undefined) {
      return byMethod(req, {
        PATCH: async () => {
          const usage = 'send any of {"name", "url", "events", "enabled"}';
          const fields = await readFields(req, ["name", "url", "events", "enabled"], usage);
          return json({ webhook: updateWebhook(db, cfg, id, fields) });
        },
        DELETE: () => {
          deleteWebhook(db, id);
          return json({ deleted: true });
        },
      });
    }
    if (action === "rotate") return byMethod(req, { POST: () => json(rotateWebhookSecret(db, cfg, id)) });
    if (action === "test") return byMethod(req, { POST: () => json({ delivery: sendTestWebhook(db, cfg, id, name) }, 202) });
    if (action === "deliveries") {
      return byMethod(req, {
        GET: () => json({ deliveries: listDeliveries(db, id, integerParam(url.searchParams.get("limit"), "limit") ?? 50) }),
      });
    }
    throw notFound();
  };

  // ---- comments: an artifact's threads (`ref` is a thread's id or number), and those waiting for an agent ----

  // The domain finds the viewer's level on every call and answers not_found below comment, so no
  // level is asked here: a second check could only answer differently. A malformed body (not an
  // object, an unknown field) is refused with 400 before any lookup, for everyone alike, so that
  // refusal tells nothing about the artifact. `then: "model"` sends the comment to the person's model
  // (domain/comments/answers.ts); the answer arrives in the thread after the response.
  const comments = (req: Request, url: URL, id: string, rest: string, viewer: Viewer): Promise<Response> | Response => {
    const modelHooks = { onPublished: () => thumbnails.wake() };
    if (rest === "") {
      return byMethod(req, {
        // The domain checks `show`, after the viewer's level, so an outsider's bad value is still a 404.
        GET: () => json({ threads: listThreads(db, viewer, id, url.searchParams.get("show") ?? "open") }),
        POST: async () => {
          const usage = 'send {"text": "...", "anchor"?: {...}, "version": n, "then"?: "agent" | "model" | "edit"}';
          const { text, anchor, version, then } = await readFields(req, ["text", "anchor", "version", "then"], usage);
          const thread = then === "model" || then === "edit"
            ? sendToModel(db, cfg, viewer, id, { text, anchor, version, mode: then === "edit" ? "edit" : "answer" }, modelHooks)
            : startThread(db, viewer, id, { text, anchor, version, then }, cfg.publicAppOrigin);
          return json({ thread }, 201);
        },
      });
    }
    const [, answerRef, answerId, action] = /^\/([^/]+)\/answers\/([^/]+)\/(stop|retry|revert)$/.exec(rest) ?? [];
    if (answerRef !== undefined && answerId !== undefined) {
      return byMethod(req, {
        POST: async () => {
          if (action === "stop") return json({ thread: stopAnswer(db, viewer, id, answerRef, answerId) });
          if (action === "revert") return json(await revertEdit(db, cfg, viewer, id, answerRef, answerId, modelHooks));
          const { version } = await readFields(req, ["version"], 'send {"version": n}');
          return json({ thread: askAgain(db, cfg, viewer, id, answerRef, answerId, version, modelHooks) });
        },
      });
    }
    const [, ref, commentId] = /^\/([^/]+)(?:\/replies(?:\/([^/]+))?)?$/.exec(rest) ?? [];
    if (ref === undefined) throw notFound();
    if (rest === `/${ref}`) {
      return byMethod(req, {
        GET: () => json({ thread: readThread(db, viewer, id, ref) }),
        PATCH: async () => {
          const { resolved, waiting } = await readFields(req, ["resolved", "waiting"], 'send {"resolved"?: true | false, "waiting"?: true | false}');
          return json({ thread: changeThread(db, viewer, id, ref, { resolved, waiting }, cfg.publicAppOrigin) });
        },
        DELETE: () => {
          removeThread(db, viewer, id, ref);
          return json({ deleted: true });
        },
      });
    }
    if (commentId === undefined) {
      return byMethod(req, {
        POST: async () => {
          const usage = 'send {"text": "...", "then"?: "agent"}, or {"text": "...", "then": "model" | "edit", "version": n}';
          const { text, then, version } = await readFields(req, ["text", "then", "version"], usage);
          const toModel = then === "model" || then === "edit";
          if (!toModel && version !== undefined) throw badRequest(`version goes only with "then": "model" or "edit"; ${usage}`);
          const thread = toModel
            ? sendToModel(db, cfg, viewer, id, { thread: ref, text, version, mode: then === "edit" ? "edit" : "answer" }, modelHooks)
            : reply(db, viewer, id, ref, { text, then }, cfg.publicAppOrigin);
          return json({ thread }, 201);
        },
      });
    }
    return byMethod(req, { DELETE: () => json({ thread: removeComment(db, viewer, id, ref, commentId) }) });
  };

  const waiting = (viewer: Viewer): Response =>
    json({
      items: waitingThreads(db, viewer).map(({ artifact, thread }) => ({ artifact: { ...artifact, url: artifactUrl(artifact.id) }, thread })),
    });

  // The open count where the domain gave one (the viewer may read comments there), no key otherwise.
  const openCommentsOf = (counts: Map<string, number>, id: string): { openComments?: number } =>
    counts.has(id) ? { openComments: counts.get(id)! } : {};

  // ---- collections: shareable folders of artifacts ----

  const collectionsRoute = (req: Request, url: URL, rest: string, viewer: Viewer): Promise<Response> | Response => {
    if (rest === "") {
      return byMethod(req, {
        GET: () => {
          const scope = url.searchParams.get("scope") ?? "mine";
          if (!(SCOPES as readonly string[]).includes(scope)) throw badRequest(`scope must be one of ${SCOPES.join(", ")}`);
          const addableOnly = url.searchParams.get("addable") === "1" || url.searchParams.get("addable") === "true";
          const items = listCollections(db, viewer, {
            scope: scope as Scope,
            q: url.searchParams.get("q") ?? undefined,
            addableOnly,
          });
          return json({ collections: items.map(collectionJson), thumbnails: thumbnails.available() });
        },
        POST: async () => {
          const usage = 'send {"title": "...", "description"?: "..."}';
          const { title, description } = await readFields(req, ["title", "description"], usage);
          const created = createCollection(db, viewer, { title, description });
          const summary = describeCollection(db, viewer, created.id)!;
          return json({ collection: collectionJson(summary) }, 201);
        },
      });
    }
    const [, id, sub] = /^\/([^/]+)(?:\/([a-z]+))?$/.exec(rest) ?? [];
    if (id === undefined) throw notFound();
    if (sub === undefined) {
      return byMethod(req, {
        GET: () => {
          const summary = describeCollection(db, viewer, id);
          if (!summary) throw notFound();
          return json({
            collection: collectionJson(summary),
            ...(summary.level === "owner" ? { grants: listCollectionGrants(db, id), grantLevels: GRANT_LEVELS } : {}),
          });
        },
        PATCH: async () => {
          const usage = 'send {"title"?: "...", "description"?: "..." | null}';
          const { title, description } = await readFields(req, ["title", "description"], usage);
          updateCollection(db, viewer, id, { title, description });
          const summary = describeCollection(db, viewer, id)!;
          return json({ collection: collectionJson(summary) });
        },
        DELETE: () => {
          const { unfiled } = deleteCollection(db, viewer, id);
          return json({ deleted: true, unfiled });
        },
      });
    }
    if (sub === "grants") {
      return byMethod(req, {
        PUT: async () => {
          const level = collectionLevelFor(db, viewer, id);
          if (level === null) throw notFound();
          if (level !== "owner") throw new HttpError(403, "not_owner", "only the collection owner can change who it is shared with");
          const body = await readJson(req);
          const grants = (body as { grants?: unknown } | null)?.grants;
          if (!Array.isArray(grants) || !grants.every((g) => typeof g === "object" && g !== null)) {
            throw badRequest('send {"grants": [{"principal": ..., "level": ...}]}');
          }
          setCollectionGrants(db, id, grants as Grant[], personExists(db, cfg.auth));
          return json({ grants: listCollectionGrants(db, id) });
        },
      });
    }
    throw notFound();
  };

  const putArtifactCollection = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    const usage = 'send {"collectionId": "<id>" | null}';
    const { collectionId } = await readFields(req, ["collectionId"], usage);
    if (collectionId !== null && (typeof collectionId !== "string" || collectionId.trim() === "")) {
      throw badRequest(usage);
    }
    const result = setArtifactCollection(db, viewer, id, collectionId);
    return json({ artifactId: id, collection: result.collection });
  };

  const create = async (req: Request, viewer: Viewer): Promise<Response> => {
    const upload = await readUpload(req, false);
    if (upload.page === undefined) throw badRequest("a new artifact needs a `page` part");
    if (upload.collectionId !== undefined) assertCanAddToCollection(db, viewer, upload.collectionId);
    const { id, version } = await createArtifact(db, cfg, {
      owner: actingUser(viewer), author: actor(viewer), page: upload.page, files: upload.files, type: upload.type,
      collectionId: upload.collectionId ?? null, ...upload.details,
    });
    thumbnails.wake();
    return json({ id, version, url: artifactUrl(id) }, 201);
  };

  const importZip = async (req: Request, viewer: Viewer): Promise<Response> => {
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/zip")) {
      throw badRequest("send the zip as application/zip");
    }
    requireBoundedBody(req);
    const { id } = await importBundle(db, cfg, actingUser(viewer), actor(viewer), await req.bytes());
    thumbnails.wake();
    return json({ id, version: 1, url: artifactUrl(id) }, 201);
  };

  const list = (url: URL, viewer: Viewer): Response => {
    const scope = url.searchParams.get("scope") ?? "mine";
    if (!(SCOPES as readonly string[]).includes(scope)) throw badRequest(`scope must be one of ${SCOPES.join(", ")}`);
    const limit = integerParam(url.searchParams.get("limit"), "limit") ?? DEFAULT_LIMIT;
    if (limit > MAX_LIMIT) throw badRequest(`limit is at most ${MAX_LIMIT}`);
    const collectionParam = url.searchParams.get("collection");
    const unfiled = url.searchParams.get("unfiled") === "1" || url.searchParams.get("unfiled") === "true";
    let listIds: string[];
    let collectionId: string | undefined;
    let excludeCollectionIds: string[] | undefined;
    let activeCollectionOwner: string | null = null;
    if (collectionParam !== null && collectionParam !== "") {
      if (collectionLevelFor(db, viewer, collectionParam) === null) throw notFound();
      activeCollectionOwner = getCollection(db, collectionParam)?.owner ?? null;
      listIds = idsInScope(db, viewer, "all");
      collectionId = collectionParam;
    } else {
      listIds = idsInScope(db, viewer, scope as Scope);
      if (unfiled) excludeCollectionIds = collectionIdsInScope(db, viewer, scope as Scope);
    }
    const { items, next } = listArtifacts(db, listIds, {
      q: url.searchParams.get("q") ?? undefined,
      limit,
      cursor: url.searchParams.get("cursor") ?? undefined,
      collectionId,
      excludeCollectionIds,
    });
    const thumbs = currentThumbs(db, items.map((a) => a.id));
    const counts = openCounts(db, viewer, items.map((a) => a.id));
    const colRefs = visibleCollectionRefs(db, viewer, items.map((a) => a.collectionId));
    const me = actingUser(viewer);
    const thumbnail = (id: string) => {
      const n = thumbs.get(id);
      return n === undefined ? null : `/api/artifacts/${id}/thumbnail/${n}`;
    };
    return json({
      items: items.map((a) => {
        const col = a.collectionId === null ? null : (colRefs.get(a.collectionId) ?? null);
        return {
          ...a,
          collectionId: col?.id ?? null,
          collection: col ? { id: col.id, title: col.title, url: collectionUrl(col.id) } : null,
          canMove: a.owner === me,
          canRemoveFromCollection: col !== null && (a.owner === me || (activeCollectionOwner !== null && activeCollectionOwner === me)),
          url: artifactUrl(a.id),
          thumbnail: thumbnail(a.id),
          ...openCommentsOf(counts, a.id),
        };
      }),
      next,
      thumbnails: thumbnails.available(),
    });
  };

  const show = (url: URL, id: string, viewer: Viewer): Response => {
    const level = requireLevel(db, viewer, id, "view");
    const version = getVersion(db, id, integerParam(url.searchParams.get("v"), "v"));
    if (!version) throw notFound();
    const artifact = getArtifact(db, id)!;
    const colSummary = artifact.collectionId === null ? null : describeCollection(db, viewer, artifact.collectionId);
    const me = actingUser(viewer);
    const sanitizedArtifact = { ...artifact, collectionId: colSummary?.id ?? null };
    return json({
      artifact: sanitizedArtifact,
      collection: colSummary
        ? {
            id: colSummary.id,
            title: colSummary.title,
            url: collectionUrl(colSummary.id),
            shared: colSummary.shared,
            ...(colSummary.canManage ? { grants: listCollectionGrants(db, colSummary.id) } : {}),
          }
        : null,
      canMove: level === "owner",
      canRemoveFromCollection: colSummary !== null && (level === "owner" || colSummary.owner === me),
      versions: listVersions(db, id),
      manifestVersion: version.n,
      manifest: version.manifest,
      capabilities: version.capabilities,
      level,
      canEdit: atLeast(level, ACTION_LEVELS["files.write"]),
      pinned: isPinned(db, me, id),
      ...openCommentsOf(openCounts(db, viewer, [id]), id),
      ...(level === "owner" ? { grants: listGrants(db, id), grantLevels: GRANT_LEVELS } : {}),
    });
  };

  const publish = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, ACTION_LEVELS["files.write"]);
    const upload = await readUpload(req, true);
    if (upload.baseVersion === undefined) throw badRequest("base_version is required");
    const result = await publishVersion(db, cfg, id, {
      author: actor(viewer), baseVersion: upload.baseVersion, page: upload.page, files: upload.files,
      remove: upload.remove, ifMatch: upload.ifMatch, strict: upload.strict, ...upload.details,
    });
    thumbnails.wake();
    return json({ ...result, url: artifactUrl(id) });
  };

  const restore = (id: string, viewer: Viewer): Response => {
    const owner = ownerOf(db, id);
    if (owner === null) throw notFound();
    if (owner !== actingUser(viewer)) {
      // Someone who can see it is told why; anyone else must not learn it exists.
      requireLevel(db, viewer, id, "owner");
    }
    restoreArtifact(db, id, { publicAppOrigin: cfg.publicAppOrigin, by: actor(viewer) });
    return json({ restored: true });
  };

  const putGrants = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, ACTION_LEVELS["people.add"]);
    const body = await readJson(req);
    const grants = (body as { grants?: unknown } | null)?.grants;
    if (!Array.isArray(grants) || !grants.every((g) => typeof g === "object" && g !== null)) {
      throw badRequest("send {\"grants\": [{\"principal\": ..., \"level\": ...}]}");
    }
    setGrants(db, id, grants as Grant[], personExists(db, cfg.auth));
    return json({ grants: listGrants(db, id) });
  };

  // The page bridge, relayed by the viewer shell. Both ask for an existing version: the shell names the
  // one it loaded in the frame.
  const runtimeVersion = (id: string, v: number | undefined): number => {
    if (v === undefined) throw badRequest("v is required");
    if (!getVersion(db, id, v)) throw notFound();
    return v;
  };

  const runtimeInit = (url: URL, id: string, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const v = runtimeVersion(id, integerParam(url.searchParams.get("v"), "v"));
    return json(initFor(db, viewer, id, v, { exported: false }));
  };

  const runtimeCall = async (req: Request, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    requireLevel(db, viewer, id, "view");
    const body = await readJson(req);
    const rawV = (body as { v?: unknown } | null)?.v;
    const v = runtimeVersion(id, typeof rawV === "number" && Number.isSafeInteger(rawV) && rawV > 0 ? rawV : undefined);
    const call = parseCall(body);
    if (call.cap === "mcp") server?.timeout?.(req, 0);
    const value = await dispatch(db, cfg, viewer, id, v, call, { readOnly: false, signal: req.signal });
    return json({ value });
  };

  const listPermissionsRoute = (url: URL, id: string, viewer: Viewer): Response => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, requested);
    if (!ver) throw notFound();
    const serve = serveList(db, viewer, id, ver.n);
    return json({ permissions: listConsentPermissions(db, viewer, id, serve, cfg, ver.n) });
  };

  const setPermissionRoute = async (req: Request, id: string, cap: string, viewer: Viewer): Promise<Response> => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const { state } = await readFields(req, ["state"], 'send {"state": "granted" | "denied" | "prompt"}');
    return json(setConsent(db, actingUser(viewer), id, cap, state));
  };

  const sampleRoute = async (req: Request, url: URL, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, requested);
    if (!ver) throw notFound();
    const body = await readJson(req);
    const prepared = prepareSample(db, cfg, viewer, id, ver.n, body);
    try {
      server?.timeout?.(req, 0);
      if (!prepared.stream) {
        return json(await prepared.run({ signal: req.signal }));
      }
      const enc = new TextEncoder();
      const sseLine = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const abort = new AbortController();
      const signal = AbortSignal.any([req.signal, abort.signal]);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          const send = (event: string, data: unknown) => {
            if (closed) return;
            try {
              controller.enqueue(sseLine(event, data));
            } catch {
              closed = true;
              abort.abort();
            }
          };
          const close = () => {
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          };
          void prepared
            .run({
              signal,
              onDelta: (whole, delta) => send("delta", { delta, text: whole }),
            })
            .then(
              (result) => {
                send("done", result);
                close();
              },
              (err) => {
                const payload =
                  err instanceof SampleError
                    ? { code: err.code, message: err.message }
                    : { code: "upstream_error", message: "internal error" };
                if (!(err instanceof SampleError)) console.error("sample stream:", err);
                send("error", payload);
                close();
              },
            );
        },
        cancel() {
          abort.abort();
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        },
      });
    } catch (err) {
      prepared.release();
      throw err;
    }
  };

  const ttsRoute = async (req: Request, url: URL, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, requested);
    if (!ver) throw notFound();
    const body = await readJson(req, SIGNIN_JSON_BYTES);
    server?.timeout?.(req, 0);
    const audio = await runTts(db, cfg, viewer, id, ver.n, body, { signal: req.signal });
    return new Response(new Uint8Array(audio.bytes), {
      status: 200,
      headers: {
        "Content-Type": audio.contentType,
        "X-Folio-Voice": audio.voice,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  };

  const readBoundedRequestBody = async (req: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> => {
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

  const dictationRoute = async (req: Request, url: URL, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    requirePerson(viewer);
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, requested);
    if (!ver) throw notFound();
    assertDictationAllowed(db, cfg, viewer, id, ver.n);

    const ct = req.headers.get("content-type") ?? "";
    if (!ct.toLowerCase().startsWith("multipart/form-data")) {
      throw badRequest("send multipart/form-data with a file part", "invalid_argument");
    }
    const viewerName = actingUser(viewer);
    return withDictationSlot(viewerName, async () => {
      const maxBytes = DICTATION_LIMITS.maxAudioBytes + DICTATION_LIMITS.multipartOverheadBytes;
      const raw = await readBoundedRequestBody(req, maxBytes);
      let form: FormData;
      try {
        form = await new Response(raw, { headers: { "content-type": ct } }).formData();
      } catch {
        throw badRequest("the multipart body could not be read", "invalid_argument");
      }

      let filePart: Blob | null = null;
      let explicitContentType: string | undefined;
      let language: string | undefined;
      let prompt: string | undefined;
      const seen = new Set<string>();
      for (const [field, value] of form.entries() as IterableIterator<[string, string | Blob]>) {
        if (seen.has(field)) throw badRequest(`${field} was sent twice`, "invalid_argument");
        seen.add(field);
        if (field === "file") {
          if (typeof value === "string") throw badRequest("file must be an uploaded audio blob", "invalid_argument");
          filePart = value;
        } else if (field === "content_type") {
          if (typeof value !== "string") throw badRequest("content_type must be a string", "invalid_argument");
          explicitContentType = value;
        } else if (field === "language") {
          if (typeof value !== "string") throw badRequest("language must be a string", "invalid_argument");
          language = value;
        } else if (field === "prompt") {
          if (typeof value !== "string") throw badRequest("prompt must be a string", "invalid_argument");
          prompt = value;
        } else {
          throw badRequest(`unknown dictation field ${JSON.stringify(field)}`, "invalid_argument");
        }
      }
      if (filePart === null) {
        throw badRequest("file is required", "invalid_argument");
      }
      const audio = new Uint8Array(await filePart.arrayBuffer());
      const contentType = explicitContentType && explicitContentType.trim() !== "" ? explicitContentType : filePart.type;
      server?.timeout?.(req, 0);
      const result = await runDictation(
        db, cfg, viewer, id, ver.n,
        { audio, contentType, language, prompt },
        { signal: req.signal, slotAcquired: true },
      );
      return json(result);
    });
  };

  const viewToken = (url: URL, id: string, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const requested = integerParam(url.searchParams.get("v"), "v");
    const version = getVersion(db, id, requested);
    if (!version) throw notFound();
    const epoch = accessEpoch(db, id);
    const { token, expiresAt } = issueViewToken(cfg, { artifactId: id, version: version.n, user: actingUser(viewer), epoch });
    return json({ src: `${cfg.publicContentOrigin}${PAGE_PREFIX}${token}/${INDEX_FILE}`, version: version.n, expiresAt, epoch });
  };

  // The stream is for the version the view shows (`v`, else the current one); it filters db events with the rules in force.
  const roomRoute = (req: Request, url: URL, id: string, viewer: Viewer, server?: AddressSource): Response => {
    // WebSocket upgrades are GET requests, so checkSameSite skipped them; enforce same-origin here
    // to stop cross-site WebSocket hijacking (CSWSH).
    const site = req.headers.get("sec-fetch-site");
    const origin = req.headers.get("origin");
    if ((site !== null && site !== "same-origin") || origin === null || origin !== cfg.publicAppOrigin) {
      const message = openedElsewhere(req, origin) ? `open TraceFolio at ${cfg.publicAppOrigin}` : "this request did not come from the TraceFolio app";
      throw new HttpError(403, "cross_site", message);
    }
    if (viewer.kind !== "user") {
      throw new HttpError(403, "needs_person", "only a signed-in person may connect to a room");
    }
    const level = requireLevel(db, viewer, id, "view");
    const v = integerParam(url.searchParams.get("v"), "v");
    const ver = getVersion(db, id, v);
    if (!ver) throw notFound();
    const current = getVersion(db, id, undefined);
    if (!declares(ver.capabilities, "room") || !declares(current?.capabilities ?? null, "room")) {
      throw new HttpError(403, "not_granted", "room is not declared on this artifact");
    }
    const meta: RoomPeerMeta = {
      artifactId: id,
      version: ver.n,
      viewer,
      level,
      reconnectToken: url.searchParams.get("token"),
    };
    if (server?.upgrade?.(req, { data: meta })) return undefined as unknown as Response;
    throw new HttpError(426, "upgrade_required", "use WebSocket to connect to a room");
  };

  const events = (req: Request, url: URL, id: string, viewer: Viewer): Response => {
    const level = requireLevel(db, viewer, id, "view");
    const version = getVersion(db, id, integerParam(url.searchParams.get("v"), "v"));
    if (!version) throw notFound();
    return eventStream(db, cfg, { artifactId: id, viewer, level, v: version.n }, req.signal);
  };

  const exportRoute = async (req: Request, url: URL, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, "view");
    const format = url.searchParams.get("format");
    if (!FORMATS.includes(format as Format)) throw badRequest(`format must be one of ${FORMATS.join(", ")}`);
    const paper = url.searchParams.get("paper") ?? "letter";
    if (!PAPERS.includes(paper as Paper)) throw badRequest(`paper must be one of ${PAPERS.join(", ")}`);
    const current = getArtifact(db, id)!.currentVersion;
    const out = await exportArtifact(db, cfg, {
      id, version: integerParam(url.searchParams.get("v"), "v") ?? current, viewer,
      format: format as Format, paper: paper as Paper, signal: req.signal,
    });
    return new Response(out.file, {
      headers: {
        "Content-Type": out.contentType,
        "Content-Disposition": `attachment; filename="${out.filename}"`,
        "Cache-Control": "no-store",
      },
    });
  };

  // A raw file is untrusted content served from the app origin: it is only ever a download, never
  // something a browser renders or runs as the app.
  const file = (req: Request, url: URL, id: string, rawPath: string, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const version = getVersion(db, id, integerParam(url.searchParams.get("v"), "v"));
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      throw notFound();
    }
    if (!version || !Object.hasOwn(version.manifest, path)) throw notFound();
    const entry = version.manifest[path]!;
    if (!hasBlob(cfg.dataDir, entry.sha)) throw notFound();
    const res = serveBlob(req, blobPath(cfg.dataDir, entry.sha), entry.type);
    res.headers.set("Content-Disposition", "attachment");
    res.headers.set("X-Content-Type-Options", "nosniff");
    res.headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    res.headers.set("Cache-Control", "private, no-cache");
    return res;
  };

  // Folio's own picture of a version, so the URL (which names the version) never changes what it serves.
  const thumbnailRoute = (id: string, n: number, viewer: Viewer): Response => {
    requireLevel(db, viewer, id, "view");
    const thumb = thumbOf(db, id, n);
    if (thumb === null || !hasBlob(cfg.dataDir, thumb.sha)) throw notFound();
    return new Response(Bun.file(blobPath(cfg.dataDir, thumb.sha)), {
      headers: {
        "Content-Type": "image/webp",
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };

  const assetJson = (a: AssetRow) => ({
    id: a.id,
    url: assetUrl(cfg, a.id),
    posterUrl: a.posterSha === null ? null : assetUrl(cfg, a.id, "poster"),
    originalUrl: a.originalSha === null ? null : assetUrl(cfg, a.id, "original"),
    contentType: a.contentType, size: a.size, filename: a.filename, playable: a.playable,
    durationSec: a.durationSec, vcodec: a.vcodec, acodec: a.acodec, width: a.width, height: a.height,
    fps: a.fps, transcodeStatus: a.transcodeStatus, transcodeError: a.transcodeError,
  });

  const transcodeHooks = transcoder ? { onTranscodeNeeded: (assetId: string) => transcoder.enqueue(assetId) } : undefined;

  // What the viewer may do with the artifact's assets now (the current version's declaration, never one a
  // request names): the domain's scope, or the refusal. A viewer who cannot open it is told it is not there.
  const assetScopeOf = (id: string, viewer: Viewer): AssetScope => {
    requireLevel(db, viewer, id, "view");
    const scope = assetScopeFor(db, viewer, id);
    if (scope === null) {
      throw new HttpError(403, "not_writer", `assets need ${ACTION_LEVELS["assets.write"]} access, or interact where the page declares upload: "interact"`);
    }
    return scope;
  };

  // The body goes straight from the socket to disk; the domain counts bytes and cuts off at the limit.
  const uploadAssetRoute = async (req: Request, id: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    assetScopeOf(id, viewer);
    let filename: string;
    try {
      filename = decodeURIComponent(req.headers.get("x-filename") ?? "");
    } catch {
      throw badRequest("X-Filename must be percent-encoded UTF-8");
    }
    server?.timeout?.(req, 0);
    // The shell sends the name of a File the page made as it is; the CLI's names are held to the rule instead.
    const asset = await uploadAsset(db, cfg, id, uploaderOf(viewer), {
      stream: req.body ?? new Blob([]).stream(),
      contentType: req.headers.get("content-type") ?? "",
      filename: req.headers.get("x-filename-untrusted") === "1" ? filenameFromPage(filename) : filename,
    }, transcodeHooks);
    return json(assetJson(asset), 201);
  };

  // Creates a type: "video" artifact with a placeholder page and starts a resumable upload that
  // automatically publishes the Video Review player as v2 once the final chunk arrives.
  const createVideoArtifactRoute = async (req: Request, viewer: Viewer): Promise<Response> => {
    const usage = 'send {"filename": "...", "contentType": "video/...", "size": <bytes>, "title"?: "...", "description"?: "...", "collectionId"?: "..."}';
    const { title, description, filename, contentType, size, collectionId } = await readFields(
      req, ["title", "description", "filename", "contentType", "size", "collectionId"], usage,
    );
    if (
      typeof filename !== "string" || typeof contentType !== "string" || typeof size !== "number"
      || !optionalString(title) || !optionalString(description)
      || (collectionId !== undefined && collectionId !== null && typeof collectionId !== "string")
    ) {
      throw badRequest(usage);
    }
    const targetColId = typeof collectionId === "string" && collectionId.trim() !== "" ? collectionId : null;
    if (targetColId !== null) assertCanAddToCollection(db, viewer, targetColId);
    const cleanFilename = checkAssetFilename(filename);
    const cleanType = checkAssetContentType(contentType);
    if (!baseType(cleanType).startsWith("video/")) {
      throw new HttpError(400, "bad_content_type", `video review requires a video/* content type, got ${JSON.stringify(contentType)}`);
    }
    if (!Number.isInteger(size) || size <= 0) {
      throw badRequest("size must be a positive integer");
    }
    if (size > cfg.limits.videoBytes) {
      throw new HttpError(413, "asset_too_large", `a video asset is at most ${cfg.limits.videoBytes} bytes`);
    }
    if (cfg.limits.assetFiles < 1 || size > cfg.limits.assetBytes) {
      throw new HttpError(413, "quota_exceeded", `this artifact stores at most ${cfg.limits.assetFiles} assets and ${cfg.limits.assetBytes} bytes`);
    }
    const rawTitle = title && title.trim() !== "" ? title.trim() : cleanFilename.replace(/\.[^.]+$/, "") || cleanFilename;
    const derivedTitle = [...rawTitle].slice(0, 120).join("");
    const page = new TextEncoder().encode(renderVideoUploadingPage(derivedTitle, cleanFilename));
    const created = await createArtifact(db, cfg, {
      owner: actingUser(viewer),
      author: actor(viewer),
      type: "video",
      title: derivedTitle,
      description,
      collectionId: targetColId,
      page,
      files: [],
      label: "Uploading video",
    });
    let upload;
    try {
      upload = startUpload(db, cfg, created.id, uploaderOf(viewer), {
        filename: cleanFilename,
        contentType: cleanType,
        size,
        autoVideoPage: true,
      });
    } catch (err) {
      try {
        trashArtifact(db, created.id, { publicAppOrigin: cfg.publicAppOrigin, by: actor(viewer) });
      } catch {}
      throw err;
    }
    return json({ artifact: { id: created.id, version: created.version, url: artifactUrl(created.id) }, upload }, 201);
  };

  // Creates a built-in structured artifact (docs, slides, spreadsheet, dashboard) with its viewer + data file.
  const createTypedArtifactRoute = async (req: Request, viewer: Viewer): Promise<Response> => {
    const usage = `send {"type": "${TYPED_ARTIFACTS.join('" | "')}", "title": "...", "description"?: "...", "data"?: ..., "collectionId"?: "..."}`;
    const raw = await readJson(req, MAX_JSON_BYTES);
    const { type, title, description, data, collectionId } = fieldsOf(raw, ["type", "title", "description", "data", "collectionId"], usage);
    if (
      !isTypedArtifactKind(type) || typeof title !== "string" || title.trim() === "" || !optionalString(description)
      || (collectionId !== undefined && collectionId !== null && typeof collectionId !== "string")
    ) {
      throw badRequest(usage);
    }
    const targetColId = typeof collectionId === "string" && collectionId.trim() !== "" ? collectionId : null;
    if (targetColId !== null) assertCanAddToCollection(db, viewer, targetColId);
    const cleanTitle = [...title.trim()].slice(0, 120).join("");
    const built = buildTypedArtifact(type, cleanTitle, data);
    const created = await createArtifact(db, cfg, {
      owner: actingUser(viewer),
      author: actor(viewer),
      type: built.type,
      title: cleanTitle,
      description,
      collectionId: targetColId,
      page: built.page,
      files: built.files,
      capabilities: built.capabilities,
      label: `Created ${built.type}`,
    });
    thumbnails.wake();
    return json({ id: created.id, version: created.version, type: built.type, url: artifactUrl(created.id) }, 201);
  };

  const startUploadRoute = async (req: Request, id: string, viewer: Viewer): Promise<Response> => {
    assetScopeOf(id, viewer);
    const usage = 'send {"filename": "...", "contentType": "...", "size": <bytes>}';
    const { filename, contentType, size } = await readFields(req, ["filename", "contentType", "size"], usage);
    if (typeof filename !== "string" || typeof contentType !== "string" || typeof size !== "number") {
      throw badRequest(usage);
    }
    const session = startUpload(db, cfg, id, uploaderOf(viewer), { filename, contentType, size });
    return json({ upload: session }, 201);
  };

  const uploadStatusRoute = (req: Request, id: string, uploadId: string, viewer: Viewer): Response => {
    assetScopeOf(id, viewer);
    const session = getUpload(db, id, uploadId, uploaderOf(viewer));
    const headers = {
      "Upload-Offset": String(session.offset),
      "Upload-Length": String(session.size),
      "Cache-Control": "no-store",
    };
    if (req.method === "HEAD") return new Response(null, { status: 200, headers });
    return Response.json({ upload: session }, { status: 200, headers });
  };

  const putUploadChunkRoute = async (req: Request, url: URL, id: string, uploadId: string, viewer: Viewer, server?: AddressSource): Promise<Response> => {
    assetScopeOf(id, viewer);
    const offset = nonNegIntParam(url.searchParams.get("offset"), "offset");
    server?.timeout?.(req, 0);
    const result = await appendUploadChunk(db, cfg, id, uploadId, offset, req.body, {
      onlyBy: uploaderOf(viewer),
      hooks: transcodeHooks,
    });
    if (!result.done) {
      return Response.json({ done: false, upload: result.upload }, {
        status: 200,
        headers: {
          "Upload-Offset": String(result.upload.offset),
          "Upload-Length": String(result.upload.size),
          "Cache-Control": "no-store",
        },
      });
    }
    let version: number | undefined;
    if (result.autoVideoPage) {
      const artifact = getArtifact(db, id);
      if (artifact && artifact.deletedAt === null) {
        const page = new TextEncoder().encode(renderVideoReviewPage(cfg, artifact.title, result.asset));
        const published = await publishVersion(db, cfg, id, {
          author: actor(viewer),
          baseVersion: artifact.currentVersion,
          page,
          files: [],
          label: "Video ready",
        });
        version = published.version;
        thumbnails.wake();
      }
    }
    return json({
      done: true,
      asset: assetJson(result.asset),
      ...(version !== undefined ? { version } : {}),
    }, 201);
  };

  const deleteUploadRoute = (id: string, uploadId: string, viewer: Viewer): Response => {
    const scope = assetScopeOf(id, viewer);
    if (!cancelUpload(db, cfg, id, uploadId, onlyUploader(scope, viewer))) throw notFound();
    return json({ cancelled: true });
  };

  const listAssetsRoute = (id: string, viewer: Viewer): Response => {
    const scope = assetScopeOf(id, viewer);
    return json({ assets: listAssets(db, id, onlyUploader(scope, viewer)).map(assetJson) });
  };

  const deleteAssetRoute = (id: string, assetId: string, viewer: Viewer): Response => {
    const scope = assetScopeOf(id, viewer);
    if (!deleteAsset(db, id, assetId, onlyUploader(scope, viewer))) throw notFound();
    return json({ deleted: true });
  };

  // Whether a save of this name and size may be offered to the viewer: the shell asks before it shows
  // its dialog. The rules are the downloads domain's.
  const downloadCheck = async (req: Request, url: URL, id: string, viewer: Viewer): Promise<Response> => {
    requireLevel(db, viewer, id, "view");
    const version = getVersion(db, id, integerParam(url.searchParams.get("v"), "v"));
    if (!version) throw notFound();
    if (!serveList(db, viewer, id, version.n).includes("downloads")) throw badRequest("this version does not declare downloads", "not_granted");
    const body = await readJson(req);
    const { filename, size } = isObject(body) ? body : ({} as Record<string, unknown>);
    const checked = checkDownload(filename as string, size as number);
    if ("code" in checked) throw new HttpError(400, checked.code, checked.message);
    return json(checked);
  };

  const route = async (req: Request, server: AddressSource): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;
    checkSameSite(req, cfg);
    if (path === "/healthz") return byMethod(req, { GET: () => json({ ok: true }) });
    if (path.startsWith("/ui/")) {
      const name = path.slice("/ui/".length);
      return byMethod(req, {
        GET: async () => {
          const res = await ui.file(name);
          if (!res) throw notFound();
          return res;
        },
      });
    }
    // The pages are the same for every artifact id: the shell asks the API, so whether an id exists
    // is never told here.
    if (path === "/people") requireBuiltin();
    const page = path === "/" || /^\/c\/[^/]+$/.test(path) ? ui.gallery
      : /^\/a\/[^/]+$/.test(path) ? ui.viewer
      : path === "/account" ? ui.account
      : path === "/models" ? ui.models
      : path === "/people" ? ui.people
      : path === "/webhooks" ? ui.webhooks
      : null;
    if (page) {
      return byMethod(req, {
        GET: () => {
          if (resolveViewer(req.headers, cfg, db)) return page();
          if (!builtin) return ui.unauthorized();
          return new Response(null, {
            status: 303, headers: { Location: `/signin?next=${encodeURIComponent(path + url.search)}`, "Cache-Control": "no-store" },
          });
        },
      });
    }
    // The sign-in routes exist only in builtin mode; behind a gateway, it does the signing in.
    if (path === "/signin" || path === "/api/signin" || path === "/api/signout") {
      if (!builtin) throw notFound();
      if (path === "/signin") return byMethod(req, { GET: () => ui.signin(safeNext(url.searchParams.get("next"), cfg)) });
      return byMethod(req, path === "/api/signin" ? { POST: () => signin(req, server) } : { POST: () => signout(req) });
    }
    // The welcome routes exist only in builtin mode, and need no sign-in: the link is the credential.
    if (path === WELCOME_PATH || path === "/api/welcome" || path === "/api/welcome/check") {
      if (!builtin) throw notFound();
      if (path === WELCOME_PATH) return byMethod(req, { GET: () => ui.welcome() });
      return byMethod(req, path === "/api/welcome" ? { POST: () => welcome(req, server) } : { POST: () => welcomeCheck(req) });
    }
    if (!path.startsWith("/api/")) throw notFound();

    const viewer = resolveViewer(req.headers, cfg, db);
    if (!viewer) throw new HttpError(401, "unauthorized", "sign in, or send a valid Bearer token");
    // Only the gateway vouches for a name and an email, and the groups it put them in. In builtin mode
    // they come from the accounts, and these headers mean nothing.
    if (viewer.kind === "user" && !builtin) recordPerson(db, viewer.name, req.headers.get("remote-name"), req.headers.get("remote-email"), viewer.groups);

    if (path === "/api/account" || path.startsWith("/api/account/")) return account(req, server, path.slice("/api/account".length), viewer);
    if (path === "/api/people" || path.startsWith("/api/people/")) return people(req, path.slice("/api/people".length), viewer);
    if (path === "/api/updates" || path.startsWith("/api/updates/")) return updates(req, server, path.slice("/api/updates".length), viewer);
    if (path === "/api/models" || path.startsWith("/api/models/")) return models(req, path.slice("/api/models".length), viewer);
    if (path === "/api/webhooks" || path.startsWith("/api/webhooks/")) return webhooks(req, url, path.slice("/api/webhooks".length), viewer);
    if (path === "/api/collections" || path.startsWith("/api/collections/")) return collectionsRoute(req, url, path.slice("/api/collections".length), viewer);
    if (path === "/api/comments/waiting") return byMethod(req, { GET: () => waiting(viewer) });
    if (path === "/api/artifacts") {
      return byMethod(req, { GET: () => list(url, viewer), POST: () => create(req, viewer) });
    }
    if (path === "/api/default-scope") return byMethod(req, { GET: () => json({ scope: defaultScope(db, viewer) }) });
    if (path === "/api/artifacts/import") return byMethod(req, { POST: () => importZip(req, viewer) });
    if (path === "/api/artifacts/video") return byMethod(req, { POST: () => createVideoArtifactRoute(req, viewer) });
    if (path === "/api/artifacts/typed") return byMethod(req, { POST: () => createTypedArtifactRoute(req, viewer) });
    const m = /^\/api\/artifacts\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (!m) throw notFound();
    const id = m[1]!;
    const rest = m[2];
    if (rest === undefined) {
      return byMethod(req, {
        GET: () => show(url, id, viewer),
        DELETE: () => {
          requireLevel(db, viewer, id, "owner");
          trashArtifact(db, id, { publicAppOrigin: cfg.publicAppOrigin, by: actor(viewer) });
          return json({ trashed: true });
        },
      });
    }
    if (rest === "comments" || rest.startsWith("comments/")) return comments(req, url, id, rest.slice("comments".length), viewer);
    if (rest.startsWith("files/")) {
      const filePath = rest.slice("files/".length);
      return byMethod(req, { GET: () => file(req, url, id, filePath, viewer) });
    }
    const thumbVersion = /^thumbnail\/([1-9]\d{0,8})$/.exec(rest)?.[1];
    if (thumbVersion !== undefined) {
      return byMethod(req, { GET: () => thumbnailRoute(id, Number(thumbVersion), viewer) });
    }
    const assetId = /^assets\/([0-9a-f]{32})$/.exec(rest)?.[1];
    if (assetId !== undefined) {
      return byMethod(req, {
        DELETE: () => deleteAssetRoute(id, assetId, viewer),
      });
    }
    const uploadId = /^uploads\/([0-9a-f]{32})$/.exec(rest)?.[1];
    if (uploadId !== undefined) {
      return byMethod(req, {
        HEAD: () => uploadStatusRoute(req, id, uploadId, viewer),
        GET: () => uploadStatusRoute(req, id, uploadId, viewer),
        PUT: () => putUploadChunkRoute(req, url, id, uploadId, viewer, server),
        DELETE: () => deleteUploadRoute(id, uploadId, viewer),
      });
    }
    const permCap = /^permissions\/([a-z0-9_-]{1,32})$/.exec(rest)?.[1];
    if (permCap !== undefined) {
      return byMethod(req, { PUT: () => setPermissionRoute(req, id, permCap, viewer) });
    }
    switch (rest) {
      case "versions":
        return byMethod(req, { POST: () => publish(req, id, viewer) });
      case "restore":
        return byMethod(req, { POST: () => restore(id, viewer) });
      case "grants":
        return byMethod(req, { PUT: () => putGrants(req, id, viewer) });
      case "collection":
        return byMethod(req, { PUT: () => putArtifactCollection(req, id, viewer) });
      case "permissions":
        return byMethod(req, { GET: () => listPermissionsRoute(url, id, viewer) });
      case "sample":
        return byMethod(req, { POST: () => sampleRoute(req, url, id, viewer, server) });
      case "tts":
        return byMethod(req, { POST: () => ttsRoute(req, url, id, viewer, server) });
      case "dictation":
        return byMethod(req, { POST: () => dictationRoute(req, url, id, viewer, server) });
      case "pin":
        return byMethod(req, {
          POST: () => {
            requireLevel(db, viewer, id, "view");
            pin(db, actingUser(viewer), id);
            return json({ pinned: true });
          },
          DELETE: () => {
            requireLevel(db, viewer, id, "view");
            unpin(db, actingUser(viewer), id);
            return json({ pinned: false });
          },
        });
      case "assets":
        return byMethod(req, {
          GET: () => listAssetsRoute(id, viewer),
          POST: () => uploadAssetRoute(req, id, viewer, server),
        });
      case "uploads":
        return byMethod(req, {
          POST: () => startUploadRoute(req, id, viewer),
        });
      case "downloads/check":
        return byMethod(req, { POST: () => downloadCheck(req, url, id, viewer) });
      case "export":
        return byMethod(req, { GET: () => exportRoute(req, url, id, viewer) });
      case "runtime":
        return byMethod(req, { GET: () => runtimeInit(url, id, viewer), POST: () => runtimeCall(req, id, viewer, server) });
      case "view-token":
        return byMethod(req, { POST: () => viewToken(url, id, viewer) });
      case "events":
        return byMethod(req, { GET: () => events(req, url, id, viewer) });
      case "room":
        return byMethod(req, { GET: () => roomRoute(req, url, id, viewer, server) });
      default:
        throw notFound();
    }
  };

  return async (req, server) => {
    try {
      return await route(req, server);
    } catch (err) {
      return toResponse(err);
    }
  };
}
