// Domain: comment threads on an artifact, for one viewer. Every verb finds the viewer's level
// (ACTION_LEVELS: below comments.read the artifact does not exist for them), applies the rules on
// text, anchors, ceilings and who may delete, writes through store.ts in one transaction, and
// announces the change only after it commits. Views carry what the viewer may do as flags, so no
// caller decides that again.
import type { Database } from "bun:sqlite";
import { ACTION_LEVELS, actingUser, atLeast, levelFor, visibleIds, type Level } from "../access";
import { getArtifact, getVersion } from "../artifacts";
import { emitChange } from "../changes";
import { actor, type Viewer } from "../identity";
import { newId } from "../ids";
import { getPerson } from "../people";
import { bytes, checkedAnchor, invalid, type Anchor } from "./anchor";
import { CommentError } from "./errors";
import {
  countComments, countThreads, deleteComment, deleteThread, firstComments, insertComment, insertThread, isThreadFilter,
  nextThreadNumber, openThreadCounts, saveThreadState, threadById, threadByNumber, threadComments, threadRows,
  type AnswerState, type CommentRow, type CountedThreadRow, type ThreadFilter, type ThreadRow, type ThreadState,
} from "./store";

export { CommentError, type CommentErrorCode } from "./errors";
export type { Anchor, Quote } from "./anchor";
export type { AnswerState, ThreadFilter } from "./store";

// Mutable so tests can shorten them; nothing else writes them.
export const LIMITS = { textBytes: 4096, threads: 1000, comments: 200 };

// `for`: the person, the person an agent acts for, or the person who asked a model. `display`: a
// person's display name, else `name`.
export type Author = { kind: "person" | "agent" | "model"; name: string; for: string; display: string };
export type CommentView = {
  id: string; author: Author; text: string; at: string; canDelete: boolean;
  answer?: { state: AnswerState; error?: string; canStop: boolean; canAskAgain: boolean };
};
export type ThreadView = {
  id: string; n: number; version: number; anchor: Anchor | null; at: string; updatedAt: string;
  resolved: { by: string; at: string } | null; waiting: boolean; count: number; canDelete: boolean; comments: CommentView[];
};

const NO_SUCH_ARTIFACT = "no such artifact";
const NO_SUCH_THREAD = "no such thread";
// C0 and C1 controls and DEL, less the newline and the tab.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const THREAD_NUMBER = /^[1-9][0-9]{0,14}$/;

const nowIso = (): string => new Date().toISOString();

// A comment's text as stored: CRLF as LF, or CommentError("invalid") saying what is wrong with it.
export function checkedText(raw: unknown): string {
  if (typeof raw !== "string") invalid("a comment's text must be text");
  const text = raw.replace(/\r\n/g, "\n");
  if (text.trim() === "") invalid("a comment may not be empty");
  if (CONTROL.test(text)) invalid("a comment may not hold control characters other than newlines and tabs");
  if (bytes(text) > LIMITS.textBytes) invalid(`a comment may be at most ${LIMITS.textBytes} bytes as UTF-8`);
  return text;
}

// ---- who is asking ----

// Whether a viewer at `level` may see the artifact's comments at all; below it they do not exist for them.
export const mayReadComments = (level: Level | null): boolean => atLeast(level, ACTION_LEVELS["comments.read"]);

// `me` is the acting person (an agent's person), who counts as a thread's starter or a comment's author.
type Ctx = { viewer: Viewer; me: string; moderator: boolean };
type Need = "comments.read" | "comments.write";

// Null when `level` is not enough for `need`.
function contextAt(viewer: Viewer, level: Level | null, need: Need): Ctx | null {
  if (!atLeast(level, ACTION_LEVELS[need])) return null;
  return { viewer, me: actingUser(viewer), moderator: atLeast(level, ACTION_LEVELS["comments.moderate"]) };
}

const contextIfAllowed = (db: Database, viewer: Viewer, artifactId: string, need: Need): Ctx | null =>
  contextAt(viewer, levelFor(db, viewer, artifactId), need);

// Below comments.read the artifact does not exist for the viewer, whatever they asked to do.
function contextFor(db: Database, viewer: Viewer, artifactId: string, need: Need): Ctx {
  const level = levelFor(db, viewer, artifactId);
  if (!mayReadComments(level)) throw new CommentError("not_found", NO_SUCH_ARTIFACT);
  const ctx = contextAt(viewer, level, need);
  if (ctx === null) throw new CommentError("forbidden", `this needs ${ACTION_LEVELS[need]} access`);
  return ctx;
}

// ---- views ----

function authorOf(db: Database, row: CommentRow): Author {
  const display = row.kind === "person" ? (getPerson(db, row.author)?.displayName ?? row.author) : row.author;
  return { kind: row.kind, name: row.author, for: row.acting_for, display };
}

// Stop: the person who asked, or a moderator. Ask again: the person who asked, signed in themself,
// since it runs on their model and keys. Why it failed: the person who asked alone.
function answerOf(ctx: Ctx, row: CommentRow, state: AnswerState): NonNullable<CommentView["answer"]> {
  const asker = row.acting_for === ctx.me;
  return {
    state,
    ...(row.error !== null && asker ? { error: row.error } : {}),
    canStop: state === "answering" && (asker || ctx.moderator),
    canAskAgain: (state === "failed" || state === "stopped") && ctx.viewer.kind === "user" && ctx.viewer.name === row.acting_for,
  };
}

