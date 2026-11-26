// Domain rule: gallery thumbnails. Owns which picture stands for a page (rankImages), the thumbnail
// columns on `versions`, and which version still wants one (nextPendingThumb). A thumbnail is one
// 1200 x 630 image per version. Drawing it (thumbnailer.ts) and serving it (routes) are not this
// module's; they take every number and every choice from here.
import type { Database } from "bun:sqlite";

export const THUMB_WIDTH = 1200;
export const THUMB_HEIGHT = 630;

// A good image: at least this big as a file, a shape between square and wide, and drawn big enough
// on the page to be what the page shows.
const MIN_NATURAL_WIDTH = 600;
const MIN_NATURAL_HEIGHT = 315;
const MIN_ASPECT = 1.0;
const MAX_ASPECT = 2.5;
const MIN_DRAWN_WIDTH = 200;

// "image": a picture from the page, scaled to cover the thumbnail; "page": a screenshot of the page.
export type ThumbSource = "image" | "page";

export type ImageCandidate = {
  url: string;
  naturalWidth: number;
  naturalHeight: number;
  drawnWidth: number;
  drawnHeight: number;
  order: number; // position in the document
};

// The good candidates, best first: the largest drawn area, then the earliest in the document.
export function rankImages(candidates: ImageCandidate[]): ImageCandidate[] {
  return candidates
    .filter((c) => {
      const aspect = c.naturalWidth / c.naturalHeight;
      return (
        c.naturalWidth >= MIN_NATURAL_WIDTH &&
        c.naturalHeight >= MIN_NATURAL_HEIGHT &&
        aspect >= MIN_ASPECT &&
        aspect <= MAX_ASPECT &&
        c.drawnWidth >= MIN_DRAWN_WIDTH
      );
    })
    .sort((a, b) => b.drawnWidth * b.drawnHeight - a.drawnWidth * a.drawnHeight || a.order - b.order);
}

export type PendingThumb = { artifactId: string; version: number };

// The current version of the most recently updated artifact that is not in the trash and has no
// thumbnail. A version whose render failed under `running` (this TraceFolio version) is left alone;
// a later release tries it again. So is each version in `skip` (the caller's own, unrecorded list).
export function nextPendingThumb(db: Database, running: string, skip: readonly PendingThumb[] = []): PendingThumb | null {
  const notSkipped = skip.map(() => " AND NOT (a.id = ? AND a.current_version = ?)").join("");
  const row = db
    .query(
      `SELECT a.id AS artifactId, a.current_version AS version
       FROM artifacts a JOIN versions v ON v.artifact_id = a.id AND v.n = a.current_version
       WHERE a.deleted_at IS NULL AND v.thumb_sha IS NULL AND v.thumb_failed_by IS NOT ?${notSkipped}
       ORDER BY a.updated_at DESC, a.id LIMIT 1`,
    )
    .get(running, ...skip.flatMap((p) => [p.artifactId, p.version])) as PendingThumb | null;
  return row;
}

export function recordThumb(db: Database, artifactId: string, version: number, sha: string, source: ThumbSource): void {
  db.query(
    `UPDATE versions SET thumb_sha = ?, thumb_source = ?, thumb_failed_at = NULL, thumb_failed_by = NULL, thumb_error = NULL
     WHERE artifact_id = ? AND n = ?`,
  ).run(sha, source, artifactId, version);
}

export function recordThumbFailure(db: Database, artifactId: string, version: number, running: string, error: string, now: Date): void {
  db.query("UPDATE versions SET thumb_failed_at = ?, thumb_failed_by = ?, thumb_error = ? WHERE artifact_id = ? AND n = ?").run(
    now.toISOString(),
    running,
    error,
    artifactId,
    version,
  );
}

// Artifact id -> current version number, for those of `ids` whose current version has a thumbnail.
export function currentThumbs(db: Database, ids: string[]): Map<string, number> {
  const found = new Map<string, number>();
  if (ids.length === 0) return found;
  const marks = ids.map(() => "?").join(",");
  const rows = db
    .query(
      `SELECT a.id AS id, a.current_version AS n
       FROM artifacts a JOIN versions v ON v.artifact_id = a.id AND v.n = a.current_version
       WHERE v.thumb_sha IS NOT NULL AND a.id IN (${marks})`,
    )
    .all(...ids) as { id: string; n: number }[];
  for (const row of rows) found.set(row.id, row.n);
  return found;
}

export function thumbOf(db: Database, artifactId: string, version: number): { sha: string; source: ThumbSource } | null {
  return db
    .query("SELECT thumb_sha AS sha, thumb_source AS source FROM versions WHERE artifact_id = ? AND n = ? AND thumb_sha IS NOT NULL")
    .get(artifactId, version) as { sha: string; source: ThumbSource } | null;
}

// Whether the version a render started on is still the one the gallery would show.
export function stillCurrent(db: Database, artifactId: string, version: number): boolean {
  return db.query("SELECT 1 FROM artifacts WHERE id = ? AND deleted_at IS NULL AND current_version = ?").get(artifactId, version) !== null;
}
