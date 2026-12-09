// Domain: comment threads on an artifact, for one viewer. Every verb finds the viewer's level
// (ACTION_LEVELS: below comments.read the artifact does not exist for them), applies the rules on
// text, anchors, ceilings and who may delete, writes through store.ts in one transaction, and
// announces the change only after it commits. Views carry what the viewer may do as flags, so no
// caller decides that again. answers.ts (Send to Model) builds on the checks, writes and views exported
// here; it is imported from where it is, never re-exported here, since it imports this module.
import type { Database } from "bun:sqlite";
import { ACTION_LEVELS, actingUser, atLeast, levelFor, visibleIds, type Level } from "../access";
import { getArtifact, getVersion } from "../artifacts";
import { emitChange } from "../changes";
import { actor, type Viewer } from "../identity";
import { newId } from "../ids";
import { getPerson } from "../people";
import { enqueueWebhookEventInTx, notifyWebhooks } from "../webhooks";
import { bytes, checkedAnchor, holdsControl, invalid, type Anchor } from "./anchor";
import { CommentError } from "./errors";
import {
  countComments, countThreads, deleteComment, deleteThread, firstComments, insertComment, insertThread, isThreadFilter,
  nextThreadNumber, openThreadCounts, saveThreadState, threadById, threadByNumber, threadComments, threadRows,
  type AnswerMode, type AnswerState, type CommentRow, type CountedThreadRow, type ThreadRow, type ThreadState,
} from "./store";

export { CommentError, type CommentErrorCode } from "./errors";
export type { Anchor, Quote } from "./anchor";
export type { AnswerMode, AnswerState, ThreadFilter } from "./store";

// Mutable so tests can shorten them; nothing else writes them.
export const LIMITS = { textBytes: 4096, threads: 1000, comments: 200 };

// `for`: the person, the person an agent acts for, or the person who asked a model. `display`: a
// person's display name, else `name`; for an agent, its name and the person it acts for (authorOf).
export type Author = { kind: "person" | "agent" | "model"; name: string; for: string; display: string };
export type EditView = {
  file: string;
  fromVersion: number;
  toVersion: number | null;
  revertedToVersion: number | null;
  canRevert: boolean;
};
export type CommentView = {
  id: string; author: Author; text: string; at: string; canDelete: boolean;
  answer?: { state: AnswerState; mode?: "edit"; error?: string; canStop: boolean; canAskAgain: boolean; edit?: EditView };
};
export type ThreadView = {
  id: string; n: number; version: number; anchor: Anchor | null; at: string; updatedAt: string;
  resolved: { by: string; at: string } | null; waiting: boolean; count: number; canDelete: boolean; comments: CommentView[];
};

const NO_SUCH_ARTIFACT = "no such artifact";
const NO_SUCH_THREAD = "no such thread";
export const NO_SUCH_COMMENT = "no such comment";
const THREAD_NUMBER = /^[1-9][0-9]{0,14}$/;

export const nowIso = (): string => new Date().toISOString();

// A comment's text as stored: CRLF as LF, or CommentError("invalid") saying what is wrong with it.
export function checkedText(raw: unknown): string {
  if (typeof raw !== "string") invalid("a comment's text must be text");
  const text = raw.replace(/\r\n/g, "\n");
  if (text.trim() === "") invalid("a comment may not be empty");
  if (holdsControl(text, true)) invalid("a comment may not hold control characters other than newlines and tabs");
  if (bytes(text) > LIMITS.textBytes) invalid(`a comment may be at most ${LIMITS.textBytes} bytes as UTF-8`);
  return text;
}

// ---- who is asking ----

// Whether a viewer at `level` may see the artifact's comments at all; below it they do not exist for them.
export const mayReadComments = (level: Level | null): boolean => atLeast(level, ACTION_LEVELS["comments.read"]);

