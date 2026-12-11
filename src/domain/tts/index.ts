// Domain: text-to-speech (`tts`) configuration and synthesis (`window.claude.use("tts")`).
// Reuses `model_providers` for endpoint URL, sealed API key, and local-vs-remote classification,
// storing per-person and admin-default TTS selection + 4-voice mapping in `tts_settings` (never
// falling back to chat LLM roles). Enforces per-(viewer, artifact) consent, concurrency limits,
// byte caps, key/URL redaction, and live revocation via `withCurrentGroups`.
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

export const TTS_VOICES = ["warm", "clear", "bright", "deep"] as const;
export type TtsVoiceName = (typeof TTS_VOICES)[number];

export const DEFAULT_VOICE_MAP: Record<TtsVoiceName, string> = {
  warm: "nova",
  clear: "alloy",
  bright: "shimmer",
  deep: "onyx",
};

export const TTS_FORMATS = ["mp3", "wav", "opus", "ogg", "flac", "aac"] as const;
export type TtsFormat = (typeof TTS_FORMATS)[number];

const FORMAT_MIME: Record<TtsFormat, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  opus: "audio/opus",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
};

const SAFE_AUDIO_TYPE = /^audio\/[a-z0-9.+-]+$/i;
const VOICE_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ALLOWED_REQ_KEYS = new Set(["text", "voice", "speed", "format"]);
const ADMIN = "";
const TEST_PHRASE = "TraceFolio speech is ready.";

export type TtsErrorCode =
  | "invalid_argument"
  | "not_granted"
  | "consent_required"
  | "unavailable"
  | "timeout"
  | "rate_limited"
  | "upstream_error"
  | "revoked"
  | "aborted";

const ERROR_STATUS: Record<TtsErrorCode, number> = {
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

export class TtsError extends Error {
  readonly status: number;
  constructor(readonly code: TtsErrorCode, message: string) {
    super(message);
    this.name = "TtsError";
    this.status = ERROR_STATUS[code];
  }
}

export const TTS_LIMITS = {
  maxConcurrentPerPerson: 3,
  maxTextChars: 4_096,
  maxAudioBytes: 16 * 1024 * 1024,
  timeoutMs: 60_000,
  testTimeoutMs: 20_000,
};

export type TtsChoice = {
  providerId: string;
  model: string;
  voices: Record<TtsVoiceName, string>;
};

export type TtsChoiceInput = {
  providerId: string;
  model: string;
  voices?: Partial<Record<TtsVoiceName, string>>;
};

export type ResolvedTts = {
  choice: TtsChoice;
  provider: Provider;
  from: "you" | "admin";
};

export type TtsTargetDetail = {
  provider: string | null;
  model: string | null;
  remote: boolean | null;
  configured: boolean;
};

type StoredRow = { provider_id: string; model: string; voices: string };

function invalid(message: string): never {
  throw new TtsError("invalid_argument", message);
}

function normalizeVoiceMap(raw: unknown): Record<TtsVoiceName, string> {
  const map: Record<TtsVoiceName, string> = { ...DEFAULT_VOICE_MAP };
  if (raw === undefined || raw === null) return map;
  if (!isObject(raw)) invalid("voices must be an object mapping warm, clear, bright, deep to voice ids");
  for (const [k, v] of Object.entries(raw)) {
    if (!(TTS_VOICES as readonly string[]).includes(k)) {
      invalid(`unknown voice key ${JSON.stringify(k)}; expected ${TTS_VOICES.join(", ")}`);
    }
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || !VOICE_ID_RE.test(v)) {
      invalid(`voice ${JSON.stringify(k)} must be 1 to 64 characters of letters, digits, _, ., or -`);
    }
    map[k as TtsVoiceName] = v;
  }
  return map;
}

function parseStoredVoices(raw: string): Record<TtsVoiceName, string> {
  try {
    return normalizeVoiceMap(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_VOICE_MAP };
  }
}

function readRow(db: Database, owner: string): TtsChoice | null {
  const row = db
    .query("SELECT provider_id, model, voices FROM tts_settings WHERE owner = ?")
    .get(owner) as StoredRow | null;
  if (row === null) return null;
  return { providerId: row.provider_id, model: row.model, voices: parseStoredVoices(row.voices) };
}

function assertSpeechProvider(provider: Provider): void {
  if (provider.api === "anthropic") {
    throw new ModelError("bad_request", "Anthropic providers do not offer an OpenAI-compatible /audio/speech endpoint");
  }
}

