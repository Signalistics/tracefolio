// Export: reads a file a page refers to out of Folio's own storage, never over the network. A
// reference is resolved the way the browser would resolve it, then looked up as a file of the
// version being exported, an asset of the same artifact, or a localized CDN file. Anything else
// (another origin, another artifact's asset, a missing file) is simply not stored here.
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import type { VersionRecord } from "../domain/artifacts";
import { ASSET_PATH, POSTER_TYPE, findAsset } from "../domain/assets";
import { cdnEntry } from "../domain/cdn";
import { safePath } from "../domain/paths";
import { blobPath, hasBlob } from "../store/blobs";

export type StoredFile = { bytes: Uint8Array; type: string; url: string };

// What one export may read into memory, all files together; a file past it stays a reference in the
// output. A single-file export costs several times what it inlines, so this is what keeps two at
// once (queue.ts) well inside the service's memory. The largest real page is 37 MiB.
export const MAX_EXPORT_BYTES = 64 * 2 ** 20;

// What an export tells its reader about files `left` out for size.
export const budgetNote = (left: number) =>
  `${left} media file${left === 1 ? " was" : "s were"} past the ${MAX_EXPORT_BYTES / 2 ** 20} MiB an export can hold and stayed as links.`;

// Where a reference's bytes are: already in hand (a data: URI) or in a blob, whose size is known
// without reading it.
type Located = { bytes: Uint8Array; type: string; url: string } | { path: string; type: string; url: string };

const DATA_URI = /^data:([^,;]*)((?:;[^,;]*)*),([\s\S]*)$/i;
const SHA = /^[0-9a-f]{64}$/;

function dataUri(ref: string): StoredFile | null {
  const m = DATA_URI.exec(ref);
  if (!m) return null;
  const type = m[1] === "" ? "text/plain" : m[1]!;
  try {
    const bytes = /;base64/i.test(m[2]!)
      ? Buffer.from(m[3]!, "base64")
      : new TextEncoder().encode(decodeURIComponent(m[3]!));
    return { bytes, type, url: ref };
  } catch {
    return null;
  }
}

function inBlob(cfg: Config, sha: string, type: string, url: string): Located | null {
  return hasBlob(cfg.dataDir, sha) ? { path: blobPath(cfg.dataDir, sha), type, url } : null;
}

// `ref` is as written in the page (possibly relative to `base`, the absolute URL of the document
// or stylesheet it sits in). The version's own files are found by their path after /v/<token>/.
function locate(db: Database, cfg: Config, artifactId: string, version: VersionRecord, ref: string, base: string): Located | null {
  const trimmed = ref.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  if (/^data:/i.test(trimmed)) return dataUri(trimmed);
  let url: URL;
  try {
    url = new URL(trimmed, base);
  } catch {
    return null;
  }
  if (url.origin !== new URL(cfg.publicContentOrigin).origin) return null;

  const path = url.pathname;
  if (path.startsWith("/v/")) {
    const slash = path.indexOf("/", "/v/".length);
    let file = "index.html";
    if (slash >= 0 && slash < path.length - 1) {
      try {
        file = safePath(decodeURIComponent(path.slice(slash + 1)));
      } catch {
        return null;
      }
    }
    if (!Object.hasOwn(version.manifest, file)) return null;
    const entry = version.manifest[file]!;
    return inBlob(cfg, entry.sha, entry.type, url.href);
  }
  if (path.startsWith("/_blob/")) {
    const m = ASSET_PATH.exec(path.slice("/_blob/".length));
    const found = m ? findAsset(db, m[1]!) : null;
    // An asset of another artifact is not this viewer's to export.
    if (!found || found.artifactId !== artifactId) return null;
    if (m![2] === undefined) return inBlob(cfg, found.sha, found.contentType, url.href);
    return found.posterSha === null ? null : inBlob(cfg, found.posterSha, POSTER_TYPE, url.href);
  }
  if (path.startsWith("/_cdn/")) {
    const sha = path.slice("/_cdn/".length);
    const entry = SHA.test(sha) ? cdnEntry(db, sha) : null;
    return entry ? inBlob(cfg, sha, entry.contentType, url.href) : null;
  }
  return null;
}

export type ExportReader = {
  // The file, or null when it is not stored here or is past `maxBytes` or the export's total.
  read: (ref: string, base: string, maxBytes?: number) => Promise<StoredFile | null>;
  // Whether this export has already read the file a reference points to.
  holds: (ref: string, base: string) => boolean;
  // How many files were left out for their size.
  skipped: () => number;
};

// One export's reads. Sizes come from the file system, so a file too big to hold is never opened.
export function exportReader(db: Database, cfg: Config, artifactId: string, version: VersionRecord): ExportReader {
  let total = 0;
  const left = new Set<string>();
  const held = new Set<string>();
  return {
    skipped: () => left.size,
    holds(ref, base) {
      const found = locate(db, cfg, artifactId, version, ref, base);
      return found !== null && "path" in found && held.has(found.path);
    },
    async read(ref, base, maxBytes = MAX_EXPORT_BYTES) {
      const found = locate(db, cfg, artifactId, version, ref, base);
      if (!found || "bytes" in found) return found;
      const size = Bun.file(found.path).size;
      if (size > maxBytes || total + size > MAX_EXPORT_BYTES) {
        left.add(found.path);
        return null;
      }
      total += size;
      held.add(found.path);
      return { bytes: await Bun.file(found.path).bytes(), type: found.type, url: found.url };
    },
  };
}