// `me` is the acting person (an agent's person), who counts as a thread's starter or a comment's author.
export type Ctx = { viewer: Viewer; me: string; moderator: boolean; canEdit: boolean };
type Need = "comments.read" | "comments.write";

// Null when `level` is not enough for `need`.
function contextAt(viewer: Viewer, level: Level | null, need: Need): Ctx | null {
  if (!atLeast(level, ACTION_LEVELS[need])) return null;
  return {
    viewer,
    me: actingUser(viewer),
    moderator: atLeast(level, ACTION_LEVELS["comments.moderate"]),
    canEdit: atLeast(level, ACTION_LEVELS["files.write"]),
  };
}

const contextIfAllowed = (db: Database, viewer: Viewer, artifactId: string, need: Need): Ctx | null =>
  contextAt(viewer, levelFor(db, viewer, artifactId), need);

// Below comments.read the artifact does not exist for the viewer, whatever they asked to do.
export function contextFor(db: Database, viewer: Viewer, artifactId: string, need: Need): Ctx {
  const level = levelFor(db, viewer, artifactId);
  if (!mayReadComments(level)) throw new CommentError("not_found", NO_SUCH_ARTIFACT);
  const ctx = contextAt(viewer, level, need);
  if (ctx === null) throw new CommentError("forbidden", `this needs ${ACTION_LEVELS[need]} access`);
  return ctx;
}

// ---- views ----

// A person's display name, else their name.
export const displayName = (db: Database, person: string): string => getPerson(db, person)?.displayName ?? person;

// How an author is shown everywhere (the panel, the command, the tools, the model's prompt). An agent's
// name is chosen by its person and may be anyone's, so it is never shown alone.
function shownAs(db: Database, row: CommentRow): string {
  if (row.kind === "person") return displayName(db, row.author);
  if (row.kind === "agent") return `${row.author} (agent of ${displayName(db, row.acting_for)})`;
  return row.author;
}

export function authorOf(db: Database, row: CommentRow): Author {
  return { kind: row.kind, name: row.author, for: row.acting_for, display: shownAs(db, row) };
}

// Stop: the person who asked, or a moderator. Ask again: the person who asked, signed in themself,
// since it runs on their model and keys; only an answer that stopped or failed. Why it failed: the
// person who asked alone.
export const mayStop = (ctx: Ctx, row: CommentRow): boolean => row.acting_for === ctx.me || ctx.moderator;
export const mayAskAgain = (viewer: Viewer, row: CommentRow): boolean => viewer.kind === "user" && viewer.name === row.acting_for;
export const askableAgain = (state: AnswerState): boolean => state === "failed" || state === "stopped";

function answerOf(ctx: Ctx, row: CommentRow, state: AnswerState, currentVersion: number | null): NonNullable<CommentView["answer"]> {
  const isEdit = row.mode === "edit";
  const edit: EditView | undefined = isEdit && row.edit_file !== null && row.edit_from_version !== null
    ? {
        file: row.edit_file,
        fromVersion: row.edit_from_version,
        toVersion: row.edit_to_version,
        revertedToVersion: row.reverted_to_version,
        canRevert: ctx.canEdit && row.edit_to_version !== null && row.reverted_to_version === null && currentVersion === row.edit_to_version,
      }
    : undefined;
  return {
    state,
    ...(isEdit ? { mode: "edit" as const } : {}),
    ...(row.error !== null && row.acting_for === ctx.me ? { error: row.error } : {}),
    canStop: state === "answering" && mayStop(ctx, row),
    canAskAgain: askableAgain(state) && mayAskAgain(ctx.viewer, row) && (!isEdit || ctx.canEdit),
    ...(edit !== undefined ? { edit } : {}),
  };
}

