// The `artifact` namespace, also served as `self` (runtime/src/caps/artifact.ts; the viewer shell makes
// the publish, src/ui/bridge.js). Served on every view. publish, edit and sync work only when the
// version declares `artifact` (or `self`) without `publish: false`; otherwise they reject `not_granted`.

/**
 * One entry of a files publish, keyed by its path. A string is stored as a text file; a Blob as it is,
 * typed by `contentType`, else the Blob's type, else the path's extension. `null` or `{delete: true}`
 * removes the file. `ifMatch` is the sha256 the file must have in the live version (null: it must not
 * exist yet); when every path the publish touches carries one, they replace the whole-version check.
 */
type FolioPublishFile =
  | string
  | Blob
  | { content: string | Blob; contentType?: string; ifMatch?: string | null }
  | { delete: true; ifMatch?: string }
  | null;

/** A file whose sha256 differs between two versions (null: it is gone from the newer one). */
interface FolioChangedFile {
  path: string;
  sha256: string | null;
}

interface FolioPublishResult {
  /** The new version's number, as a string. */
  version: string;
  /** Each written path's sha256, when the publish used `ifMatch`. */
  shas?: Record<string, string>;
  /** What other publishes changed since the version this one was based on, when `ifMatch` covered every path. */
  changed?: FolioChangedFile[];
}

/** For an id or link the viewer cannot open, or that names no artifact: `{id: "", title: "", type: null}`. */
interface FolioArtifactMetadata {
  id: string;
  title: string;
  type: string | null;
}

interface FolioArtifact {
  /**
   * Saves a new version as the viewer, who must be an Editor or the owner (else `not_writer`). A string is
   * a whole new page (it must start with `<!doctype html>`) and the view reloads onto it. An object
   * changes only the files it names (`index.html` is the page) and the page keeps running, unless other
   * changes landed in between, when the view reloads too. Rejects `conflict` (with `live`, the live
   * version, and `paths`/`changed` for per-file checks; the view then moves to the live version),
   * `invalid_content`, `too_large`, `transform_error` or `upstream_error`.
   */
  publish(content: string | Record<string, FolioPublishFile>): Promise<FolioPublishResult>;
  /** Not supported: rejects `not_writer` when publishing is granted, `not_granted` when it is not. */
  edit(ops: unknown[]): Promise<never>;
  /** Saves nothing: runs `fn`, then resolves when publishing is granted and rejects `not_granted` when not. */
  sync(fn: () => unknown): Promise<void>;
  /** One entry per string given, keyed by it (up to 200 distinct artifacts; later ones get the empty entry). Never rejects. */
  metadata(refs: readonly string[]): Promise<Record<string, FolioArtifactMetadata>>;
}
