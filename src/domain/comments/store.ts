// Persistence: the comments tables (comment_threads, comments, comment_counters). Plain SQL in, plain
// rows out; who may do what, the limits and the events are index.ts's. Callers that make several
// writes wrap them in their own transaction.
import type { Database } from "bun:sqlite";

export type AnswerState = "answering" | "done" | "stopped" | "cut" | "failed";
export type AnswerMode = "answer" | "edit";
export type ThreadRow = {
  id: string; artifact_id: string; n: number; version: number; anchor: string | null; created_by: string;
  created_at: string; updated_at: string; resolved_by: string | null; resolved_at: string | null; waiting: number;
};
export type CountedThreadRow = ThreadRow & { count: number };
export type CommentRow = {
  id: string; thread_id: string; seq: number; kind: "person" | "agent" | "model"; author: string; acting_for: string;
  text: string; created_at: string; state: AnswerState | null; error: string | null;
  mode: AnswerMode | null; edit_file: string | null; edit_from_version: number | null;
  edit_to_version: number | null; reverted_to_version: number | null;
};
export type ThreadFilter = "open" | "resolved" | "all" | "waiting";
export type ThreadState = { updatedAt: string; waiting: boolean; resolvedBy: string | null; resolvedAt: string | null };

// A waiting thread is one an agent should answer; index.ts never leaves a resolved one waiting.
const FILTERS: Record<ThreadFilter, string> = {
  open: "t.resolved_at IS NULL",
  resolved: "t.resolved_at IS NOT NULL",
  all: "1",
  waiting: "t.waiting = 1",
};

export function isThreadFilter(raw: unknown): raw is ThreadFilter {
  return typeof raw === "string" && Object.hasOwn(FILTERS, raw);
}

// The threads of these artifacts that pass the filter, with how many comments each has, oldest first.
export function threadRows(db: Database, artifactIds: string[], filter: ThreadFilter): CountedThreadRow[] {
  return db
    .query(
      `SELECT t.*, (SELECT COUNT(*) FROM comments c WHERE c.thread_id = t.id) AS count FROM comment_threads t
       WHERE t.artifact_id IN (SELECT value FROM json_each(?)) AND ${FILTERS[filter]} ORDER BY t.created_at, t.n`,
    )
    .all(JSON.stringify(artifactIds)) as CountedThreadRow[];
}

export function threadById(db: Database, artifactId: string, id: string): ThreadRow | null {
  return db.query("SELECT * FROM comment_threads WHERE artifact_id = ? AND id = ?").get(artifactId, id) as ThreadRow | null;
}

export function threadByNumber(db: Database, artifactId: string, n: number): ThreadRow | null {
  return db.query("SELECT * FROM comment_threads WHERE artifact_id = ? AND n = ?").get(artifactId, n) as ThreadRow | null;
}

// Each thread's first comment, by thread id.
export function firstComments(db: Database, threadIds: string[]): Map<string, CommentRow> {
  const rows = db
    .query(
      `SELECT c.* FROM comments c WHERE c.thread_id IN (SELECT value FROM json_each(?))
       AND c.seq = (SELECT MIN(seq) FROM comments WHERE thread_id = c.thread_id)`,
    )
    .all(JSON.stringify(threadIds)) as CommentRow[];
  return new Map(rows.map((r) => [r.thread_id, r]));
}

// Oldest first.
export function threadComments(db: Database, threadId: string): CommentRow[] {
  return db.query("SELECT * FROM comments WHERE thread_id = ? ORDER BY seq").all(threadId) as CommentRow[];
}

export function countThreads(db: Database, artifactId: string): number {
  return (db.query("SELECT COUNT(*) AS n FROM comment_threads WHERE artifact_id = ?").get(artifactId) as { n: number }).n;
}

export function countComments(db: Database, threadId: string): number {
  return (db.query("SELECT COUNT(*) AS n FROM comments WHERE thread_id = ?").get(threadId) as { n: number }).n;
}

// How many open threads each of these artifacts has; an artifact with none is not in the map.
export function openThreadCounts(db: Database, artifactIds: string[]): Map<string, number> {
  const rows = db
    .query(
      `SELECT artifact_id, COUNT(*) AS n FROM comment_threads
       WHERE artifact_id IN (SELECT value FROM json_each(?)) AND resolved_at IS NULL GROUP BY artifact_id`,
    )
    .all(JSON.stringify(artifactIds)) as { artifact_id: string; n: number }[];
  return new Map(rows.map((r) => [r.artifact_id, r.n]));
}

// The artifact's next thread number: one past the last ever given, deleted threads included.
export function nextThreadNumber(db: Database, artifactId: string): number {
  const row = db
    .query(
      `INSERT INTO comment_counters (artifact_id, last_n) VALUES (?, 1)
       ON CONFLICT (artifact_id) DO UPDATE SET last_n = last_n + 1 RETURNING last_n`,
    )
    .get(artifactId) as { last_n: number };
  return row.last_n;
}