function checkedTtsInput(input: TtsChoiceInput): TtsChoice {
  if (!isObject(input) || typeof input.providerId !== "string" || input.providerId === "") {
    throw new ModelError("bad_request", "a TTS setting needs a provider");
  }
  const model = checkedModelId(input.model);
  let voices: Record<TtsVoiceName, string>;
  try {
    voices = normalizeVoiceMap(input.voices);
  } catch (err) {
    if (err instanceof TtsError) throw new ModelError("bad_request", err.message);
    throw err;
  }
  return { providerId: input.providerId, model, voices };
}

function writeRow(db: Database, owner: string, choice: TtsChoice | null): void {
  if (choice === null) {
    db.query("DELETE FROM tts_settings WHERE owner = ?").run(owner);
    return;
  }
  db.query(
    `INSERT INTO tts_settings (owner, provider_id, model, voices) VALUES (?, ?, ?, ?)
     ON CONFLICT (owner) DO UPDATE SET provider_id = excluded.provider_id, model = excluded.model, voices = excluded.voices`,
  ).run(owner, choice.providerId, choice.model, JSON.stringify(choice.voices));
}

export function setTtsChoice(db: Database, person: string, input: TtsChoiceInput | null): void {
  checkedPerson(person);
  if (input === null) {
    writeRow(db, person, null);
    return;
  }
  const checked = checkedTtsInput(input);
  const provider = usableProvider(db, person, checked.providerId);
  assertSpeechProvider(provider);
  writeRow(db, person, checked);
}

export function setDefaultTtsChoice(db: Database, input: TtsChoiceInput | null): void {
  if (input === null) {
    writeRow(db, ADMIN, null);
    return;
  }
  const checked = checkedTtsInput(input);
  const provider = defaultProviders(db).find((p) => p.id === checked.providerId);
  if (provider === undefined) {
    throw new ModelError("forbidden", "an admin default must use an instance provider");
  }
  assertSpeechProvider(provider);
  writeRow(db, ADMIN, checked);
}

const isSpeechProvider = (p: Provider): boolean => p.api !== "anthropic";

// Resolves a person's active TTS setting: personal choice -> admin default -> null.
// Re-verifies usability and OpenAI-compatible API style on read (so editing a provider to
// Anthropic later never sends Bearer tokens to /audio/speech) and never falls back to chat roles.
export function resolveTtsOrNull(db: Database, person: string): ResolvedTts | null {
  checkedPerson(person);
  const own = readRow(db, person);
  if (own !== null) {
    const provider = providersFor(db, person).find((p) => p.id === own.providerId && isSpeechProvider(p));
    if (provider !== undefined) return { choice: own, provider, from: "you" };
  }
  const fallback = readRow(db, ADMIN);
  if (fallback !== null) {
    const provider = defaultProviders(db).find((p) => p.id === fallback.providerId && isSpeechProvider(p));
    if (provider !== undefined) return { choice: fallback, provider, from: "admin" };
  }
  return null;
}

export function resolveTts(db: Database, person: string): ResolvedTts {
  const found = resolveTtsOrNull(db, person);
  if (found === null) {
    throw new TtsError("unavailable", "no text-to-speech model is configured; configure one in Settings → Models");
  }
  return found;
}

