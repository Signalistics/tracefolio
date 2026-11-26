// The `assets` namespace (runtime/src/caps/assets.ts; the viewer shell makes the upload,
// src/ui/bridge.js; the rules are src/domain/assets.ts). Files the page keeps beside its versions,
// served by id from the content origin. Served when the version shown declares `assets` and the viewer
// may use them under the current version: an Editor or the owner reaches every asset; with
// `{upload: "interact"}` a Contributor reaches only the ones they uploaded.

/** What an upload answers. */
interface FolioUploadedAsset {
  id: string;
  /** Where the page can load it from. */
  url: string;
  sizeBytes: number;
  contentType: string;
}

interface FolioAsset {
  id: string;
  url: string;
  contentType: string;
  sizeBytes: number;
  /** ISO 8601. */
  createdAt: string;
}

/** What the whole artifact stores (every uploader's), against its limits. */
interface FolioAssetUsage {
  files: number;
  bytes: number;
  maxFiles: number;
  maxBytes: number;
}

interface FolioAssets {
  /**
   * Stores a non-empty Blob or File. Its type is `options.type`, else the Blob's own, and must be a bare
   * media type (no parameters). An SVG is cleaned of anything that runs. Rejects `invalid_request`,
   * `unsupported_type`, `too_large`, `quota_or_state` (the artifact is full, or gone), `not_granted`,
   * `upstream_auth` (the viewer's sign-in lapsed) or `upstream_error`.
   */
  upload(blob: Blob, options?: { type?: string }): Promise<FolioUploadedAsset>;
  /** Oldest first: every asset, or a Contributor's own. */
  list(): Promise<{ assets: FolioAsset[]; usage: FolioAssetUsage }>;
  /**
   * By id, or by the url an upload or a listing gave. `deleted` is false when there was no such asset.
   * Rejects `not_uploader` when a Contributor names someone else's, or `invalid_request`.
   */
  delete(ref: string): Promise<{ deleted: boolean }>;
}
