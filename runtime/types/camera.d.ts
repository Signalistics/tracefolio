// The `camera` namespace (runtime/src/caps/camera.ts; the viewer shell owns `getUserMedia` and
// delivers encoded image frames over the bridge). Available when the artifact declares `camera` on
// both the viewed and current versions (person viewers only; excluded on exported copies).

type FolioImageFormat = "jpeg" | "png" | "webp";

interface FolioCameraFrame {
  /** Encoded image frame as a Blob. */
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

interface FolioCameraPhotoOptions {
  /** Preferred camera facing direction ("user" or "environment"). */
  facingMode?: "user" | "environment";
  /** Maximum frame width in pixels (64..1920, default 1280). */
  maxWidth?: number;
  /** Maximum frame height in pixels (64..1920, default 1280). */
  maxHeight?: number;
  /** Image format ("jpeg", "png", or "webp"; default "jpeg"). */
  format?: FolioImageFormat;
  /** Encoder quality for jpeg/webp (0.1..0.95, default 0.85 for photo, 0.75 for stream). */
  quality?: number;
  /** Optional AbortSignal to cancel capture. */
  signal?: AbortSignal;
}

interface FolioCameraStreamOptions extends FolioCameraPhotoOptions {
  /** Frame rate in frames per second (1..15, default 5). */
  fps?: number;
  /** Maximum stream duration in milliseconds (1,000..600,000, default 300,000). */
  maxDurationMs?: number;
}

interface FolioCameraStream {
  /** Whether the camera stream is currently active. */
  readonly active: boolean;
  /** Resolves when stopped cleanly (by `stop()`, the viewer bar Stop button, or `maxDurationMs`); rejects on abort (`signal`), revoke, or error. */
  readonly done: Promise<void>;
  /** Subscribe to captured camera frames. Returns an unsubscribe function. */
  onFrame(cb: (frame: FolioCameraFrame) => void): () => void;
  /** Stops the camera stream immediately and releases camera hardware. */
  stop(): void;
}

interface FolioCamera {
  /** Capture a single photo from the viewer's camera and immediately release the camera. */
  photo(options?: FolioCameraPhotoOptions): Promise<FolioCameraFrame>;
  /** Open a live camera frame stream owned by the viewer shell. */
  stream(options?: FolioCameraStreamOptions): Promise<FolioCameraStream>;
  /** Stop any active camera capture or stream immediately. */
  stop(): void;
}
