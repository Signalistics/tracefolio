// Domain rule: a user's pinned artifacts. Owns the pins table. Pins belong to the user name, so an
// agent's pins are those of the user it acts for.
import type { Database } from "bun:sqlite";

export function pin(db: Database, user: string, artifactId: string): void {
  db.query("INSERT OR IGNORE INTO pins (user, artifact_id) VALUES (?, ?)").run(user, artifactId);
}

export function unpin(db: Database, user: string, artifactId: string): void {
  db.query("DELETE FROM pins WHERE user = ? AND artifact_id = ?").run(user, artifactId);
}

export function pinnedIds(db: Database, user: string): string[] {
  return (db.query("SELECT artifact_id FROM pins WHERE user = ?").all(user) as { artifact_id: string }[]).map((r) => r.artifact_id);
}

export function isPinned(db: Database, user: string, artifactId: string): boolean {
  return db.query("SELECT 1 FROM pins WHERE user = ? AND artifact_id = ?").get(user, artifactId) !== null;
}
