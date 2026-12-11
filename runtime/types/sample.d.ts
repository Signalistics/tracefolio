// The `sample` namespace (runtime/src/caps/sample.ts; the viewer shell and server answer,
// POST /api/artifacts/:id/sample). Available when the artifact declares `sample` on both the
// viewed version and the current version (person viewers only; excluded on exported copies).
// First use prompts the viewer for consent per (viewer, artifact) unless already allowed or denied.

type FolioSampleTier = "default" | "quick" | "complex";

interface FolioSampleImage {
  /** One of "image/png", "image/jpeg", "image/webp", or "image/gif". */
  mediaType: string;
  /** Standard base64-encoded image bytes (at most 5 MiB decoded, up to 4 images per request). */
  base64: string;
}

interface FolioSampleMessage {
  role: "user" | "assistant";
  content: string;
  images?: readonly FolioSampleImage[];
}

interface FolioSampleRequest {
  /** Single-turn user prompt shorthand (provide either `prompt` or `messages`, not both). */
  prompt?: string;
  /** Multi-turn conversation (1 to 64 messages). */
  messages?: readonly FolioSampleMessage[];
  /** Optional system instructions. */
  system?: string;
  /** Role tier: "default" -> default, "quick" -> smol, "complex" -> think. Defaults to "vision" when images are present, else "default". */
  modelTier?: FolioSampleTier;
  /** Optional maximum output tokens (integer 1..16384). */
  maxTokens?: number;
  /** Optional sampling temperature (0..2). */
  temperature?: number;
  /** Optional AbortSignal to cancel an in-flight request. */
  signal?: AbortSignal;
}

interface FolioSampleResult {
  text: string;
  finishReason: "stop" | "length";
  model: string;
}

interface FolioSampleChunk {
  /** Newly arrived text delta. */
  delta: string;
  /** Accumulated reply text so far. */
  text: string;
}

interface FolioSample {
  /** Ask the viewer's configured model and resolve with the full reply. */
  complete(request: FolioSampleRequest | string): Promise<FolioSampleResult>;
  /** Stream reply chunks to `onChunk` as they arrive and resolve with the final result. */
  stream(request: FolioSampleRequest | string, onChunk?: (chunk: FolioSampleChunk) => void): Promise<FolioSampleResult>;
}
