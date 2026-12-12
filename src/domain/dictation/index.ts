// Domain: speech-to-text (`dictation`) configuration and transcription (`window.claude.use("dictation")`).
// Reuses `model_providers` for endpoint URL, sealed API key, and local-vs-remote classification,
// storing per-person and admin-default dictation selection + optional default language in
// `dictation_settings` (never falling back to chat LLM roles or Anthropic providers). Enforces
// per-(viewer, artifact) consent, concurrency limits, upload & response byte caps, key/URL redaction,
// and live revocation via `withCurrentGroups`.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { levelFor } from "../access";
import { getVersion } from "../artifacts";
import { declares } from "../capabilities";
import { onChange, onPersonChange } from "../changes";
import { ClientGoneError } from "../clientgone";
import { withCurrentGroups, type Viewer } from "../identity";
import { redactExcerpt } from "../models/ask";
import { bearer } from "../models/clients/openai-chat";
import { bodyExcerpt } from "../models/clients/wire";
import { ModelError } from "../models/errors";
import { checkedModelId, providerKey, providersFor, usableProvider, type Provider } from "../models/providers";
import { checkedPerson, defaultProviders } from "../models/roles";
import { getConsent } from "../permissions";
import { isObject } from "../values";

const ADMIN = "";
// ISO-639-1 / BCP-47 language tag (e.g. "en", "en-US", "zh-Hans", "pt-BR").
const LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

const AUDIO_EXTENSIONS: Record<string, string> = {
  "audio/webm": "webm",
  "video/webm": "webm", // some browsers label audio-only MediaRecorder WebM blobs as video/webm
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "mp4",
  "video/mp4": "mp4", // Safari/WebKit may label audio-only MediaRecorder MP4 blobs as video/mp4
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

export type DictationErrorCode =
  | "invalid_argument"
  | "not_granted"
  | "consent_required"
  | "unavailable"
  | "timeout"
  | "rate_limited"
  | "upstream_error"
  | "revoked"
  | "aborted";

const ERROR_STATUS: Record<DictationErrorCode, number> = {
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

export class DictationError extends Error {
  readonly status: number;
  constructor(readonly code: DictationErrorCode, message: string) {
    super(message);
    this.name = "DictationError";
    this.status = ERROR_STATUS[code];
  }
}

export const DICTATION_LIMITS = {
  maxConcurrentPerPerson: 2,
  maxAudioBytes: 25 * 1024 * 1024,
  multipartOverheadBytes: 64 * 1024,
  maxPromptChars: 1_000,
  maxResponseBytes: 2 * 1024 * 1024,
  timeoutMs: 90_000,
  testTimeoutMs: 20_000,
};

export type DictationChoice = {
  providerId: string;
  model: string;
  language: string;
};

export type DictationChoiceInput = {
  providerId: string;
  model: string;
  language?: string;
};

export type ResolvedDictation = {
  choice: DictationChoice;
  provider: Provider;
  from: "you" | "admin";
};

export type DictationTargetDetail = {
  provider: string | null;
  model: string | null;
  remote: boolean | null;
  configured: boolean;
};

type StoredRow = { provider_id: string; model: string; language: string };

function invalid(message: string): never {
  throw new DictationError("invalid_argument", message);
}

export function normalizeLanguage(raw: unknown, throwModelError = false): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    const msg = "language must be a string (for example \"en\" or \"es\")";
    if (throwModelError) throw new ModelError("bad_request", msg);
    invalid(msg);
  }
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (trimmed.length > 32 || !LANGUAGE_RE.test(trimmed)) {
    const msg = "language must be a valid language tag such as \"en\", \"es\", or \"en-US\"";
    if (throwModelError) throw new ModelError("bad_request", msg);
    invalid(msg);
  }
  return trimmed;
}

function readRow(db: Database, owner: string): DictationChoice | null {
  const row = db
    .query("SELECT provider_id, model, language FROM dictation_settings WHERE owner = ?")
    .get(owner) as StoredRow | null;
  if (row === null) return null;
  return { providerId: row.provider_id, model: row.model, language: row.language };
}

const isTranscriptionProvider = (p: Provider): boolean => p.api !== "anthropic";

