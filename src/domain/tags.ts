// Domain: lightweight normalized tags on artifacts.
import type { Database } from "bun:sqlite";

export const MAX_TAGS_PER_ARTIFACT = 20;
export const MAX_TAG_LENGTH = 32;
const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class TagError extends Error {
  constructor(readonly code: "bad_request", message: string) {
    super(message);
    this.name = "TagError";
  }
}

export function normalizeTag(raw: unknown): string {
  if (typeof raw !== "string") throw new TagError("bad_request", "each tag must be a string");
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-");
  if (!TAG_RE.test(normalized)) {
    throw new TagError("bad_request", `tag "${raw.trim()}" must be 1-${MAX_TAG_LENGTH} lowercase letters, digits, hyphens, or underscores`);
  }
  return normalized;
}

export function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new TagError("bad_request", "tags must be an array of strings");
  const out = [...new Set(raw.map(normalizeTag))].sort();
  if (out.length > MAX_TAGS_PER_ARTIFACT) {
    throw new TagError("bad_request", `an artifact may have at most ${MAX_TAGS_PER_ARTIFACT} tags`);
  }
  return out;
}

export function listTagsForArtifact(db: Database, artifactId: string): string[] {
  const rows = db.query("SELECT tag FROM artifact_tags WHERE artifact_id = ? ORDER BY tag").all(artifactId) as { tag: string }[];
  return rows.map((r) => r.tag);
}

export function listTagsForArtifacts(db: Database, artifactIds: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (artifactIds.length === 0) return map;
  const rows = db
    .query(`SELECT artifact_id, tag FROM artifact_tags WHERE artifact_id IN (SELECT value FROM json_each(?)) ORDER BY tag`)
    .all(JSON.stringify(artifactIds)) as { artifact_id: string; tag: string }[];
  for (const r of rows) {
    const list = map.get(r.artifact_id);
    if (list) list.push(r.tag);
    else map.set(r.artifact_id, [r.tag]);
  }
  return map;
}

export function setArtifactTags(db: Database, artifactId: string, rawTags: unknown): string[] {
  const tags = normalizeTags(rawTags);
  db.transaction(() => {
    db.query("DELETE FROM artifact_tags WHERE artifact_id = ?").run(artifactId);
    const ins = db.query("INSERT INTO artifact_tags (artifact_id, tag) VALUES (?, ?)");
    for (const tag of tags) ins.run(artifactId, tag);
  }).immediate();
  return tags;
}

export function listAllTagsForIds(db: Database, artifactIds: string[]): { tag: string; count: number }[] {
  if (artifactIds.length === 0) return [];
  return db
    .query(
      `SELECT tag, count(*) AS count
       FROM artifact_tags
       WHERE artifact_id IN (SELECT value FROM json_each(?))
       GROUP BY tag
       ORDER BY count DESC, tag ASC`,
    )
    .all(JSON.stringify(artifactIds)) as { tag: string; count: number }[];
}
