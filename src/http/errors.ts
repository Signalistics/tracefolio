// HTTP: the one error shape, {"error": {"code", "message", ...extra}}, for every Folio response that
// fails, and the one place a thrown error becomes a response (mapped by class, never by message).
import { BadCursorError, BadPathError, ConflictError, ContentError, LimitError, NotFoundError, NotUtf8Error } from "../domain/artifacts";
import { CallError } from "../bridge/errors";
import { GrantError } from "../domain/access";
import { AccountError, type AccountErrorCode } from "../domain/accounts";
import { AssetError } from "../domain/assets";
import { CapabilityError } from "../domain/capabilities";
import { CdnError } from "../domain/cdn";
import { ClientGoneError } from "../domain/clientgone";
import { CollectionError, type CollectionErrorCode } from "../domain/collections";
import { CommentError, type CommentErrorCode } from "../domain/comments/errors";
import { DictationError } from "../domain/dictation";
import { ModelError, type ModelErrorCode } from "../domain/models/errors";
import { ConsentError } from "../domain/permissions";
import { SampleError } from "../domain/sample";
import { TagError } from "../domain/tags";
import { TtsError } from "../domain/tts";
import { DuplicateTokenError, InvalidNameError } from "../domain/tokens";
import { TypedError } from "../domain/types/schemas";
import { UpdateError } from "../domain/updates";
import { UploadError, type UploadErrorCode } from "../domain/uploads";
import { WebhookError, type WebhookErrorCode } from "../domain/webhooks/errors";
import { BadBundleError } from "../export/bundle";
import { UnsupportedFormatError } from "../export/office";
import { ExportBusyError } from "../export/queue";
import { NoBrowserError, RenderFailedError } from "../export/render";

export function errorResponse(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Response {
  return new Response(JSON.stringify({ error: { code, message, ...extra } }), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

// A refusal the router decides itself (no viewer, wrong level, bad request).
export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly headers: Record<string, string> = {}) {
    super(message);
    this.name = "HttpError";
  }
}

// One body for "no such artifact", "trashed" and "you may not know it exists", so the three look alike.
export const NOT_FOUND_MESSAGE = "not found";

const BUSY_RETRY_SEC = "30";

// The status of each account refusal that is not a plain 400: a missing account, an agent where a
// person is needed, the ones that clash with what is there (the name in use, its data, the last
// admin), and a throttled password check.
const ACCOUNT_STATUS: Partial<Record<AccountErrorCode, number>> = {
  not_found: 404, needs_person: 403, taken: 409, owns_data: 409, last_admin: 409, throttled: 429,
};

const MODEL_STATUS: Record<ModelErrorCode, number> = {
  bad_request: 400, not_found: 404, forbidden: 403, key_unreadable: 409, no_model: 409, provider_error: 502, provider_timeout: 504,
};

// A missing thread and an artifact the viewer may not comment on both answer with the body of "no
// such artifact" (NOT_FOUND_MESSAGE), so neither says what exists.
const COMMENT_STATUS: Record<CommentErrorCode, number> = {
  not_found: 404, forbidden: 403, needs_person: 403, invalid: 400, limit: 409, busy: 409, conflict: 409,
};

const COLLECTION_STATUS: Record<CollectionErrorCode, number> = {
  bad_request: 400, not_found: 404, forbidden: 403,
};

const WEBHOOK_STATUS: Record<WebhookErrorCode, number> = {
  bad_request: 400, not_found: 404, conflict: 409, limit: 409, secret_unreadable: 409,
};

const UPLOAD_STATUS: Record<UploadErrorCode, number> = {
  not_found: 404, bad_request: 400, bad_content_type: 400, asset_too_large: 413,
  quota_exceeded: 413, not_uploader: 403, offset_mismatch: 409, busy: 409, chunk_too_large: 413,
};

export function toResponse(e: unknown): Response {
  if (e instanceof HttpError) return errorResponse(e.status, e.code, e.message, e.headers);
  if (e instanceof CallError) return errorResponse(400, e.code, e.message, {}, e.extra); // the page reads the code, not the status
  if (e instanceof ConflictError) {
    return errorResponse(409, e.code, e.message, {}, {
      live: e.live, manifest: e.manifest, ...(e.paths ? { paths: e.paths } : {}), ...(e.changed ? { changed: e.changed } : {}),
    });
  }
  if (e instanceof LimitError) return errorResponse(400, e.code, e.message, {}, { max: e.max });
  if (e instanceof AccountError) return errorResponse(ACCOUNT_STATUS[e.code] ?? 400, e.code, e.message);
  if (e instanceof ModelError) return errorResponse(MODEL_STATUS[e.code], e.code, e.message);
  if (e instanceof ConsentError) return errorResponse(e.code === "not_found" ? 404 : 400, e.code, e.message);
  if (e instanceof SampleError) return errorResponse(e.status, e.code, e.message);
  if (e instanceof TtsError) return errorResponse(e.status, e.code, e.message);
  if (e instanceof DictationError) return errorResponse(e.status, e.code, e.message);
  if (e instanceof CommentError) return errorResponse(COMMENT_STATUS[e.code], e.code, e.code === "not_found" ? NOT_FOUND_MESSAGE : e.message);
  if (e instanceof CollectionError) return errorResponse(COLLECTION_STATUS[e.code], e.code, e.code === "not_found" ? NOT_FOUND_MESSAGE : e.message);
  if (e instanceof WebhookError) return errorResponse(WEBHOOK_STATUS[e.code], e.code, e.message);
  if (e instanceof DuplicateTokenError) return errorResponse(409, e.code, e.message);
  if (e instanceof UploadError) return errorResponse(UPLOAD_STATUS[e.code], e.code, e.message, {}, e.extra);
  if (e instanceof UpdateError) return errorResponse(e.code === "update_running" ? 409 : 400, e.code, e.message);
  if (e instanceof InvalidNameError) return errorResponse(400, e.code, e.message);
  if (e instanceof RenderFailedError) return errorResponse(502, e.code, e.message);
  if (e instanceof NoBrowserError) return errorResponse(503, e.code, e.message);
  if (e instanceof ExportBusyError) return errorResponse(503, e.code, e.message, { "Retry-After": BUSY_RETRY_SEC });
  if (e instanceof ClientGoneError) return errorResponse(499, e.code, e.message); // nobody is there to read it
  if (e instanceof CdnError) return errorResponse(400, e.code, e.message, {}, { url: e.url });
  if (e instanceof AssetError) return errorResponse(e.code === "not_uploader" ? 403 : 400, e.code, e.message);
  if (e instanceof NotFoundError) return errorResponse(404, e.code, NOT_FOUND_MESSAGE);
  if (e instanceof BadPathError || e instanceof ContentError || e instanceof NotUtf8Error || e instanceof BadCursorError || e instanceof GrantError || e instanceof CapabilityError || e instanceof BadBundleError || e instanceof TypedError || e instanceof TagError || e instanceof UnsupportedFormatError) {
    return errorResponse(400, e.code, e.message);
  }
  console.error("internal error:", e);
  return errorResponse(500, "internal", "internal error");
}