function assertTranscriptionProvider(provider: Provider): void {
  if (!isTranscriptionProvider(provider)) {
    throw new ModelError("bad_request", "Anthropic providers do not offer an OpenAI-compatible /audio/transcriptions endpoint");
  }
}

function checkedDictationInput(input: DictationChoiceInput): DictationChoice {
  if (!isObject(input) || typeof input.providerId !== "string" || input.providerId === "") {
    throw new ModelError("bad_request", "a dictation setting needs a provider");
  }
  const model = checkedModelId(input.model);
  const language = normalizeLanguage(input.language, true);
  return { providerId: input.providerId, model, language };
}

function writeRow(db: Database, owner: string, choice: DictationChoice | null): void {
  if (choice === null) {
    db.query("DELETE FROM dictation_settings WHERE owner = ?").run(owner);
    return;
  }
  db.query(
    `INSERT INTO dictation_settings (owner, provider_id, model, language) VALUES (?, ?, ?, ?)
     ON CONFLICT (owner) DO UPDATE SET provider_id = excluded.provider_id, model = excluded.model, language = excluded.language`,
  ).run(owner, choice.providerId, choice.model, choice.language);
}

export function setDictationChoice(db: Database, person: string, input: DictationChoiceInput | null): void {
  checkedPerson(person);
  if (input === null) {
    writeRow(db, person, null);
    return;
  }
  const checked = checkedDictationInput(input);
  const provider = usableProvider(db, person, checked.providerId);
  assertTranscriptionProvider(provider);
  writeRow(db, person, checked);
}

export function setDefaultDictationChoice(db: Database, input: DictationChoiceInput | null): void {
  if (input === null) {
    writeRow(db, ADMIN, null);
    return;
  }
  const checked = checkedDictationInput(input);
  const provider = defaultProviders(db).find((p) => p.id === checked.providerId);
  if (provider === undefined) {
    throw new ModelError("forbidden", "an admin default must use an instance provider");
  }
  assertTranscriptionProvider(provider);
  writeRow(db, ADMIN, checked);
}

// Resolves a person's active dictation setting: personal choice -> admin default -> null.
// Re-verifies usability and OpenAI-compatible API style on read and never falls back to chat roles.
export function resolveDictationOrNull(db: Database, person: string): ResolvedDictation | null {
  checkedPerson(person);
  const own = readRow(db, person);
  if (own !== null) {
    const provider = providersFor(db, person).find((p) => p.id === own.providerId && isTranscriptionProvider(p));
    if (provider !== undefined) return { choice: own, provider, from: "you" };
  }
  const fallback = readRow(db, ADMIN);
  if (fallback !== null) {
    const provider = defaultProviders(db).find((p) => p.id === fallback.providerId && isTranscriptionProvider(p));
    if (provider !== undefined) return { choice: fallback, provider, from: "admin" };
  }
  return null;
}

export function resolveDictation(db: Database, person: string): ResolvedDictation {
  const found = resolveDictationOrNull(db, person);
  if (found === null) {
    throw new DictationError("unavailable", "no transcription model is configured; configure one in Settings → Models");
  }
  return found;
}

export function dictationTargetInfo(db: Database, person: string): DictationTargetDetail {
  const found = resolveDictationOrNull(db, person);
  if (found === null) {
    return { provider: null, model: null, remote: null, configured: false };
  }
  return {
    provider: found.provider.name,
    model: found.choice.model,
    remote: found.provider.remote,
    configured: true,
  };
}

export function dictationSettingsView(db: Database, person: string, admin: boolean) {
  const sttOwn = providersFor(db, person).filter(isTranscriptionProvider);
  const sttInst = defaultProviders(db).filter(isTranscriptionProvider);
  const ownRow = readRow(db, person);
  const own = ownRow !== null && sttOwn.some((p) => p.id === ownRow.providerId) ? ownRow : null;
  const resolved = resolveDictationOrNull(db, person);
  const defRow = admin ? readRow(db, ADMIN) : null;
  const defProvider = defRow === null ? undefined : sttInst.find((p) => p.id === defRow.providerId);
  const brief = (p: Provider) => ({ id: p.id, name: p.name, remote: p.remote });
  const pickable = (p: Provider) => ({ id: p.id, name: p.name, remote: p.remote, pickable: p.pickable });
  return {
    providers: sttOwn.map(pickable),
    own,
    resolved: resolved === null ? null : { choice: resolved.choice, from: resolved.from, provider: brief(resolved.provider) },
    ...(admin
      ? {
          defaultProviders: sttInst.map(pickable),
          adminDefault: defRow !== null && defProvider !== undefined ? { choice: defRow, provider: brief(defProvider) } : null,
        }
      : {}),
  };
}