// The first comment goes only with its thread, so it is never deletable on its own.
function commentView(db: Database, ctx: Ctx, row: CommentRow, first: boolean, currentVersion: number | null): CommentView {
  return {
    id: row.id,
    author: authorOf(db, row),
    text: row.text,
    at: row.created_at,
    canDelete: !first && (row.acting_for === ctx.me || ctx.moderator),
    ...(row.state !== null ? { answer: answerOf(ctx, row, row.state, currentVersion) } : {}),
  };
}

export const storedAnchor = (row: ThreadRow): Anchor | null => (row.anchor === null ? null : (JSON.parse(row.anchor) as Anchor));

function threadView(ctx: Ctx, row: ThreadRow, count: number, comments: CommentView[]): ThreadView {
  return {
    id: row.id,
    n: row.n,
    version: row.version,
    anchor: storedAnchor(row),
    at: row.created_at,
    updatedAt: row.updated_at,
    resolved: row.resolved_at === null ? null : { by: row.resolved_by!, at: row.resolved_at },
    waiting: row.waiting === 1,
    count,
    canDelete: row.created_by === ctx.me || ctx.moderator,
    comments,
  };
}

// A thread with every comment, oldest first.
export function fullView(db: Database, ctx: Ctx, row: ThreadRow): ThreadView {
  const rows = threadComments(db, row.id);
  const currentVersion = getArtifact(db, row.artifact_id)?.currentVersion ?? null;
  return threadView(ctx, row, rows.length, rows.map((c, i) => commentView(db, ctx, c, i === 0, currentVersion)));
}

// Threads with their first comment only; `ctxOf` gives the viewer's context on each thread's artifact.
function summaries(db: Database, rows: CountedThreadRow[], ctxOf: (artifactId: string) => Ctx): ThreadView[] {
  const firsts = firstComments(db, rows.map((r) => r.id));
  const versions = new Map<string, number | null>();
  const currentOf = (artifactId: string) => {
    if (!versions.has(artifactId)) versions.set(artifactId, getArtifact(db, artifactId)?.currentVersion ?? null);
    return versions.get(artifactId)!;
  };
  return rows.map((r) => {
    const ctx = ctxOf(r.artifact_id);
    const first = firsts.get(r.id);
    return threadView(ctx, r, r.count, first === undefined ? [] : [commentView(db, ctx, first, true, currentOf(r.artifact_id))]);
  });
}

// ---- finding ----

// `ref` is a thread's id, or its number in decimal.
export function foundThread(db: Database, artifactId: string, ref: string): ThreadRow {
  const row = THREAD_NUMBER.test(ref) ? threadByNumber(db, artifactId, Number(ref)) : threadById(db, artifactId, ref);
  if (row === null) throw new CommentError("not_found", NO_SUCH_THREAD);
  return row;
}

const stateOf = (row: ThreadRow): ThreadState => ({
  updatedAt: row.updated_at, waiting: row.waiting === 1, resolvedBy: row.resolved_by, resolvedAt: row.resolved_at,
});

// What a new comment is stored as: the person, or the agent and the person it acts for.
function authorship(viewer: Viewer): Pick<CommentRow, "kind" | "author" | "acting_for"> {
  return { kind: viewer.kind === "user" ? "person" : "agent", author: viewer.name, acting_for: actingUser(viewer) };
}

export function checkedVersion(db: Database, artifactId: string, raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || getVersion(db, artifactId, raw) === null) {
    invalid("version must be the number of a version of this artifact");
  }
  return raw;
}

// What follows the comment: nothing, or the thread waits for an agent. A model is asked by
// answers.ts's sendToModel, which the routes call for "model" and "edit" instead.
function leavesForAgent(raw: unknown): boolean {
  if (raw !== undefined && raw !== "agent") invalid('then must be "agent", "model", "edit" or left out');
  return raw === "agent";
}

function optionalFlag(raw: unknown, field: string): boolean | undefined {
  if (raw !== undefined && typeof raw !== "boolean") invalid(`${field} must be true or false`);
  return raw;
}