export function insertThread(db: Database, row: Omit<ThreadRow, "resolved_by" | "resolved_at">): void {
  db.query(
    `INSERT INTO comment_threads (id, artifact_id, n, version, anchor, created_by, created_at, updated_at, waiting)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.artifact_id, row.n, row.version, row.anchor, row.created_by, row.created_at, row.updated_at, row.waiting);
}

// Adds a comment after the thread's last one.
export function insertComment(db: Database, row: Pick<CommentRow, "id" | "thread_id" | "kind" | "author" | "acting_for" | "text" | "created_at">): void {
  db.query(
    `INSERT INTO comments (id, thread_id, seq, kind, author, acting_for, text, created_at)
     VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM comments WHERE thread_id = ?), ?, ?, ?, ?, ?)`,
  ).run(row.id, row.thread_id, row.thread_id, row.kind, row.author, row.acting_for, row.text, row.created_at);
}

export function saveThreadState(db: Database, id: string, s: ThreadState): void {
  db.query("UPDATE comment_threads SET updated_at = ?, waiting = ?, resolved_by = ?, resolved_at = ? WHERE id = ?")
    .run(s.updatedAt, s.waiting ? 1 : 0, s.resolvedBy, s.resolvedAt, id);
}

export function deleteThread(db: Database, id: string): void {
  db.query("DELETE FROM comment_threads WHERE id = ?").run(id);
}

export function deleteComment(db: Database, id: string): void {
  db.query("DELETE FROM comments WHERE id = ?").run(id);
}

// ---- a model's answers ----

export function commentById(db: Database, threadId: string, id: string): CommentRow | null {
  return db.query("SELECT * FROM comments WHERE thread_id = ? AND id = ?").get(threadId, id) as CommentRow | null;
}

export function answerExists(db: Database, id: string): boolean {
  return db.query("SELECT 1 FROM comments WHERE id = ?").get(id) !== null;
}

export function countAnsweringInThread(db: Database, threadId: string): number {
  return (db.query("SELECT COUNT(*) AS n FROM comments WHERE thread_id = ? AND state = 'answering'").get(threadId) as { n: number }).n;
}

// Every running answer the person asked for, on any artifact.
export function countAnsweringFor(db: Database, person: string): number {
  return (db.query("SELECT COUNT(*) AS n FROM comments WHERE acting_for = ? AND state = 'answering'").get(person) as { n: number }).n;
}

// Running model edits on this artifact (at most one at a time, so edits never race on baseVersion).
export function countEditingInArtifact(db: Database, artifactId: string): number {
  return (
    db
      .query(
        `SELECT COUNT(*) AS n FROM comments c JOIN comment_threads t ON t.id = c.thread_id
         WHERE t.artifact_id = ? AND c.state = 'answering' AND c.mode = 'edit'`,
      )
      .get(artifactId) as { n: number }
  ).n;
}

// Adds the model's empty answer after the thread's last comment.
export function insertAnswer(
  db: Database,
  row: Pick<CommentRow, "id" | "thread_id" | "author" | "acting_for" | "created_at"> & {
    mode?: AnswerMode; edit_file?: string | null; edit_from_version?: number | null;
  },
): void {
  db.query(
    `INSERT INTO comments (id, thread_id, seq, kind, author, acting_for, text, created_at, state, mode, edit_file, edit_from_version)
     VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM comments WHERE thread_id = ?), 'model', ?, ?, '', ?, 'answering', ?, ?, ?)`,
  ).run(
    row.id, row.thread_id, row.thread_id, row.author, row.acting_for, row.created_at,
    row.mode ?? "answer", row.edit_file ?? null, row.edit_from_version ?? null,
  );
}

// The same answer, asked again: empty, running, its author the model it is now asked of. For an edit,
// also refreshes the target file and starting version and clears any prior publish/revert markers.
export function restartAnswer(db: Database, id: string, author: string, edit?: { file: string; fromVersion: number }): void {
  if (edit !== undefined) {
    db.query(
      `UPDATE comments SET text = '', state = 'answering', error = NULL, author = ?,
       edit_file = ?, edit_from_version = ?, edit_to_version = NULL, reverted_to_version = NULL WHERE id = ?`,
    ).run(author, edit.file, edit.fromVersion, id);
    return;
  }
  db.query("UPDATE comments SET text = '', state = 'answering', error = NULL, author = ? WHERE id = ?").run(author, id);
}

// The text so far of a running answer. False when there is none to write to: it ended, or it is gone.
export function saveAnswerText(db: Database, id: string, text: string): boolean {
  return db.query("UPDATE comments SET text = ? WHERE id = ? AND state = 'answering'").run(text, id).changes > 0;
}

// How a running answer ended, with its text (and, for a published edit, the version it created). False
// when there is none to write to: it ended, or it is gone.
export function endAnswer(
  db: Database, id: string, state: Exclude<AnswerState, "answering">, text: string, error: string | null, editToVersion: number | null = null,
): boolean {
  return db
    .query("UPDATE comments SET state = ?, text = ?, error = ?, edit_to_version = ? WHERE id = ? AND state = 'answering'")
    .run(state, text, error, editToVersion, id).changes > 0;
}

// Marks a published edit as reverted by `revertedToVersion`. False if already reverted or gone.
export function markReverted(db: Database, id: string, revertedToVersion: number): boolean {
  return db
    .query("UPDATE comments SET reverted_to_version = ? WHERE id = ? AND edit_to_version IS NOT NULL AND reverted_to_version IS NULL")
    .run(revertedToVersion, id).changes > 0;
}

// A thread changed by its answer (an answer ended, or was asked again): its updated_at moves.
export function touchThread(db: Database, id: string, at: string): void {
  db.query("UPDATE comment_threads SET updated_at = ? WHERE id = ?").run(at, id);
}

// Every thread with an answer still running: its updated_at moves (before failAnswering ends them).
export function touchAnsweringThreads(db: Database, at: string): void {
  db.query("UPDATE comment_threads SET updated_at = ? WHERE id IN (SELECT thread_id FROM comments WHERE state = 'answering')").run(at);
}

// Every answer still running fails with `reason`, its text kept; returns how many.
export function failAnswering(db: Database, reason: string): number {
  return db.query("UPDATE comments SET state = 'failed', error = ? WHERE state = 'answering'").run(reason).changes;
}
