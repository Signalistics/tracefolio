// Domain: Send to Model. A person sends a comment to their current model, which answers as the next
// comment in the thread, streamed to everyone looking, and changes nothing else. Owns the answer job:
// one transaction checks the rights and limits, decides the model (its label is the answer's author,
// and it is the one the job asks) and stores the person's comment with the empty answer; then the job runs unawaited, saving the text
// and announcing it in pieces, and ends by saving how the answer ended. Running jobs are held here in
// memory; the database says which answers are running, so the limits are counted there.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { ACTION_LEVELS, atLeast, levelFor } from "../access";
import { getArtifact, getVersion, type Manifest } from "../artifacts";
import { isDisabled } from "../accounts";
import { emitChange, onChange, onPersonChange } from "../changes";
import { withCurrentGroups, type Viewer } from "../identity";
import { newId } from "../ids";
import { ask } from "../models/ask";
import { ModelError } from "../models/errors";
import { formatChoice, resolve, type ModelChoice } from "../models/roles";
import { blobPath } from "../../store/blobs";
import { isPageType } from "../mediatype";
import { INDEX_FILE } from "../paths";
import { bytes, invalid, stripControls, type Anchor } from "./anchor";
import { CommentError } from "./errors";
import {
  NO_SUCH_COMMENT, addReply, addThread, announce, askableAgain, authorOf, checkedNewThread, checkedText, checkedVersion, contextFor,
  displayName, foundThread, fullView, mayAskAgain, mayStop, nowIso, storedAnchor, type ThreadView,
} from "./index";
import { answerMessages, PAGE_BYTES } from "./prompt";
import {
  answerExists, commentById, countAnsweringFor, countAnsweringInThread, endAnswer, failAnswering, insertAnswer, restartAnswer,
  saveAnswerText, threadById, threadComments, touchAnsweringThreads, touchThread, type AnswerState, type CommentRow,
} from "./store";

// Mutable so tests can shorten them; nothing else writes them. perPerson: answers running at once for
// one person. answerBytes: where an answer is cut, as UTF-8. pieceMs: the least time between two text
// events for one answer.
export const ANSWERS = { perPerson: 3, answerBytes: 65_536, pieceMs: 100 };

export const RESTART_REASON = "the server restarted before the answer finished";
// Stored when the job itself went wrong (a bug, logged); the provider's own failures say what they were.
const SERVER_FAULT = "the answer failed because of a fault on this server";

// What an answer's job reads of the settings: the key secret, where the files are, how groups are known.
export type AnswerConfig = Pick<Config, "modelSecret" | "dataDir" | "auth">;

type Ending = { state: Exclude<AnswerState, "answering">; error: string | null } | "gone";

type Job = {
  db: Database;
  cfg: AnswerConfig;
  viewer: Viewer; // the person who asked, signed in themself
  artifactId: string;
  threadId: string;
  commentId: string;
  version: number; // whose source the model is shown
  choice: ModelChoice; // the model asked, as the answer's author names it
  controller: AbortController; // aborting it drops the request to the provider
  text: string; // the answer so far, cut at the limit
  bytes: number;
  sent: number; // characters of `text` already announced
  sentAt: number; // when the last text event went out
  timer: ReturnType<typeof setTimeout> | null;
  ended: boolean;
  unsubscribe: () => void;
  settled: Promise<void>;
};

const running = new Set<Job>();
// Databases whose server is stopping (stopAnswers ran): an answer started on one fails at once. Per
// database, never process-wide: tests run many servers in one process.
const closing = new WeakSet<Database>();

// ---- the job ----

const jobOf = (commentId: string): Job | undefined => [...running].find((j) => j.commentId === commentId && !j.ended);

// Saves how a running answer ended, with its text, and moves its thread's updated_at; then announces
// it. Nothing is written or announced when there is no running answer: it ended already, or it is gone.
function saveEnding(db: Database, artifactId: string, threadId: string, commentId: string, ending: Exclude<Ending, "gone">, text: string): void {
  const written = db.transaction(() => {
    if (!endAnswer(db, commentId, ending.state, text, ending.error)) return false;
    touchThread(db, threadId, nowIso());
    return true;
  }).immediate();
  if (written) announce(artifactId, threadId);
}