// ---- transcription input validation & upstream call ----

export type DictationInput = {
  audio: Uint8Array<ArrayBuffer>;
  contentType: string;
  language?: string;
  prompt?: string;
};

export type ParsedDictationInput = {
  audio: Uint8Array<ArrayBuffer>;
  mime: string;
  filename: string;
  language: string;
  prompt: string;
};

export type DictationResult = {
  text: string;
  language?: string;
  durationSeconds?: number;
};

export function parseDictationInput(input: DictationInput): ParsedDictationInput {
  if (!(input.audio instanceof Uint8Array) || input.audio.byteLength === 0) {
    invalid("audio must be non-empty");
  }
  if (input.audio.byteLength > DICTATION_LIMITS.maxAudioBytes) {
    invalid(`audio exceeds ${Math.round(DICTATION_LIMITS.maxAudioBytes / (1024 * 1024))} MiB`);
  }
  const baseMime = (input.contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const ext = Object.hasOwn(AUDIO_EXTENSIONS, baseMime) ? AUDIO_EXTENSIONS[baseMime] : undefined;
  if (ext === undefined) {
    invalid(`unsupported audio media type ${JSON.stringify(baseMime || "unknown")}`);
  }
  // OpenAI Whisper expects audio/* rather than video/* when a browser records audio-only containers.
  const mime = baseMime === "video/webm" ? "audio/webm" : baseMime === "video/mp4" ? "audio/mp4" : baseMime;
  const language = normalizeLanguage(input.language, false);
  let prompt = "";
  if (input.prompt !== undefined) {
    if (typeof input.prompt !== "string") invalid("prompt must be a string");
    if (input.prompt.length > DICTATION_LIMITS.maxPromptChars) {
      invalid(`prompt exceeds ${DICTATION_LIMITS.maxPromptChars} characters`);
    }
    prompt = input.prompt.trim();
  }
  return { audio: input.audio, mime, filename: `dictation.${ext}`, language, prompt };
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new DictationError("upstream_error", `transcription response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(out);
}

function parseTranscriptionResponse(raw: string, contentType: string, providerName: string): DictationResult {
  const mime = contentType.split(";")[0]!.trim().toLowerCase();
  if (mime === "text/plain") {
    return { text: raw.trim() };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new DictationError("upstream_error", `${providerName}: returned invalid JSON from /audio/transcriptions`);
  }
  if (!isObject(data) || typeof data.text !== "string") {
    throw new DictationError("upstream_error", `${providerName}: transcription response is missing text`);
  }
  const out: DictationResult = { text: data.text.trim() };
  if (typeof data.language === "string" && data.language.trim() !== "") {
    out.language = data.language.trim();
  }
  if (typeof data.duration === "number" && Number.isFinite(data.duration) && data.duration >= 0) {
    out.durationSeconds = data.duration;
  }
  return out;
}

async function callTranscription(
  db: Database,
  cfg: Pick<Config, "modelSecret">,
  resolved: ResolvedDictation,
  req: ParsedDictationInput,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<DictationResult> {
  const { provider, choice } = resolved;
  if (!isTranscriptionProvider(provider)) {
    throw new DictationError("unavailable", "configured dictation provider does not support /audio/transcriptions");
  }
  const key = providerKey(db, cfg, provider.id);
  const timeout = AbortSignal.timeout(timeoutMs);
  const over = new AbortController();
  const signal = AbortSignal.any(callerSignal ? [timeout, callerSignal, over.signal] : [timeout, over.signal]);

  const form = new FormData();
  form.append("file", new File([req.audio], req.filename, { type: req.mime }));
  form.append("model", choice.model);
  form.append("response_format", "json");
  const effectiveLang = req.language || choice.language;
  if (effectiveLang !== "") form.append("language", effectiveLang);
  if (req.prompt !== "") form.append("prompt", req.prompt);

  try {
    let res: Response;
    try {
      res = await fetchImpl(`${provider.baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: { ...bearer(key) },
        body: form,
        redirect: "error",
        signal,
      });
    } catch (err) {
      if (callerSignal?.aborted) throw new ClientGoneError();
      if (timeout.aborted) {
        throw new DictationError("timeout", `${provider.name} did not answer within ${timeoutMs / 1000} s`);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new DictationError("upstream_error", `${provider.name}: ${redactExcerpt(`the connection failed: ${msg}`, key, provider.baseUrl)}`);
    }

    if (!res.ok) {
      const snippet = await bodyExcerpt(res).catch(() => "");
      if (callerSignal?.aborted) throw new ClientGoneError();
      if (timeout.aborted) {
        throw new DictationError("timeout", `${provider.name} did not answer within ${timeoutMs / 1000} s`);
      }
      throw new DictationError(
        "upstream_error",
        `${provider.name}: ${redactExcerpt(`answered HTTP ${res.status}: ${snippet}`, key, provider.baseUrl)}`,
      );
    }

    let raw: string;
    try {
      raw = await readBoundedText(res, DICTATION_LIMITS.maxResponseBytes);
    } catch (err) {
      if (err instanceof DictationError) throw err;
      if (callerSignal?.aborted) throw new ClientGoneError();
      if (timeout.aborted) {
        throw new DictationError("timeout", `${provider.name} did not finish within ${timeoutMs / 1000} s`);
      }
      throw new DictationError("upstream_error", `${provider.name}: transcription response stream failed`);
    }
    if (callerSignal?.aborted) throw new ClientGoneError();
    if (timeout.aborted) {
      throw new DictationError("timeout", `${provider.name} did not finish within ${timeoutMs / 1000} s`);
    }
    return parseTranscriptionResponse(raw, res.headers.get("content-type") ?? "application/json", provider.name);
  } finally {
    over.abort();
  }
}

