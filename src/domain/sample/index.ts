// Domain: the `sample` page capability (`window.claude.use("sample")`).
// Validates page requests, enforces viewer consent and current-version declaration, caps concurrent
// calls per person, routes tiers to the viewer's configured model roles (ask.ts), and aborts
// upstream calls immediately on client disconnect, access revocation, capability removal, or
// consent revocation.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { levelFor } from "../access";
import { getVersion } from "../artifacts";
import { declares } from "../capabilities";
import { onChange, onPersonChange } from "../changes";
import { ClientGoneError } from "../clientgone";
import { withCurrentGroups, type Viewer } from "../identity";
import { ask, type AskImage, type AskMessage, type Finish } from "../models/ask";
import { ModelError } from "../models/errors";
import { TIER_ROLES, type RoleName } from "../models/roles";
import { getConsent } from "../permissions";
import { isObject } from "../values";

export type SampleErrorCode =
  | "invalid_argument"
  | "not_granted"
  | "consent_required"
  | "unavailable"
  | "timeout"
  | "rate_limited"
  | "upstream_error"
  | "revoked"
  | "aborted";

const ERROR_STATUS: Record<SampleErrorCode, number> = {
  invalid_argument: 400,
  unavailable: 400,
  aborted: 400,
  not_granted: 403,
  consent_required: 403,
  revoked: 404,
  rate_limited: 429,
  upstream_error: 502,
  timeout: 504,
};

export class SampleError extends Error {
  readonly status: number;
  constructor(readonly code: SampleErrorCode, message: string) {
    super(message);
    this.name = "SampleError";
    this.status = ERROR_STATUS[code];
  }
}

export type SampleTier = "default" | "quick" | "complex";

export type ParsedSampleRequest = {
  messages: AskMessage[];
  slot: RoleName;
  maxTokens?: number;
  temperature?: number;
  stream: boolean;
};

export type SampleResult = {
  text: string;
  finishReason: Finish;
  model: string;
};

// Mutable limits so tests can exercise bounds cheaply.
export const SAMPLE_LIMITS = {
  maxConcurrentPerPerson: 3,
  maxMessages: 64,
  maxTotalChars: 200_000,
  maxImages: 4,
  maxImageBytes: 5 * 1024 * 1024,
  maxOutputTokens: 16_384,
  maxReplyChars: 256 * 1024,
};

const ALLOWED_KEYS = new Set(["prompt", "messages", "system", "modelTier", "maxTokens", "temperature", "stream"]);
const MESSAGE_KEYS = new Set(["role", "content", "images"]);
const IMAGE_KEYS = new Set(["mediaType", "base64"]);
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function invalid(message: string): never {
  throw new SampleError("invalid_argument", message);
}

function decodedBase64Bytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