// Ends the job once: drops the request, and saves how the answer ended with its text so far unless the
// answer is gone, in which case nothing is written or announced.
function end(job: Job, ending: Ending): void {
  if (job.ended) return;
  job.ended = true;
  if (job.timer !== null) clearTimeout(job.timer);
  job.unsubscribe();
  job.controller.abort();
  if (ending !== "gone") saveEnding(job.db, job.artifactId, job.threadId, job.commentId, ending, job.text);
}

// Saves the text so far and announces what is new. Finding no running answer to write to, the answer
// went (or was ended) meanwhile: the job ends without a word. A timer still pending is cancelled: it was
// set for the piece this flush sends, and left alone it would send the next one too soon.
function flush(job: Job): void {
  if (job.timer !== null) clearTimeout(job.timer);
  job.timer = null;
  if (job.ended || job.text.length === job.sent) return;
  if (!saveAnswerText(job.db, job.commentId, job.text)) {
    end(job, "gone");
    return;
  }
  emitChange(job.artifactId, { type: "comment-text", thread: job.threadId, comment: job.commentId, at: job.sent, text: job.text.slice(job.sent) });
  job.sent = job.text.length;
  job.sentAt = Date.now();
}

// The longest start of `text` of at most `max` bytes as UTF-8, on whole characters.
function cutToBytes(text: string, max: number): string {
  let used = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.codePointAt(i)!;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (used + size > max) break;
    used += size;
    i += code > 0xffff ? 2 : 1;
  }
  return text.slice(0, i);
}

// A piece of the answer arrived: control characters other than newline and tab are dropped; past the
// size limit the answer is cut there and ends; otherwise it is saved and announced now, or once pieceMs
// has passed since the last time.
function onText(job: Job, _whole: string, delta: string): void {
  if (job.ended) return;
  const clean = stripControls(delta);
  if (clean === "") return;
  const next = job.text + clean;
  job.bytes += bytes(clean);
  if (job.bytes > ANSWERS.answerBytes) {
    job.text = cutToBytes(next, ANSWERS.answerBytes);
    end(job, { state: "cut", error: null });
    return;
  }
  job.text = next;
  const wait = job.sentAt + ANSWERS.pieceMs - Date.now();
  if (wait <= 0) flush(job);
  else job.timer ??= setTimeout(() => flush(job), wait);
}

// The file of the version the model is shown: the anchor's when the version has it and it is a page,
// else the version's own page (INDEX_FILE).
function pageFile(manifest: Manifest, anchor: Anchor | null): string {
  const wanted = anchor?.file ?? INDEX_FILE;
  return Object.hasOwn(manifest, wanted) && isPageType(manifest[wanted]!.type) ? wanted : INDEX_FILE;
}

// What the model is shown: the start of the page the comment is on (see pageFile) as the named version
// has it, no more of it read than PAGE_BYTES, and the thread up to the answer. Null when the answer,
// its thread or its artifact is gone.
async function messagesFor(job: Job) {
  const { db, artifactId } = job;
  const thread = threadById(db, artifactId, job.threadId);
  const artifact = getArtifact(db, artifactId);
  const version = getVersion(db, artifactId, job.version);
  const rows = threadComments(db, job.threadId);
  const at = rows.findIndex((r) => r.id === job.commentId);
  if (thread === null || artifact === null || version === null || at === -1) return null;
  const anchor = storedAnchor(thread);
  const file = pageFile(version.manifest, anchor);
  const start = await Bun.file(blobPath(job.cfg.dataDir, version.manifest[file]!.sha)).slice(0, PAGE_BYTES).bytes();
  const source = new TextDecoder().decode(start);
  return answerMessages({
    title: artifact.title, file, source, anchor, comments: rows.slice(0, at).filter(shown).map((r) => ({ who: who(db, r), text: r.text })),
    asker: displayName(db, rows[at]!.acting_for),
  });
}

// An earlier answer with nothing in it (still answering, or failed or stopped before any text) says
// nothing to the model.
const shown = (r: CommentRow): boolean => r.kind !== "model" || (r.state !== "answering" && r.text !== "");

// A person or an agent as shown everywhere; any model's answer as "the model".
const who = (db: Database, r: CommentRow): string => (r.kind === "model" ? "the model" : authorOf(db, r).display);