export function ttsTargetInfo(db: Database, person: string): TtsTargetDetail {
  const found = resolveTtsOrNull(db, person);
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

export function ttsSettingsView(db: Database, person: string, admin: boolean) {
  const speechOwn = providersFor(db, person).filter(isSpeechProvider);
  const speechInst = defaultProviders(db).filter(isSpeechProvider);
  const ownRow = readRow(db, person);
  const own = ownRow !== null && speechOwn.some((p) => p.id === ownRow.providerId) ? ownRow : null;
  const resolved = resolveTtsOrNull(db, person);
  const defRow = admin ? readRow(db, ADMIN) : null;
  const defProvider = defRow === null ? undefined : speechInst.find((p) => p.id === defRow.providerId);
  const brief = (p: Provider) => ({ id: p.id, name: p.name, remote: p.remote });
  const pickable = (p: Provider) => ({ id: p.id, name: p.name, remote: p.remote, pickable: p.pickable });
  return {
    voices: TTS_VOICES,
    defaultVoiceMap: DEFAULT_VOICE_MAP,
    providers: speechOwn.map(pickable),
    own,
    resolved: resolved === null ? null : { choice: resolved.choice, from: resolved.from, provider: brief(resolved.provider) },
    ...(admin
      ? {
          defaultProviders: speechInst.map(pickable),
          adminDefault: defRow !== null && defProvider !== undefined ? { choice: defRow, provider: brief(defProvider) } : null,
        }
      : {}),
  };
}

// ---- synthesis request parsing & upstream call ----

export type ParsedTtsRequest = {
  text: string;
  voice: string;
  speed: number;
  format: TtsFormat;
};

export type TtsAudioResult = {
  bytes: Uint8Array;
  contentType: string;
  voice: string;
  model: string;
};

export function parseTtsRequest(raw: unknown): ParsedTtsRequest {
  if (!isObject(raw)) invalid("tts request must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_REQ_KEYS.has(key)) invalid(`unknown tts field ${JSON.stringify(key)}`);
  }
  if (typeof raw.text !== "string" || raw.text.trim() === "") {
    invalid("text must be a non-empty string");
  }
  if (raw.text.length > TTS_LIMITS.maxTextChars) {
    invalid(`text exceeds ${TTS_LIMITS.maxTextChars} characters`);
  }
  let voice = "warm";
  if (raw.voice !== undefined) {
    if (typeof raw.voice !== "string" || !VOICE_ID_RE.test(raw.voice)) {
      invalid("voice must be warm, clear, bright, deep, or a valid voice id (1-64 chars)");
    }
    voice = raw.voice;
  }
  let speed = 1;
  if (raw.speed !== undefined) {
    if (typeof raw.speed !== "number" || !Number.isFinite(raw.speed) || raw.speed < 0.25 || raw.speed > 4) {
      invalid("speed must be a number between 0.25 and 4");
    }
    speed = raw.speed;
  }
  let format: TtsFormat = "mp3";
  if (raw.format !== undefined) {
    if (typeof raw.format !== "string" || !(TTS_FORMATS as readonly string[]).includes(raw.format)) {
      invalid(`format must be one of ${TTS_FORMATS.join(", ")}`);
    }
    format = raw.format as TtsFormat;
  }
  return { text: raw.text, voice, speed, format };
}

function mapVoice(requested: string, map: Record<TtsVoiceName, string>): string {
  if ((TTS_VOICES as readonly string[]).includes(requested)) {
    return map[requested as TtsVoiceName] ?? DEFAULT_VOICE_MAP[requested as TtsVoiceName];
  }
  return requested;
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (res.body === null) return new Uint8Array(0);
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
        throw new TtsError("upstream_error", `speech audio exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB`);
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
  return out;
}

async function callSpeech(
  db: Database,
  cfg: Pick<Config, "modelSecret">,
  resolved: ResolvedTts,
  req: ParsedTtsRequest,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<TtsAudioResult> {
  const { provider, choice } = resolved;
  if (!isSpeechProvider(provider)) {
    throw new TtsError("unavailable", "configured speech provider does not support /audio/speech");
  }
  const key = providerKey(db, cfg, provider.id);
  const voice = mapVoice(req.voice, choice.voices);
  const timeout = AbortSignal.timeout(timeoutMs);
  const over = new AbortController();
  const signal = AbortSignal.any(callerSignal ? [timeout, callerSignal, over.signal] : [timeout, over.signal]);

  try {
    let res: Response;
    try {
      res = await fetchImpl(`${provider.baseUrl}/audio/speech`, {
        method: "POST",
        headers: { ...bearer(key), "content-type": "application/json" },
        body: JSON.stringify({
          model: choice.model,
          input: req.text,
          voice,
          response_format: req.format,
          speed: req.speed,
        }),
        redirect: "error",
        signal,
      });
    } catch (err) {
      if (callerSignal?.aborted) throw new ClientGoneError();
      if (timeout.aborted) {
        throw new TtsError("timeout", `${provider.name} did not answer within ${timeoutMs / 1000} s`);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new TtsError("upstream_error", `${provider.name}: ${redactExcerpt(`the connection failed: ${msg}`, key, provider.baseUrl)}`);
    }

    if (!res.ok) {
      const snippet = await bodyExcerpt(res).catch(() => "");
      if (callerSignal?.aborted) throw new ClientGoneError();
      if (timeout.aborted) {
        throw new TtsError("timeout", `${provider.name} did not answer within ${timeoutMs / 1000} s`);
      }
      throw new TtsError(
        "upstream_error",
        `${provider.name}: ${redactExcerpt(`answered HTTP ${res.status}: ${snippet}`, key, provider.baseUrl)}`,
      );
    }

    let bytes: Uint8Array;
    try {
      bytes = await readBoundedBytes(res, TTS_LIMITS.maxAudioBytes);
    } catch (err) {
      if (err instanceof TtsError) throw err;
      if (callerSignal?.aborted) throw new ClientGoneError();
      if (timeout.aborted) {
        throw new TtsError("timeout", `${provider.name} did not finish within ${timeoutMs / 1000} s`);
      }
      throw new TtsError("upstream_error", `${provider.name}: audio stream failed`);
    }
    if (bytes.byteLength === 0) {
      throw new TtsError("upstream_error", `${provider.name}: returned empty audio`);
    }

    const rawType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const contentType = SAFE_AUDIO_TYPE.test(rawType) ? rawType : FORMAT_MIME[req.format];
    return { bytes, contentType, voice, model: choice.model };
  } finally {
    over.abort();
  }
}

const inFlightByPerson = new Map<string, number>();

export async function runTts(
  db: Database,
  cfg: Pick<Config, "modelSecret" | "auth">,
  viewer: Viewer,
  artifactId: string,
  version: number,
  rawRequest: unknown,
  opts: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<TtsAudioResult> {
  if (viewer.kind !== "user") {
    throw new TtsError("not_granted", "tts is only available to signed-in viewers");
  }
  const currentViewer = () => withCurrentGroups(viewer, cfg, db);
  if (levelFor(db, currentViewer(), artifactId) === null) {
    throw new TtsError("revoked", "this view's access was withdrawn");
  }
  const viewedCaps = getVersion(db, artifactId, version)?.capabilities ?? null;
  const currentCaps = getVersion(db, artifactId)?.capabilities ?? null;
  if (!declares(viewedCaps, "tts") || !declares(currentCaps, "tts")) {
    throw new TtsError("unavailable", "this page does not declare tts");
  }
  const consent = getConsent(db, viewer.name, artifactId, "tts");
  if (consent === "denied") {
    throw new TtsError("not_granted", "speech synthesis was denied for this page");
  }
  // Validate before prompting for consent so broken calls fail invalid_argument immediately.
  const parsed = parseTtsRequest(rawRequest);
  if (consent === "prompt") {
    throw new TtsError("consent_required", "viewer consent is required before this page can synthesize speech");
  }

  const resolved = resolveTts(db, viewer.name);
  const currentInFlight = inFlightByPerson.get(viewer.name) ?? 0;
  if (currentInFlight >= TTS_LIMITS.maxConcurrentPerPerson) {
    throw new TtsError("rate_limited", `at most ${TTS_LIMITS.maxConcurrentPerPerson} concurrent speech requests per viewer`);
  }
  inFlightByPerson.set(viewer.name, currentInFlight + 1);

  const liveAbort = new AbortController();
  let abortReason = null as { code: TtsErrorCode; message: string } | null;
  const cancel = (code: TtsErrorCode, message: string) => {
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
      } else if (e.type === "version" && !declares(getVersion(db, artifactId)?.capabilities ?? null, "tts")) {
        cancel("unavailable", "the current version of this page no longer declares tts");
      } else if (e.type === "consent" && e.viewer === viewer.name && e.capability === "tts" && e.state !== "granted") {
        cancel("not_granted", "speech synthesis was revoked for this page");
      }
    });

    unsubPerson = onPersonChange((e) => {
      if (e.type === "disabled" && e.name === viewer.name) {
        cancel("revoked", "this account was disabled");
      } else if (e.type === "session-ended" && viewer.session !== undefined && e.session === viewer.session) {
        cancel("revoked", "this sign-in session ended");
      } else if (e.type === "groups-changed" && e.name === viewer.name && levelFor(db, currentViewer(), artifactId) === null) {
        cancel("revoked", "this view's access was withdrawn");
      }
    });

    const signal = opts.signal ? AbortSignal.any([opts.signal, liveAbort.signal]) : liveAbort.signal;
    return await callSpeech(db, cfg, resolved, parsed, TTS_LIMITS.timeoutMs, signal, opts.fetchImpl ?? fetch);
  } catch (err) {
    if (abortReason !== null) {
      throw new TtsError(abortReason.code, abortReason.message);
    }
    if (err instanceof ClientGoneError || opts.signal?.aborted) {
      throw new TtsError("aborted", "the request was cancelled");
    }
    if (err instanceof ModelError) {
      throw new TtsError("upstream_error", err.message);
    }
    throw err;
  } finally {
    unsubArtifact?.();
    unsubPerson?.();
    const left = (inFlightByPerson.get(viewer.name) ?? 1) - 1;
    if (left <= 0) inFlightByPerson.delete(viewer.name);
    else inFlightByPerson.set(viewer.name, left);
  }
}

export async function testTts(
  db: Database,
  cfg: Pick<Config, "modelSecret">,
  person: string,
  opts: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<{ bytes: number; contentType: string; voice: string; model: string }> {
  const resolved = resolveTts(db, person);
  const res = await callSpeech(
    db,
    cfg,
    resolved,
    { text: TEST_PHRASE, voice: "warm", speed: 1, format: "mp3" },
    TTS_LIMITS.testTimeoutMs,
    opts.signal,
    opts.fetchImpl ?? fetch,
  );
  return { bytes: res.bytes.byteLength, contentType: res.contentType, voice: res.voice, model: res.model };
}