// Fast pre-flight gate before reading an uploaded audio body (so unauthorized or denied callers
// cannot force the server to buffer a 25 MiB multipart body).
export function assertDictationAllowed(
  db: Database,
  cfg: Pick<Config, "auth">,
  viewer: Viewer,
  artifactId: string,
  version: number,
): void {
  if (viewer.kind !== "user") {
    throw new DictationError("not_granted", "dictation is only available to signed-in viewers");
  }
  const currentViewer = withCurrentGroups(viewer, cfg, db);
  if (levelFor(db, currentViewer, artifactId) === null) {
    throw new DictationError("revoked", "this view's access was withdrawn");
  }
  const viewedCaps = getVersion(db, artifactId, version)?.capabilities ?? null;
  const currentCaps = getVersion(db, artifactId)?.capabilities ?? null;
  if (!declares(viewedCaps, "dictation") || !declares(currentCaps, "dictation")) {
    throw new DictationError("unavailable", "this page does not declare dictation");
  }
  const consent = getConsent(db, viewer.name, artifactId, "dictation");
  if (consent === "denied") {
    throw new DictationError("not_granted", "dictation was denied for this page");
  }
}

const inFlightByPerson = new Map<string, number>();

// Acquires one of a person's concurrent dictation slots around body buffering and upstream
// transcription, preventing concurrent oversized uploads from amplifying memory before rate limiting.
export async function withDictationSlot<T>(person: string, fn: () => Promise<T>): Promise<T> {
  const currentInFlight = inFlightByPerson.get(person) ?? 0;
  if (currentInFlight >= DICTATION_LIMITS.maxConcurrentPerPerson) {
    throw new DictationError(
      "rate_limited",
      `at most ${DICTATION_LIMITS.maxConcurrentPerPerson} concurrent transcription requests per viewer`,
    );
  }
  inFlightByPerson.set(person, currentInFlight + 1);
  try {
    return await fn();
  } finally {
    const left = (inFlightByPerson.get(person) ?? 1) - 1;
    if (left <= 0) inFlightByPerson.delete(person);
    else inFlightByPerson.set(person, left);
  }
}

