// The `dictation` namespace (runtime/src/caps/dictation.ts; the viewer shell owns microphone capture
// and uploads audio to POST /api/artifacts/:id/dictation). Available when the artifact declares
// `dictation` on both the viewed version and the current version (person viewers only; excluded on
// exported copies). First use prompts the viewer for consent per (viewer, artifact) unless already
// allowed or denied.

type FolioDictationState = "recording" | "transcribing" | "done" | "cancelled" | "error";

interface FolioDictationResult {
  /** Transcribed speech text (trimmed). */
  text: string;
  /** Detected or requested language tag when reported by the transcription endpoint. */
  language?: string;
  /** Audio duration in seconds when reported by the transcription endpoint. */
  durationSeconds?: number;
}

interface FolioDictationPartial {
  /** Partial transcript text when streamed by an endpoint. */
  text: string;
}

interface FolioTranscribeOptions {
  /** Optional ISO-639-1 / BCP-47 language hint (e.g. "en", "es", "en-US"). */
  language?: string;
  /** Optional vocabulary or context hint (up to 1,000 characters). */
  prompt?: string;
  /** Optional AbortSignal to cancel transcription. */
  signal?: AbortSignal;
}

interface FolioDictationOptions extends FolioTranscribeOptions {
  /** Optional maximum recording duration in milliseconds (1,000 to 300,000; default 120,000). */
  maxDurationMs?: number;
}

interface FolioDictationSession {
  /** Current session lifecycle state. */
  readonly state: FolioDictationState;
  /**
   * Resolves with the final transcript once recording is stopped (via `stop()`, the viewer bar's
   * Stop button, or `maxDurationMs`) and transcribed; rejects if cancelled, revoked, or failed.
   */
  readonly done: Promise<FolioDictationResult>;
  /** Stops microphone capture and transcribes the recorded audio; returns `done`. */
  stop(): Promise<FolioDictationResult>;
  /** Immediately stops the microphone, discards recorded audio, and cancels transcription. */
  cancel(): void;
  /** Subscribe to session state transitions. Returns an unsubscribe function. */
  onState(cb: (state: FolioDictationState) => void): () => void;
  /** Subscribe to partial transcripts when emitted by the transcription backend. Returns an unsubscribe function. */
  onPartial(cb: (event: FolioDictationPartial) => void): () => void;
}

interface FolioDictation {
  /** Start a live microphone dictation session owned by the viewer shell. */
  start(options?: FolioDictationOptions): Promise<FolioDictationSession>;
  /** Transcribe an existing audio Blob or File directly through the configured endpoint. */
  transcribe(audio: Blob, options?: FolioTranscribeOptions): Promise<FolioDictationResult>;
  /** Cancel any active live dictation session immediately. */
  stop(): void;
}
