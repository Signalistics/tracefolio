// Domain: SQLite FTS5 full-text search index across artifact titles, descriptions,
// latest text content (Docs/Markdown/HTML/JSON), and comment threads.
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { Config } from "../config";
import { blobPath, hasBlob } from "../store/blobs";
import type { Manifest } from "./artifacts";

const MAX_BODY_CHARS = 128 * 1024;
const MAX_COMMENTS_CHARS = 64 * 1024;

function stripHtml(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractBodyText(cfg: Config, manifest: Manifest): string {
  const candidates = ["data/doc.md", "data/slides.json", "data/dashboard.json", "data/design.json", "data/design-system.json", "index.html"];
  const parts: string[] = [];
  let remaining = MAX_BODY_CHARS;
  for (const path of candidates) {
    if (remaining <= 0) break;
    const entry = manifest[path];
    if (!entry || entry.size > 512 * 1024 || !hasBlob(cfg.dataDir, entry.sha)) continue;
    try {
      const raw = readFileSync(blobPath(cfg.dataDir, entry.sha), "utf8");
      const text = path.endsWith(".html") ? stripHtml(raw) : raw;
      const slice = text.slice(0, remaining);
      parts.push(slice);
      remaining -= slice.length;
    } catch {
      // Ignore unreadable/non-UTF-8 blobs during best-effort indexing.
    }
  }
  return parts.join("\n").trim();
}

function extractCommentsText(db: Database, artifactId: string): string {
  const rows = db
    .query(
      `SELECT c.text FROM comments c
       JOIN comment_threads t ON t.id = c.thread_id
       WHERE t.artifact_id = ?
       ORDER BY c.created_at DESC LIMIT 200`,
    )
    .all(artifactId) as { text: string }[];
  return rows.map((r) => r.text).join("\n").slice(0, MAX_COMMENTS_CHARS);
}

export function removeArtifactFromSearch(db: Database, artifactId: string): void {
  db.query("DELETE FROM artifact_fts WHERE artifact_id = ?").run(artifactId);
}

export function reindexArtifact(db: Database, cfg: Config, artifactId: string): void {
  const row = db
    .query("SELECT id, title, description, current_version, deleted_at FROM artifacts WHERE id = ?")
    .get(artifactId) as { id: string; title: string; description: string | null; current_version: number; deleted_at: string | null } | null;
  if (!row || row.deleted_at !== null) {
    removeArtifactFromSearch(db, artifactId);
    return;
  }
  const v = db
    .query("SELECT manifest FROM versions WHERE artifact_id = ? AND n = ?")
    .get(artifactId, row.current_version) as { manifest: string } | null;
  let body = "";
  if (v) {
    try {
      body = extractBodyText(cfg, JSON.parse(v.manifest) as Manifest);
    } catch {
      body = "";
    }
  }
  const comments = extractCommentsText(db, artifactId);
  db.transaction(() => {
    db.query("DELETE FROM artifact_fts WHERE artifact_id = ?").run(artifactId);
    db.query("INSERT INTO artifact_fts (artifact_id, title, description, body, comments) VALUES (?, ?, ?, ?, ?)").run(
      artifactId,
      row.title,
      row.description ?? "",
      body,
      comments,
    );
  }).immediate();
}

export function rebuildSearchIndex(db: Database, cfg: Config): number {
  const rows = db.query("SELECT id FROM artifacts WHERE deleted_at IS NULL").all() as { id: string }[];
  db.query("DELETE FROM artifact_fts").run();
  for (const r of rows) reindexArtifact(db, cfg, r.id);
  return rows.length;
}

// Converts a free-text user query into a safe FTS5 prefix query (never throws on punctuation).
export function toFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}_-]/gu, ""))
    .filter((t) => t.length > 0)
    .slice(0, 12);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(" AND ");
}

export function searchArtifactIds(db: Database, query: string): string[] | null {
  const fts = toFtsQuery(query);
  if (!fts) return null;
  try {
    const rows = db
      .query("SELECT artifact_id FROM artifact_fts WHERE artifact_fts MATCH ? ORDER BY rank")
      .all(fts) as { artifact_id: string }[];
    return rows.map((r) => r.artifact_id);
  } catch {
    return [];
  }
}