// The first comment goes only with its thread, so it is never deletable on its own.
function commentView(db: Database, ctx: Ctx, row: CommentRow, first: boolean): CommentView {
  return {
    id: row.id,
    author: authorOf(db, row),
    text: row.text,
    at: row.created_at,
    canDelete: !first && (row.acting_for === ctx.me || ctx.moderator),
    ...(row.state !== null ? { answer: answerOf(ctx, row, row.state) } : {}),
  };
}

function threadView(ctx: Ctx, row: ThreadRow, count: number, comments: CommentView[]): ThreadView {
  return {
    id: row.id,
    n: row.n,
    version: row.version,
    anchor: row.anchor === null ? null : (JSON.parse(row.anchor) as Anchor),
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
function fullView(db: Database, ctx: Ctx, row: ThreadRow): ThreadView {
  const rows = threadComments(db, row.id);
  return threadView(ctx, row, rows.length, rows.map((c, i) => commentView(db, ctx, c, i === 0)));
}

// Threads with their first comment only; `ctxOf` gives the viewer's context on each thread's artifact.
function summaries(db: Database, rows: CountedThreadRow[], ctxOf: (artifactId: string) => Ctx): ThreadView[] {
  const firsts = firstComments(db, rows.map((r) => r.id));
  return rows.map((r) => {
    const ctx = ctxOf(r.artifact_id);
    const first = firsts.get(r.id);
    return threadView(ctx, r, r.count, first === undefined ? [] : [commentView(db, ctx, first, true)]);
  });
}

// ---- finding ----

// `ref` is a thread's id, or its number in decimal.
function foundThread(db: Database, artifactId: string, ref: string): ThreadRow {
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

function checkedVersion(db: Database, artifactId: string, raw: unknown): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || getVersion(db, artifactId, raw) === null) {
    invalid("version must be the number of a version of this artifact");
  }
  return raw;
}

// What follows the comment: nothing, or the thread waits for an agent. A model is asked elsewhere.
function leavesForAgent(raw: unknown): boolean {
  if (raw !== undefined && raw !== "agent") invalid('then must be "agent" or left out');
  return raw === "agent";
}

function optionalFlag(raw: unknown, field: string): boolean | undefined {
  if (raw !== undefined && typeof raw !== "boolean") invalid(`${field} must be true or false`);
  return raw;
}

function announce(artifactId: string, threadId: string, gone = false): void {
  emitChange(artifactId, gone ? { type: "comments", thread: threadId, gone: true } : { type: "comments", thread: threadId });
}

// ---- reads ----

export function listThreads(db: Database, viewer: Viewer, artifactId: string, show: ThreadFilter): ThreadView[] {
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

export function startThread(
  db: Database, viewer: Viewer, artifactId: string, input: { text: unknown; anchor?: unknown; version: unknown; then?: unknown },
): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const text = checkedText(input.text);
  const anchor = input.anchor === undefined || input.anchor === null ? null : checkedAnchor(input.anchor);
  const version = checkedVersion(db, artifactId, input.version);
  const waiting = leavesForAgent(input.then);
  const id = newId();
  const now = nowIso();
  db.transaction(() => {
    if (countThreads(db, artifactId) >= LIMITS.threads) {
      throw new CommentError("limit", `this artifact has ${LIMITS.threads} threads, the most it may hold; delete one to start another`);
    }
    insertThread(db, {
      id, artifact_id: artifactId, n: nextThreadNumber(db, artifactId), version, anchor: anchor === null ? null : JSON.stringify(anchor),
      created_by: ctx.me, created_at: now, updated_at: now, waiting: waiting ? 1 : 0,
    });
    insertComment(db, { id: newId(), thread_id: id, ...authorship(viewer), text, created_at: now });
  }).immediate();
  announce(artifactId, id);
  return fullView(db, ctx, threadById(db, artifactId, id)!);
}

// A reply reopens a resolved thread. An agent's reply ends the waiting; a person's leaves it, unless
// either leaves the thread for an agent again.
export function reply(db: Database, viewer: Viewer, artifactId: string, ref: string, input: { text: unknown; then?: unknown }): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const text = checkedText(input.text);
  const forAgent = leavesForAgent(input.then);
  const now = nowIso();
  const row = db.transaction(() => {
    const t = foundThread(db, artifactId, ref);
    if (countComments(db, t.id) >= LIMITS.comments) {
      throw new CommentError("limit", `this thread has ${LIMITS.comments} comments, the most it may hold; start another thread`);
    }
    insertComment(db, { id: newId(), thread_id: t.id, ...authorship(viewer), text, created_at: now });
    const waiting = forAgent || (viewer.kind !== "agent" && t.waiting === 1);
    saveThreadState(db, t.id, { updatedAt: now, waiting, resolvedBy: null, resolvedAt: null });
    return t;
  }).immediate();
  announce(artifactId, row.id);
  return fullView(db, ctx, threadById(db, artifactId, row.id)!);
}

// `resolved: true` records who (actor: an agent by its own name) and when; false clears both. A resolved
// thread waits for no one: resolving ends the waiting, reopening does not bring it back, and asking a
// thread that is (or is being) resolved to wait is refused, so the request never silently does nothing.
export function changeThread(
  db: Database, viewer: Viewer, artifactId: string, ref: string, change: { resolved?: unknown; waiting?: unknown },
): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const resolved = optionalFlag(change.resolved, "resolved");
  const waiting = optionalFlag(change.waiting, "waiting");
  if (resolved === undefined && waiting === undefined) invalid("say what to change: resolved, waiting or both");
  const now = nowIso();
  const row = db.transaction(() => {
    const t = foundThread(db, artifactId, ref);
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
    return t;
  }).immediate();
  announce(artifactId, row.id);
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
    if (index === -1) throw new CommentError("not_found", "no such comment");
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