export function parseSampleRequest(raw: unknown): ParsedSampleRequest {
  if (!isObject(raw)) invalid("sample request must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) invalid(`unknown sample field ${JSON.stringify(key)}`);
  }

  const hasPrompt = raw.prompt !== undefined;
  const hasMessages = raw.messages !== undefined;
  if (hasPrompt === hasMessages) invalid("provide either prompt or messages, not both");

  let totalChars = 0;
  let totalImages = 0;
  const out: AskMessage[] = [];

  if (raw.system !== undefined) {
    if (typeof raw.system !== "string") invalid("system must be a string");
    totalChars += raw.system.length;
    if (totalChars > SAMPLE_LIMITS.maxTotalChars) {
      invalid(`total prompt text exceeds ${SAMPLE_LIMITS.maxTotalChars} characters`);
    }
    if (raw.system.length > 0) out.push({ role: "system", text: raw.system });
  }

  if (hasPrompt) {
    if (typeof raw.prompt !== "string" || raw.prompt.trim() === "") invalid("prompt must be a non-empty string");
    totalChars += raw.prompt.length;
    if (totalChars > SAMPLE_LIMITS.maxTotalChars) {
      invalid(`total prompt text exceeds ${SAMPLE_LIMITS.maxTotalChars} characters`);
    }
    out.push({ role: "user", text: raw.prompt });
  } else {
    if (!Array.isArray(raw.messages) || raw.messages.length === 0) invalid("messages must be a non-empty array");
    if (raw.messages.length > SAMPLE_LIMITS.maxMessages) {
      invalid(`messages may contain at most ${SAMPLE_LIMITS.maxMessages} entries`);
    }
    for (let i = 0; i < raw.messages.length; i++) {
      const entry = raw.messages[i];
      if (!isObject(entry)) invalid(`messages[${i}] must be an object`);
      for (const k of Object.keys(entry)) {
        if (!MESSAGE_KEYS.has(k)) invalid(`messages[${i}] has unknown field ${JSON.stringify(k)}`);
      }
      if (entry.role !== "user" && entry.role !== "assistant") {
        invalid(`messages[${i}].role must be "user" or "assistant"`);
      }
      if (typeof entry.content !== "string") invalid(`messages[${i}].content must be a string`);
      totalChars += entry.content.length;
      if (totalChars > SAMPLE_LIMITS.maxTotalChars) {
        invalid(`total prompt text exceeds ${SAMPLE_LIMITS.maxTotalChars} characters`);
      }
      let images: AskImage[] | undefined;
      if (entry.images !== undefined) {
        if (entry.role !== "user") invalid(`messages[${i}].images is only allowed on user messages`);
        if (!Array.isArray(entry.images)) invalid(`messages[${i}].images must be an array`);
        images = [];
        for (let j = 0; j < entry.images.length; j++) {
          totalImages++;
          if (totalImages > SAMPLE_LIMITS.maxImages) {
            invalid(`at most ${SAMPLE_LIMITS.maxImages} images may be sent in one sample request`);
          }
          const img = entry.images[j];
          if (!isObject(img)) invalid(`messages[${i}].images[${j}] must be an object`);
          for (const k of Object.keys(img)) {
            if (!IMAGE_KEYS.has(k)) invalid(`messages[${i}].images[${j}] has unknown field ${JSON.stringify(k)}`);
          }
          if (typeof img.mediaType !== "string" || !ALLOWED_IMAGE_TYPES.has(img.mediaType)) {
            invalid(`messages[${i}].images[${j}].mediaType must be one of ${[...ALLOWED_IMAGE_TYPES].join(", ")}`);
          }
          if (typeof img.base64 !== "string" || img.base64.length === 0 || img.base64.length % 4 !== 0 || !BASE64_RE.test(img.base64)) {
            invalid(`messages[${i}].images[${j}].base64 must be valid base64`);
          }
          if (decodedBase64Bytes(img.base64) > SAMPLE_LIMITS.maxImageBytes) {
            invalid(`messages[${i}].images[${j}] exceeds ${SAMPLE_LIMITS.maxImageBytes / (1024 * 1024)} MiB`);
          }
          images.push({ mediaType: img.mediaType, base64: img.base64 });
        }
      }
      if (entry.content.length === 0 && (images === undefined || images.length === 0)) {
        invalid(`messages[${i}] must have content or images`);
      }
      out.push(images && images.length > 0 ? { role: entry.role, text: entry.content, images } : { role: entry.role, text: entry.content });
    }
  }

  let slot: RoleName;
  if (raw.modelTier === undefined) {
    slot = totalImages > 0 ? "vision" : "default";
  } else if (raw.modelTier === "default" || raw.modelTier === "quick" || raw.modelTier === "complex") {
    slot = TIER_ROLES[raw.modelTier];
  } else {
    invalid('modelTier must be "default", "quick", or "complex"');
  }

  let maxTokens: number | undefined;
  if (raw.maxTokens !== undefined) {
    if (typeof raw.maxTokens !== "number" || !Number.isInteger(raw.maxTokens) || raw.maxTokens < 1 || raw.maxTokens > SAMPLE_LIMITS.maxOutputTokens) {
      invalid(`maxTokens must be an integer between 1 and ${SAMPLE_LIMITS.maxOutputTokens}`);
    }
    maxTokens = raw.maxTokens;
  }

  let temperature: number | undefined;
  if (raw.temperature !== undefined) {
    if (typeof raw.temperature !== "number" || !Number.isFinite(raw.temperature) || raw.temperature < 0 || raw.temperature > 2) {
      invalid("temperature must be a number between 0 and 2");
    }
    temperature = raw.temperature;
  }

  let stream = false;
  if (raw.stream !== undefined) {
    if (typeof raw.stream !== "boolean") invalid("stream must be a boolean");
    stream = raw.stream;
  }

  return { messages: out, slot, maxTokens, temperature, stream };
}

const inFlightByPerson = new Map<string, number>();

export function activeSampleCount(person: string): number {
  return inFlightByPerson.get(person) ?? 0;
}

class ReplyTooLong extends Error {}

function mapModelError(err: ModelError): SampleError {
  switch (err.code) {
    case "no_model":
      return new SampleError("unavailable", "no model is configured for this role; configure one in Models");
    case "provider_timeout":
      return new SampleError("timeout", err.message);
    case "bad_request":
      return new SampleError("invalid_argument", err.message);
    case "provider_error":
    case "key_unreadable":
    case "forbidden":
    case "not_found":
    default:
      return new SampleError("upstream_error", err.message);
  }
}

export type PreparedSample = {
  stream: boolean;
  run(opts?: { onDelta?: (whole: string, delta: string) => void; signal?: AbortSignal; fetchImpl?: typeof fetch }): Promise<SampleResult>;
  release(): void;
};