export function announce(artifactId: string, threadId: string, gone = false): void {
  emitChange(artifactId, gone ? { type: "comments", thread: threadId, gone: true } : { type: "comments", thread: threadId });
}

// ---- reads ----

export function listThreads(db: Database, viewer: Viewer, artifactId: string, show: unknown): ThreadView[] {
  const ctx = contextFor(db, viewer, artifactId, "comments.read");
  if (!isThreadFilter(show)) invalid("show must be open, resolved, all or waiting");
  return summaries(db, threadRows(db, [artifactId], show), () => ctx);
}

export function readThread(db: Database, viewer: Viewer, artifactId: string, ref: string): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.read");
  return fullView(db, ctx, foundThread(db, artifactId, ref));
}

// Threads waiting for an agent on every artifact the viewer may comment on, oldest first.
export function waitingThreads(db: Database, viewer: Viewer): { artifact: { id: string; title: string }; thread: ThreadView }[] {
  const contexts = new Map<string, Ctx>();
  for (const id of visibleIds(db, viewer)) {
    const ctx = contextIfAllowed(db, viewer, id, "comments.write");
    if (ctx !== null) contexts.set(id, ctx);
  }
  const rows = threadRows(db, [...contexts.keys()], "waiting");
  const views = summaries(db, rows, (id) => contexts.get(id)!);
  return rows.map((r, i) => ({ artifact: { id: r.artifact_id, title: getArtifact(db, r.artifact_id)!.title }, thread: views[i]! }));
}

// Open threads per artifact, for those of `artifactIds` the viewer may read comments on; any other is left out.
export function openCounts(db: Database, viewer: Viewer, artifactIds: string[]): Map<string, number> {
  const allowed = artifactIds.filter((id) => contextIfAllowed(db, viewer, id, "comments.read") !== null);
  const counts = openThreadCounts(db, allowed);
  return new Map(allowed.map((id) => [id, counts.get(id) ?? 0]));
}

// ---- writes ----

export type NewThread = { text: string; anchor: Anchor | null; version: number };

// A new thread's first comment, anchor and version as stored, or CommentError("invalid").
export function checkedNewThread(db: Database, artifactId: string, input: { text: unknown; anchor?: unknown; version: unknown }): NewThread {
  return {
    text: checkedText(input.text),
    anchor: input.anchor === undefined || input.anchor === null ? null : checkedAnchor(input.anchor),
    version: checkedVersion(db, artifactId, input.version),
  };
}

// Stores a new thread and its first comment, inside the caller's transaction (startThread's, or
// sendToModel's, which adds the model's answer in the same one); returns the thread's id.
export function addThread(db: Database, ctx: Ctx, artifactId: string, t: NewThread, waiting: boolean, now: string): string {
  if (countThreads(db, artifactId) >= LIMITS.threads) {
    throw new CommentError("limit", `this artifact has ${LIMITS.threads} threads, the most it may hold; delete one to start another`);
  }
  const id = newId();
  insertThread(db, {
    id, artifact_id: artifactId, n: nextThreadNumber(db, artifactId), version: t.version, anchor: t.anchor === null ? null : JSON.stringify(t.anchor),
    created_by: ctx.me, created_at: now, updated_at: now, waiting: waiting ? 1 : 0,
  });
  insertComment(db, { id: newId(), thread_id: id, ...authorship(ctx.viewer), text: t.text, created_at: now });
  return id;
}

// Stores a reply, inside the caller's transaction (reply's, or sendToModel's); `adding` is how many
// comments the caller adds in all, the model's answer included, all of which must fit. A reply reopens
// a resolved thread. An agent's reply ends the waiting; a person's leaves it, unless either leaves the
// thread for an agent again.
export function addReply(db: Database, ctx: Ctx, artifactId: string, ref: string, text: string, forAgent: boolean, now: string, adding = 1): ThreadRow {
  const t = foundThread(db, artifactId, ref);
  if (countComments(db, t.id) + adding > LIMITS.comments) {
    throw new CommentError("limit", `this thread has ${LIMITS.comments} comments, the most it may hold; start another thread`);
  }
  insertComment(db, { id: newId(), thread_id: t.id, ...authorship(ctx.viewer), text, created_at: now });
  const waiting = forAgent || (ctx.viewer.kind !== "agent" && t.waiting === 1);
  saveThreadState(db, t.id, { updatedAt: now, waiting, resolvedBy: null, resolvedAt: null });
  return t;
}