async function run(job: Job, fetchImpl: typeof fetch): Promise<void> {
  try {
    const messages = await messagesFor(job);
    if (messages === null) return end(job, "gone");
    if (job.ended) return;
    const signal = job.controller.signal;
    const name = job.viewer.name;
    const answer = await ask(job.db, job.cfg, name, { choice: job.choice, messages, onText: (whole, delta) => onText(job, whole, delta), signal }, fetchImpl);
    // The last piece goes out too, no sooner than pieceMs after the one before.
    if (job.text.length > job.sent) {
      if (job.timer !== null) clearTimeout(job.timer);
      await Bun.sleep(Math.max(0, job.sentAt + ANSWERS.pieceMs - Date.now()));
      flush(job);
    }
    end(job, { state: answer.finish === "length" ? "cut" : "done", error: null });
  } catch (err) {
    if (job.ended) return; // stopped, cut or gone: that is why the request ended, whatever ask threw
    if (err instanceof ModelError) return end(job, { state: "failed", error: err.message });
    console.error("model answer failed:", err);
    end(job, { state: "failed", error: SERVER_FAULT });
  }
}

// Whether the person who asked may still have the answer: their account is not disabled, and their
// level on the artifact, with the groups that hold now, is still comment or more.
function askerMayStill(job: Job): boolean {
  const { db, cfg, viewer, artifactId } = job;
  if (isDisabled(db, viewer.name)) return false;
  return atLeast(levelFor(db, withCurrentGroups(viewer, cfg, db), artifactId), ACTION_LEVELS["comments.write"]);
}

// Starts the job for a running answer, unawaited. The asker losing comment by any route (a change of
// who may see the artifact, their groups changing, their account disabled) stops the answer; a change
// to the thread ends the job without a word if the answer went with it.
function startJob(
  db: Database, cfg: AnswerConfig, viewer: Viewer, artifactId: string, threadId: string, commentId: string, version: number, choice: ModelChoice,
  fetchImpl: typeof fetch,
): void {
  if (closing.has(db)) {
    // A request that slipped in while the server stops: nothing may hold the database open, and
    // nothing may stay answering.
    saveEnding(db, artifactId, threadId, commentId, { state: "failed", error: RESTART_REASON }, "");
    return;
  }
  const job: Job = {
    db, cfg, viewer, artifactId, threadId, commentId, version, choice, controller: new AbortController(), text: "", bytes: 0, sent: 0, sentAt: 0,
    timer: null, ended: false, unsubscribe: () => {}, settled: Promise.resolve(),
  };
  const stopUnlessAllowed = () => {
    if (!askerMayStill(job)) end(job, { state: "stopped", error: null });
  };
  const unsubscribeArtifact = onChange((changed, e) => {
    if (changed !== artifactId || job.ended) return;
    if (e.type === "access") stopUnlessAllowed();
    else if (e.type === "comments" && e.thread === threadId && !answerExists(db, commentId)) end(job, "gone");
  });
  const unsubscribePerson = onPersonChange((e) => {
    if (job.ended || e.type === "session-ended" || e.name !== viewer.name) return;
    stopUnlessAllowed(); // groups-changed or disabled, for the asker
  });
  job.unsubscribe = () => {
    unsubscribeArtifact();
    unsubscribePerson();
  };
  running.add(job);
  job.settled = run(job, fetchImpl)
    .catch((err) => console.error("model answer failed:", err))
    .finally(() => running.delete(job));
}

// ---- the verbs ----

function needsPerson(viewer: Viewer): asserts viewer is Extract<Viewer, { kind: "user" }> {
  if (viewer.kind !== "user") throw new CommentError("needs_person", "only a person signed in themself can ask a model: it runs on their model and keys");
}

// Inside the transaction that starts an answer: room for it, and the model `current` comes to now
// (ModelError no_model when there is none): the answer's author, and the choice the job asks.
function answerModel(db: Database, person: string, threadId: string): { author: string; choice: ModelChoice } {
  if (countAnsweringInThread(db, threadId) > 0) throw new CommentError("busy", "this thread already has an answer coming; wait for it, or stop it");
  if (countAnsweringFor(db, person) >= ANSWERS.perPerson) {
    throw new CommentError("busy", `you have ${ANSWERS.perPerson} answers coming, the most at once; wait for one, or stop one`);
  }
  const { provider, choice } = resolve(db, person, "current");
  return { author: formatChoice({ providerName: provider.name, model: choice.model, level: choice.level }), choice };
}

function foundAnswer(db: Database, threadId: string, commentId: string): CommentRow & { state: AnswerState } {
  const row = commentById(db, threadId, commentId);
  if (row === null) throw new CommentError("not_found", NO_SUCH_COMMENT);
  if (row.state === null) invalid("this comment is not a model's answer");
  return row as CommentRow & { state: AnswerState };
}