export async function runDictation(
  db: Database,
  cfg: Pick<Config, "modelSecret" | "auth">,
  viewer: Viewer,
  artifactId: string,
  version: number,
  input: DictationInput,
  opts: { signal?: AbortSignal; fetchImpl?: typeof fetch; slotAcquired?: boolean } = {},
): Promise<DictationResult> {
  assertDictationAllowed(db, cfg, viewer, artifactId, version);
  const viewerName = viewer.kind === "user" ? viewer.name : "";
  const consent = getConsent(db, viewerName, artifactId, "dictation");
  // Validate input before prompting for consent so broken calls fail invalid_argument immediately.
  const parsed = parseDictationInput(input);
  if (consent === "prompt") {
    throw new DictationError("consent_required", "viewer consent is required before this page can transcribe speech");
  }

  const resolved = resolveDictation(db, viewerName);
  const execute = async (): Promise<DictationResult> => {
    const currentViewer = () => withCurrentGroups(viewer, cfg, db);
    const liveAbort = new AbortController();
    let abortReason = null as { code: DictationErrorCode; message: string } | null;
    const cancel = (code: DictationErrorCode, message: string) => {
      if (abortReason === null) abortReason = { code, message };
      liveAbort.abort();
    };

    let unsubArtifact: (() => void) | null = null;
    let unsubPerson: (() => void) | null = null;

    try {
      unsubArtifact = onChange((changedId, e) => {
        if (changedId !== artifactId) return;
        if (e.type === "access" && levelFor(db, currentViewer(), artifactId) === null) {
          cancel("revoked", "this view's access was withdrawn");
        } else if (e.type === "version" && !declares(getVersion(db, artifactId)?.capabilities ?? null, "dictation")) {
          cancel("unavailable", "the current version of this page no longer declares dictation");
        } else if (e.type === "consent" && e.viewer === viewerName && e.capability === "dictation" && e.state !== "granted") {
          cancel("not_granted", "dictation was revoked for this page");
        }
      });

      unsubPerson = onPersonChange((e) => {
        if (e.type === "disabled" && e.name === viewerName) {
          cancel("revoked", "this account was disabled");
        } else if (e.type === "session-ended" && viewer.kind === "user" && viewer.session !== undefined && e.session === viewer.session) {
          cancel("revoked", "this sign-in session ended");
        } else if (e.type === "groups-changed" && e.name === viewerName && levelFor(db, currentViewer(), artifactId) === null) {
          cancel("revoked", "this view's access was withdrawn");
        }
      });

      const signal = opts.signal ? AbortSignal.any([opts.signal, liveAbort.signal]) : liveAbort.signal;
      return await callTranscription(db, cfg, resolved, parsed, DICTATION_LIMITS.timeoutMs, signal, opts.fetchImpl ?? fetch);
    } catch (err) {
      if (abortReason !== null) {
        throw new DictationError(abortReason.code, abortReason.message);
      }
      if (err instanceof ClientGoneError || opts.signal?.aborted) {
        throw new DictationError("aborted", "the request was cancelled");
      }
      if (err instanceof ModelError) {
        throw new DictationError("upstream_error", err.message);
      }
      throw err;
    } finally {
      unsubArtifact?.();
      unsubPerson?.();
    }
  };
  return opts.slotAcquired ? execute() : withDictationSlot(viewerName, execute);
}

// Valid 0.5-second silent 16 kHz mono 16-bit PCM WAV (~16 KB) for Settings -> Models Test button.
function makeSilentTestWav(): Uint8Array<ArrayBuffer> {
  const sampleRate = 16_000;
  const samples = 8_000; // 0.5 s
  const dataBytes = samples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const putStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  putStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  putStr(8, "WAVE");
  putStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  putStr(36, "data");
  view.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

const TEST_WAV = makeSilentTestWav();

export async function testDictation(
  db: Database,
  cfg: Pick<Config, "modelSecret">,
  person: string,
  opts: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<{ model: string; text: string; durationMs: number }> {
  const resolved = resolveDictation(db, person);
  const started = Date.now();
  const res = await callTranscription(
    db,
    cfg,
    resolved,
    { audio: TEST_WAV, mime: "audio/wav", filename: "test.wav", language: resolved.choice.language, prompt: "" },
    DICTATION_LIMITS.testTimeoutMs,
    opts.signal,
    opts.fetchImpl ?? fetch,
  );
  return { model: resolved.choice.model, text: res.text, durationMs: Date.now() - started };
}
