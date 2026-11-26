// The `downloads` namespace (runtime/src/caps/downloads.ts; the viewer shell asks the viewer,
// src/ui/bridge.js; the name rules are src/domain/downloads.ts). Served when the version shown
// declares `downloads`.

interface FolioSaveRequest {
  /**
   * Cleaned before use: only the part after the last `/` or `\` is kept, invisible characters are
   * dropped, runs of spaces become one, trailing dots and spaces go, and the name is cut to 240 bytes,
   * keeping its extension. It must end in one of: gif png jpg
   * jpeg webp mp4 webm mov txt json md docx pptx epub csv ttf html svg pdf xlsx zip fig (any case).
   */
  filename: string;
  /** Non-empty. Saved with the type its extension gives, whatever the Blob says. */
  data: string | Blob | ArrayBuffer | ArrayBufferView;
  /** Folio never asks a page for a file, so any value here rejects `request_unknown`. */
  request?: string;
}

interface FolioDownloads {
  /**
   * Shows the viewer the name and size, and saves the file when they press Save. One save waits at a
   * time, and after the viewer declines the page must wait 2 seconds before asking again. Rejects
   * `declined`, `rate_limited`, `rejected_extension`, `bad_request`, `request_unknown` or `unavailable`.
   */
  save(request: FolioSaveRequest): Promise<{ status: "saved" }>;
}
