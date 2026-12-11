// The `tts` namespace (runtime/src/caps/tts.ts; the viewer shell and server answer,
// POST /api/artifacts/:id/tts). Available when the artifact declares `tts` on both the viewed
// version and the current version (person viewers only; excluded on exported copies).
// First use prompts the viewer for consent per (viewer, artifact) unless already allowed or denied.

type FolioTtsVoice = "warm" | "clear" | "bright" | "deep" | (string & {});
type FolioTtsFormat = "mp3" | "wav" | "opus" | "ogg" | "flac" | "aac";

interface FolioTtsOptions {
  /** Logical voice ("warm", "clear", "bright", "deep") or a provider voice id. Defaults to "warm". */
  voice?: FolioTtsVoice;
  /** Speech speed between 0.25 and 4.0 (default 1.0). */
  speed?: number;
  /** Audio container format (default "mp3"). */
  format?: FolioTtsFormat;
  /** Optional AbortSignal to cancel synthesis (and playback for `speak`). */
  signal?: AbortSignal;
}

interface FolioTtsAudio {
  /** Synthesized audio bytes as a Blob. */
  blob: Blob;
  /** Media type of the audio (e.g. "audio/mpeg", "audio/wav"). */
  contentType: string;
  /** Resolved provider voice id used for synthesis. */
  voice: string;
}

interface FolioTtsPlayback {
  /** Resolves when audio finishes playing or is stopped. */
  readonly done: Promise<void>;
  /** Stops playback immediately and releases resources. */
  stop(): void;
}

interface FolioTts {
  /** Synthesize text into audio bytes without playing them. */
  synthesize(text: string, options?: FolioTtsOptions): Promise<FolioTtsAudio>;
  /** Synthesize text and play it immediately; returns a handle with `stop()` and `done`. */
  speak(text: string, options?: FolioTtsOptions): Promise<FolioTtsPlayback>;
  /** Stop every active playback started by `speak()`. */
  stop(): void;
  /** Returns the four standard logical voice names: ["warm", "clear", "bright", "deep"]. */
  voices(): Promise<readonly string[]>;
}