// Builds the comment webhook payload for a newly added comment inside the current transaction.
export function enqueueCommentCreatedInTx(
  db: Database,
  publicAppOrigin: string | undefined,
  artifactId: string,
  thread: ThreadRow,
  comment: CommentRow,
  waiting: boolean,
  emitWaiting: boolean,
  now: string,
): number {
  if (publicAppOrigin === undefined) return 0;
  const art = getArtifact(db, artifactId);
  const data: Record<string, unknown> = {
    artifactId,
    artifactTitle: art?.title ?? "",
    threadId: thread.id,
    threadNumber: thread.n,
    commentId: comment.id,
    version: thread.version,
    author: authorOf(db, comment),
    text: comment.text,
    waiting,
    anchor: storedAnchor(thread),
    url: `${publicAppOrigin}/a/${artifactId}#comment-${thread.n}`,
  };
  let queued = enqueueWebhookEventInTx(db, publicAppOrigin, "comment.created", data, now);
  if (emitWaiting) queued += enqueueWebhookEventInTx(db, publicAppOrigin, "comment.waiting", data, now);
  return queued;
}

export function startThread(
  db: Database, viewer: Viewer, artifactId: string, input: { text: unknown; anchor?: unknown; version: unknown; then?: unknown },
  publicAppOrigin?: string,
): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const t = checkedNewThread(db, artifactId, input);
  const waiting = leavesForAgent(input.then);
  let queued = 0;
  const id = db.transaction(() => {
    const now = nowIso();
    const tid = addThread(db, ctx, artifactId, t, waiting, now);
    const thread = threadById(db, artifactId, tid)!;
    const comment = threadComments(db, tid)[0]!;
    queued = enqueueCommentCreatedInTx(db, publicAppOrigin, artifactId, thread, comment, waiting, waiting, now);
    return tid;
  }).immediate();
  announce(artifactId, id);
  if (queued > 0) notifyWebhooks();
  return fullView(db, ctx, threadById(db, artifactId, id)!);
}

export function reply(
  db: Database, viewer: Viewer, artifactId: string, ref: string, input: { text: unknown; then?: unknown },
  publicAppOrigin?: string,
): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const text = checkedText(input.text);
  const forAgent = leavesForAgent(input.then);
  let queued = 0;
  const row = db.transaction(() => {
    const now = nowIso();
    const before = addReply(db, ctx, artifactId, ref, text, forAgent, now);
    const after = threadById(db, artifactId, before.id)!;
    const comments = threadComments(db, before.id);
    const latest = comments[comments.length - 1]!;
    const nowWaiting = after.waiting === 1;
    const emitWaiting = forAgent || (before.waiting === 0 && nowWaiting);
    queued = enqueueCommentCreatedInTx(db, publicAppOrigin, artifactId, after, latest, nowWaiting, emitWaiting, now);
    return before;
  }).immediate();
  announce(artifactId, row.id);
  if (queued > 0) notifyWebhooks();
  return fullView(db, ctx, threadById(db, artifactId, row.id)!);
}