// With `thread`: a reply in it; without: a new thread. Returns at once, the thread holding the person's
// comment and the model's empty answer; the answer arrives as the job runs. `version` names the
// version whose source the model is shown (for a new thread, also the thread's version).
export function sendToModel(
  db: Database, cfg: AnswerConfig, viewer: Viewer, artifactId: string, input: { thread?: string; text: unknown; anchor?: unknown; version: unknown },
  fetchImpl: typeof fetch = fetch,
): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  needsPerson(viewer);
  const fresh = input.thread === undefined ? checkedNewThread(db, artifactId, input) : null;
  const text = fresh?.text ?? checkedText(input.text);
  const version = fresh?.version ?? checkedVersion(db, artifactId, input.version);
  const commentId = newId();
  const { threadId, choice } = db.transaction(() => {
    const now = nowIso();
    const id = fresh !== null ? addThread(db, ctx, artifactId, fresh, false, now) : addReply(db, ctx, artifactId, input.thread!, text, false, now, 2).id;
    const model = answerModel(db, viewer.name, id);
    insertAnswer(db, { id: commentId, thread_id: id, author: model.author, acting_for: viewer.name, created_at: now });
    return { threadId: id, choice: model.choice };
  }).immediate();
  announce(artifactId, threadId);
  startJob(db, cfg, viewer, artifactId, threadId, commentId, version, choice, fetchImpl);
  return fullView(db, ctx, threadById(db, artifactId, threadId)!);
}

// By the person who asked or a moderator: the answer ends stopped with the text so far.
export function stopAnswer(db: Database, viewer: Viewer, artifactId: string, ref: string, commentId: string): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  const thread = foundThread(db, artifactId, ref);
  const row = foundAnswer(db, thread.id, commentId);
  if (!mayStop(ctx, row)) throw new CommentError("forbidden", "only the person who asked, or an admin, may stop an answer");
  if (row.state !== "answering") invalid("this answer is not running");
  const job = jobOf(commentId);
  if (job !== undefined) end(job, { state: "stopped", error: null });
  else saveEnding(db, artifactId, thread.id, commentId, { state: "stopped", error: null }, row.text); // no job here holds it
  return fullView(db, ctx, threadById(db, artifactId, thread.id)!);
}

// By the person who asked, signed in themself, on an answer that stopped or failed: the same comment,
// emptied, is asked again of the model `current` comes to now, under the same limits.
export function askAgain(
  db: Database, cfg: AnswerConfig, viewer: Viewer, artifactId: string, ref: string, commentId: string, version: unknown,
  fetchImpl: typeof fetch = fetch,
): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  needsPerson(viewer);
  const v = checkedVersion(db, artifactId, version);
  const { threadId, choice } = db.transaction(() => {
    const thread = foundThread(db, artifactId, ref);
    const row = foundAnswer(db, thread.id, commentId);
    if (!mayAskAgain(viewer, row)) throw new CommentError("forbidden", "only the person who asked may ask again");
    if (!askableAgain(row.state)) invalid("only an answer that stopped or failed can be asked again");
    const model = answerModel(db, viewer.name, thread.id);
    restartAnswer(db, commentId, model.author);
    touchThread(db, thread.id, nowIso());
    return { threadId: thread.id, choice: model.choice };
  }).immediate();
  announce(artifactId, threadId);
  startJob(db, cfg, viewer, artifactId, threadId, commentId, v, choice, fetchImpl);
  return fullView(db, ctx, threadById(db, artifactId, threadId)!);
}

// At start, before any job runs: an answer the last process left running will never finish.
export function failUnfinished(db: Database): number {
  return db.transaction(() => {
    touchAnsweringThreads(db, nowIso());
    return failAnswering(db, RESTART_REASON);
  }).immediate();
}

// At the server's stop: every answer running on `db` fails with the restart reason, and so does any
// started on it from now on; resolves once each of its jobs has settled, so none writes to the
// database after it closes. Answers on other databases run on.
export async function stopAnswers(db: Database): Promise<void> {
  closing.add(db);
  const mine = () => [...running].filter((j) => j.db === db);
  for (const job of mine()) end(job, { state: "failed", error: RESTART_REASON });
  while (mine().length > 0) await Promise.all(mine().map((j) => j.settled));
}

// Resolves when no answer is running, on any database.
export async function answersSettled(): Promise<void> {
  while (running.size > 0) await Promise.all([...running].map((j) => j.settled));
}
