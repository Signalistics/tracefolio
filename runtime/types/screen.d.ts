// The `screen` namespace (runtime/src/caps/screen.ts; the viewer shell owns `getDisplayMedia` and
// delivers encoded image frames over the bridge). Available when the artifact declares `screen` on
// both the viewed and current versions (person viewers only; excluded on exported copies).

interface FolioScreenFrame {
  /** Encoded screenshot frame as a Blob. */
  blob: Blob;
  /** Frame width in pixels. */
  width: number;
  /** Frame height in pixels. */
  height: number;
  /** Media type (e.g. "image/jpeg", "image/png", "image/webp"). */
  contentType: string;
  /** Capture timestamp in milliseconds since the Unix epoch. */
  timestamp: number;
}

interface FolioScreenCaptureOptions {
  /** Maximum frame width in pixels (64..1920, default 1280). */
  maxWidth?: number;
  /** Maximum frame height in pixels (64..1920, default 1280). */
  maxHeight?: number;
  /** Image format ("jpeg", "png", or "webp"; default "jpeg"). */
  format?: FolioImageFormat;
  /** Encoder quality for jpeg/webp (0.1..0.95, default 0.85 for capture, 0.75 for stream). */
  quality?: number;
  /** Optional AbortSignal to cancel capture. */
  signal?: AbortSignal;
}

interface FolioScreenStreamOptions extends FolioScreenCaptureOptions {
  /** Frame rate in frames per second (1..10, default 2). */
  fps?: number;
  /** Maximum stream duration in milliseconds (1,000..600,000, default 300,000). */
  maxDurationMs?: number;
}

interface FolioScreenStream {
  /** Whether the screen capture stream is currently active. */
  readonly active: boolean;
  /** Resolves when stopped cleanly (by `stop()`, the viewer bar Stop button, browser Stop sharing, or `maxDurationMs`); rejects on abort (`signal`), revoke, or error. */
  readonly done: Promise<void>;
  /** Subscribe to captured screen frames. Returns an unsubscribe function. */
  onFrame(cb: (frame: FolioScreenFrame) => void): () => void;
  /** Stops the screen capture stream immediately. */
  stop(): void;
}

interface FolioScreen {
  /** Capture a single screenshot from a screen, window, or tab chosen by the viewer. */
  capture(options?: FolioScreenCaptureOptions): Promise<FolioScreenFrame>;
  /** Open a live screen frame stream owned by the viewer shell. */
  stream(options?: FolioScreenStreamOptions): Promise<FolioScreenStream>;
  /** Stop any active screen capture or stream immediately. */
  stop(): void;
}