// `resolved: true` records who (actor: an agent by its own name) and when; false clears both. A resolved
// thread waits for no one: resolving ends the waiting, reopening does not bring it back, and asking a
// thread that is (or is being) resolved to wait is refused, so the request never silently does nothing.
export function changeThread(
  db: Database, viewer: Viewer, artifactId: string, ref: string, change: { resolved?: unknown; waiting?: unknown },
  publicAppOrigin?: string,
): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const resolved = optionalFlag(change.resolved, "resolved");
  const waiting = optionalFlag(change.waiting, "waiting");
  if (resolved === undefined && waiting === undefined) invalid("say what to change: resolved, waiting or both");
  const now = nowIso();
  let queued = 0;
  const row = db.transaction(() => {
    const t = foundThread(db, artifactId, ref);
    const wasResolved = t.resolved_at !== null;
    const wasWaiting = t.waiting === 1;
    const next: ThreadState = { ...stateOf(t), updatedAt: now };
    if (waiting !== undefined) next.waiting = waiting;
    if (resolved !== undefined) {
      next.resolvedBy = resolved ? actor(viewer) : null;
      next.resolvedAt = resolved ? now : null;
    }
    if (next.resolvedAt !== null) {
      if (waiting === true) invalid("a resolved thread cannot wait for an agent; reopen it first");
      next.waiting = false;
    }
    saveThreadState(db, t.id, next);
    if (publicAppOrigin !== undefined) {
      const art = getArtifact(db, artifactId);
      const base = {
        artifactId,
        artifactTitle: art?.title ?? "",
        threadId: t.id,
        threadNumber: t.n,
        by: actor(viewer),
        url: `${publicAppOrigin}/a/${artifactId}#comment-${t.n}`,
      };
      if (!wasResolved && next.resolvedAt !== null) {
        queued += enqueueWebhookEventInTx(db, publicAppOrigin, "comment.resolved", base, now);
      } else if (wasResolved && next.resolvedAt === null) {
        queued += enqueueWebhookEventInTx(db, publicAppOrigin, "comment.reopened", base, now);
      }
      if (!wasWaiting && next.waiting) {
        const comments = threadComments(db, t.id);
        const latest = comments[comments.length - 1];
        queued += enqueueWebhookEventInTx(db, publicAppOrigin, "comment.waiting", {
          ...base,
          commentId: latest?.id ?? null,
          version: t.version,
          author: latest ? authorOf(db, latest) : null,
          text: latest?.text ?? "",
          waiting: true,
          anchor: storedAnchor(t),
        }, now);
      }
    }
    return t;
  }).immediate();
  announce(artifactId, row.id);
  if (queued > 0) notifyWebhooks();
  return fullView(db, ctx, threadById(db, artifactId, row.id)!);
}

// By its starter or a moderator; its comments go with it.
export function removeThread(db: Database, viewer: Viewer, artifactId: string, ref: string): void {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const row = db.transaction(() => {
    const t = foundThread(db, artifactId, ref);
    if (t.created_by !== ctx.me && !ctx.moderator) throw new CommentError("forbidden", "only the person who started a thread, or an admin, may delete it");
    deleteThread(db, t.id);
    return t;
  }).immediate();
  announce(artifactId, row.id, true);
}

// By its author (for a model's answer, the person who asked) or a moderator; never the first comment.
export function removeComment(db: Database, viewer: Viewer, artifactId: string, ref: string, commentId: string): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const row = db.transaction(() => {
    const t = foundThread(db, artifactId, ref);
    const comments = threadComments(db, t.id);
    const index = comments.findIndex((c) => c.id === commentId);
    if (index === -1) throw new CommentError("not_found", NO_SUCH_COMMENT);
    if (index === 0) invalid("this is the comment that starts the thread; delete the thread instead");
    if (comments[index]!.acting_for !== ctx.me && !ctx.moderator) {
      throw new CommentError("forbidden", "only the comment's author, or an admin, may delete it");
    }
    deleteComment(db, commentId);
    saveThreadState(db, t.id, { ...stateOf(t), updatedAt: nowIso() });
    return t;
  }).immediate();
  announce(artifactId, row.id);
  return fullView(db, ctx, threadById(db, artifactId, row.id)!);
}