// Validates access, declaration, consent, request shape, and concurrency synchronously before any
// response headers (such as an SSE stream) are sent. Caller MUST call run() or release().
export function prepareSample(
  db: Database,
  cfg: Pick<Config, "modelSecret" | "auth">,
  viewer: Viewer,
  artifactId: string,
  version: number,
  rawRequest: unknown,
): PreparedSample {
  if (viewer.kind !== "user") {
    throw new SampleError("not_granted", "sample is only available to signed-in viewers");
  }
  const currentViewer = () => withCurrentGroups(viewer, cfg, db);
  if (levelFor(db, currentViewer(), artifactId) === null) {
    throw new SampleError("revoked", "this view's access was withdrawn");
  }
  const viewedCaps = getVersion(db, artifactId, version)?.capabilities ?? null;
  const currentCaps = getVersion(db, artifactId)?.capabilities ?? null;
  if (!declares(viewedCaps, "sample") || !declares(currentCaps, "sample")) {
    throw new SampleError("unavailable", "this page does not declare sample");
  }
  const consent = getConsent(db, viewer.name, artifactId, "sample");
  if (consent === "denied") {
    throw new SampleError("not_granted", "model access was denied for this page");
  }
  // Validate the request before prompting for consent so malformed calls fail invalid_argument
  // immediately rather than opening a consent dialog first.
  const parsed = parseSampleRequest(rawRequest);
  if (consent === "prompt") {
    throw new SampleError("consent_required", "viewer consent is required before this page can call a model");
  }

  const currentInFlight = inFlightByPerson.get(viewer.name) ?? 0;
  if (currentInFlight >= SAMPLE_LIMITS.maxConcurrentPerPerson) {
    throw new SampleError(
      "rate_limited",
      `at most ${SAMPLE_LIMITS.maxConcurrentPerPerson} concurrent model requests per viewer`,
    );
  }
  inFlightByPerson.set(viewer.name, currentInFlight + 1);
  let released = false;
  let started = false;
  const release = () => {
    if (released) return;
    released = true;
    const left = (inFlightByPerson.get(viewer.name) ?? 1) - 1;
    if (left <= 0) inFlightByPerson.delete(viewer.name);
    else inFlightByPerson.set(viewer.name, left);
  };

  return {
    stream: parsed.stream,
    release,
    async run(opts = {}) {
      if (started || released) {
        throw new Error("PreparedSample.run() may only be called once before release()");
      }
      started = true;
      const liveAbort = new AbortController();
      let abortReason = null as { code: SampleErrorCode; message: string } | null;
      const cancel = (code: SampleErrorCode, message: string) => {
        if (abortReason === null) abortReason = { code, message };
        liveAbort.abort();
      };

      const unsubArtifact = onChange((changedId, e) => {
        if (changedId !== artifactId) return;
        if (e.type === "access" && levelFor(db, currentViewer(), artifactId) === null) {
          cancel("revoked", "this view's access was withdrawn");
        } else if (e.type === "version" && !declares(getVersion(db, artifactId)?.capabilities ?? null, "sample")) {
          cancel("unavailable", "the current version of this page no longer declares sample");
        } else if (e.type === "consent" && e.viewer === viewer.name && e.capability === "sample" && e.state !== "granted") {
          cancel("not_granted", "model access was revoked for this page");
        }
      });

      const unsubPerson = onPersonChange((e) => {
        if (e.type === "disabled" && e.name === viewer.name) {
          cancel("revoked", "this account was disabled");
        } else if (e.type === "session-ended" && viewer.session !== undefined && e.session === viewer.session) {
          cancel("revoked", "this sign-in session ended");
        } else if (e.type === "groups-changed" && e.name === viewer.name && levelFor(db, currentViewer(), artifactId) === null) {
          cancel("revoked", "this view's access was withdrawn");
        }
      });

      const signal = opts.signal ? AbortSignal.any([opts.signal, liveAbort.signal]) : liveAbort.signal;

      try {
        const answer = await ask(
          db,
          cfg,
          viewer.name,
          {
            slot: parsed.slot,
            messages: parsed.messages,
            maxTokens: parsed.maxTokens,
            temperature: parsed.temperature,
            ...(opts.onDelta
              ? {
                  onText: (whole, delta) => {
                    if (whole.length > SAMPLE_LIMITS.maxReplyChars) throw new ReplyTooLong();
                    opts.onDelta!(whole, delta);
                  },
                }
              : {}),
            signal,
          },
          opts.fetchImpl,
        );
        if (answer.text.length > SAMPLE_LIMITS.maxReplyChars) {
          throw new ReplyTooLong();
        }
        return { text: answer.text, finishReason: answer.finish, model: answer.model };
      } catch (err) {
        if (err instanceof ReplyTooLong) {
          throw new SampleError("upstream_error", `model reply exceeded ${SAMPLE_LIMITS.maxReplyChars} characters`);
        }
        if (abortReason !== null) {
          throw new SampleError(abortReason.code, abortReason.message);
        }
        if (err instanceof ClientGoneError || opts.signal?.aborted) {
          throw new SampleError("aborted", "the request was cancelled");
        }
        if (err instanceof ModelError) {
          throw mapModelError(err);
        }
        throw err;
      } finally {
        unsubArtifact();
        unsubPerson();
        release();
      }
    },
  };
}

export function runSample(
  db: Database,
  cfg: Pick<Config, "modelSecret" | "auth">,
  viewer: Viewer,
  artifactId: string,
  version: number,
  rawRequest: unknown,
  opts: { onDelta?: (whole: string, delta: string) => void; signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<SampleResult> {
  return prepareSample(db, cfg, viewer, artifactId, version, rawRequest).run(opts);
}
