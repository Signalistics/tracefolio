// Domain: Send to Model (Q&A) and Edit page (model-authored versions + Revert). A person sends a
// comment to their current model, which either answers as text in the thread or edits the target HTML
// file via SEARCH/REPLACE blocks (with one automatic mismatch-repair retry) and publishes a new
// immutable version live. One transaction checks rights and limits, decides the model and stores the
// person's comment with the empty answer; then the job runs unawaited, streaming text and ending by
// saving how it finished. Running jobs are held here in memory; the database says which answers and
// edits are running, so the limits are counted there.
import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { ACTION_LEVELS, actingUser, atLeast, levelFor } from "../access";
import {
  BadPathError, ConflictError, ContentError, LimitError, NotFoundError, NotUtf8Error,
  getArtifact, getVersion, publishVersion, type Manifest,
} from "../artifacts";
import { isDisabled } from "../accounts";
import { CdnError, type Fetcher } from "../cdn";
import { emitChange, onChange, onPersonChange } from "../changes";
import { actor, withCurrentGroups, type Viewer } from "../identity";
import { newId } from "../ids";
import { ask } from "../models/ask";
import { ModelError } from "../models/errors";
import { formatChoice, resolve, type ModelChoice } from "../models/roles";
import { blobPath } from "../../store/blobs";
import { isPageType } from "../mediatype";
import { INDEX_FILE } from "../paths";
import { notifyWebhooks } from "../webhooks";
import { bytes, firstChars, invalid, stripControls, type Anchor } from "./anchor";
import { applyEdits, createEditStreamFilter } from "./edits";
import { CommentError } from "./errors";
import {
  NO_SUCH_COMMENT, addReply, addThread, announce, askableAgain, authorOf, checkedNewThread, checkedText, checkedVersion, contextFor,
  displayName, enqueueCommentCreatedInTx, foundThread, fullView, mayAskAgain, mayStop, nowIso, storedAnchor, type ThreadView,
} from "./index";
import { answerMessages, EDIT_PAGE_BYTES, EDIT_PAGE_CHARS, editMessages, PAGE_BYTES, repairEditMessage } from "./prompt";
import {
  answerExists, commentById, countAnsweringFor, countAnsweringInThread, countEditingInArtifact, endAnswer, failAnswering,
  insertAnswer, markReverted, restartAnswer, saveAnswerText, threadById, threadComments, touchAnsweringThreads, touchThread,
  type AnswerMode, type AnswerState, type CommentRow,
} from "./store";

// Mutable so tests can shorten them; nothing else writes them. perPerson: answers running at once for
// one person. answerBytes: where a Q&A answer (or edit summary prose) is cut, as UTF-8. editReplyBytes:
// raw model output limit per edit attempt. pieceMs: the least time between two text events for one answer.
export const ANSWERS = { perPerson: 3, answerBytes: 65_536, editReplyBytes: 512 * 1024, pieceMs: 100 };

export const RESTART_REASON = "the server restarted before the answer finished";
const TRUNCATED_EDIT = "The model's edit was cut short before it finished, so nothing was published.";
// Stored when the job itself went wrong (a bug, logged); the provider's own failures say what they were.
const SERVER_FAULT = "the answer failed because of a fault on this server";

export type AnswerConfig = Config;
export type AnswerHooks = { fetchImpl?: typeof fetch; fetcher?: Fetcher; onPublished?: () => void };

type Ending = { state: Exclude<AnswerState, "answering">; error: string | null; editToVersion?: number | null } | "gone";

// Internal sentinel thrown from publishVersion's beforeCommit hook when a running edit was stopped,
// deleted, or lost files.write while publishVersion was awaiting CDN fetches or disk I/O.
class EditAborted extends Error {}

type EditTarget = { file: string; source: string; contentType: string };

type Job = {
  db: Database;
  cfg: AnswerConfig;
  viewer: Viewer; // the person who asked, signed in themself
  artifactId: string;
  threadId: string;
  commentId: string;
  version: number; // whose source the model is shown (and baseVersion for edits)
  mode: AnswerMode;
  editTarget: EditTarget | null;
  choice: ModelChoice; // the model asked, as the answer's author names it
  authorLabel: string; // formatted provider/model label stored on the comment
  hooks: AnswerHooks;
  controller: AbortController; // aborting it drops the request to the provider
  text: string; // the answer or edit summary prose so far, cut at answerBytes
  bytes: number;
  rawReply: string; // raw output for the current edit attempt
  rawBytes: number;
  editFilter: ReturnType<typeof createEditStreamFilter> | null;
  publishing: boolean; // true while this job's own publishVersion is committing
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

const resolveHooks = (fetchOrHooks?: typeof fetch | AnswerHooks): AnswerHooks =>
  typeof fetchOrHooks === "function" ? { fetchImpl: fetchOrHooks } : (fetchOrHooks ?? {});

function countCodePoints(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += text.codePointAt(i)! > 0xffff ? 2 : 1) n++;
  return n;
}

// ---- the job ----

const jobOf = (commentId: string): Job | undefined => [...running].find((j) => j.commentId === commentId && !j.ended);

// Saves how a running answer ended, with its text (and edit_to_version if published), and moves its
// thread's updated_at; then announces it. Nothing is written or announced when there is no running
// answer: it ended already, or it is gone.
function saveEnding(db: Database, artifactId: string, threadId: string, commentId: string, ending: Exclude<Ending, "gone">, text: string): void {
  const written = db.transaction(() => {
    if (!endAnswer(db, commentId, ending.state, text, ending.error, ending.editToVersion ?? null)) return false;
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

function scheduleFlush(job: Job): void {
  const wait = job.sentAt + ANSWERS.pieceMs - Date.now();
  if (wait <= 0) flush(job);
  else job.timer ??= setTimeout(() => flush(job), wait);
}

// Appends cleaned prose to `job.text`, capped at `ANSWERS.answerBytes` without ending the job.
function appendProse(job: Job, prose: string): void {
  if (job.ended || prose === "" || job.bytes >= ANSWERS.answerBytes) return;
  const room = ANSWERS.answerBytes - job.bytes;
  const pieceBytes = bytes(prose);
  const kept = pieceBytes > room ? cutToBytes(prose, room) : prose;
  if (kept === "") return;
  job.text += kept;
  job.bytes += bytes(kept);
  scheduleFlush(job);
}

// A piece of a Q&A answer arrived: control characters other than newline and tab are dropped; past the
// size limit the answer is cut there and ends; otherwise it is saved and announced now, or once pieceMs
// has passed since the last time.
function onAnswerText(job: Job, _whole: string, delta: string): void {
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
  scheduleFlush(job);
}

// A piece of an edit attempt arrived: buffered raw up to `editReplyBytes` (past it, the edit fails
// cleanly without publishing); on attempt 1, prose before the first edit marker streams into `job.text`.
function onEditText(job: Job, delta: string, streamProse: boolean): void {
  if (job.ended) return;
  job.rawBytes += bytes(delta);
  if (job.rawBytes > ANSWERS.editReplyBytes) {
    end(job, { state: "failed", error: TRUNCATED_EDIT });
    return;
  }
  job.rawReply += delta;
  if (streamProse && job.editFilter !== null) appendProse(job, job.editFilter.push(delta));
}

async function flushTail(job: Job): Promise<void> {
  if (job.text.length > job.sent) {
    if (job.timer !== null) clearTimeout(job.timer);
    await Bun.sleep(Math.max(0, job.sentAt + ANSWERS.pieceMs - Date.now()));
    flush(job);
  }
}

// The file of the version the model is shown: the anchor's when the version has it and it is a page,
// else the version's own page (INDEX_FILE).
function pageFile(manifest: Manifest, anchor: Anchor | null): string {
  const wanted = anchor?.file ?? INDEX_FILE;
  return Object.hasOwn(manifest, wanted) && isPageType(manifest[wanted]!.type) ? wanted : INDEX_FILE;
}

// Pre-insert validation for Edit page: live version only, valid UTF-8, and at most EDIT_PAGE_CHARS.
// Runs synchronously before the comment transaction so invalid files keep the editor's draft intact.
function prepareEditTarget(db: Database, cfg: AnswerConfig, artifactId: string, version: number, anchor: Anchor | null): EditTarget {
  const artifact = getArtifact(db, artifactId);
  if (artifact === null || artifact.deletedAt !== null) throw new CommentError("not_found", "no such artifact");
  if (artifact.currentVersion !== version) {
    throw new CommentError("conflict", `switch to the latest version (v${artifact.currentVersion}) to edit the page`);
  }
  const ver = getVersion(db, artifactId, version);
  if (ver === null) invalid("version must be the number of a version of this artifact");
  const file = pageFile(ver.manifest, anchor);
  const entry = ver.manifest[file]!;
  if (entry.size > EDIT_PAGE_BYTES) {
    invalid(`${file} is too large for model editing (over ${EDIT_PAGE_CHARS.toLocaleString("en-US")} characters)`);
  }
  const buf = readFileSync(blobPath(cfg.dataDir, entry.sha));
  if (!isUtf8(buf)) invalid(`${file} is not UTF-8 text, so the model cannot edit it`);
  const source = new TextDecoder().decode(buf);
  if (countCodePoints(source) > EDIT_PAGE_CHARS) {
    invalid(`${file} is too large for model editing (over ${EDIT_PAGE_CHARS.toLocaleString("en-US")} characters)`);
  }
  return { file, source, contentType: entry.type };
}

// An earlier answer with nothing in it (still answering, or failed or stopped before any text) says
// nothing to the model.
const shown = (r: CommentRow): boolean => r.kind !== "model" || (r.state !== "answering" && r.text !== "");

// A person or an agent as shown everywhere; any model's answer as "the model".
const who = (db: Database, r: CommentRow): string => (r.kind === "model" ? "the model" : authorOf(db, r).display);

function threadContext(job: Job) {
  const { db, artifactId } = job;
  const thread = threadById(db, artifactId, job.threadId);
  const artifact = getArtifact(db, artifactId);
  const version = getVersion(db, artifactId, job.version);
  const rows = threadComments(db, job.threadId);
  const at = rows.findIndex((r) => r.id === job.commentId);
  if (thread === null || artifact === null || version === null || at === -1) return null;
  return {
    thread,
    artifact,
    version,
    anchor: storedAnchor(thread),
    comments: rows.slice(0, at).filter(shown).map((r) => ({ who: who(db, r), text: r.text })),
    asker: displayName(db, rows[at]!.acting_for),
  };
}

// What the model is shown for Q&A: the start of the page the comment is on (see pageFile) as the named
// version has it, no more of it read than PAGE_BYTES, and the thread up to the answer.
async function messagesForAnswer(job: Job) {
  const ctx = threadContext(job);
  if (ctx === null) return null;
  const file = pageFile(ctx.version.manifest, ctx.anchor);
  const start = await Bun.file(blobPath(job.cfg.dataDir, ctx.version.manifest[file]!.sha)).slice(0, PAGE_BYTES).bytes();
  const source = new TextDecoder().decode(start);
  return answerMessages({ title: ctx.artifact.title, file, source, anchor: ctx.anchor, comments: ctx.comments, asker: ctx.asker });
}

async function runAnswer(job: Job, fetchImpl: typeof fetch): Promise<void> {
  const messages = await messagesForAnswer(job);
  if (messages === null) return end(job, "gone");
  if (job.ended) return;
  const answer = await ask(job.db, job.cfg, job.viewer.name, {
    choice: job.choice, messages, onText: (whole, delta) => onAnswerText(job, whole, delta), signal: job.controller.signal,
  }, fetchImpl);
  await flushTail(job);
  end(job, { state: answer.finish === "length" ? "cut" : "done", error: null });
}

async function runEdit(job: Job, fetchImpl: typeof fetch): Promise<void> {
  const ctx = threadContext(job);
  if (ctx === null || job.editTarget === null) return end(job, "gone");
  if (job.ended) return;
  const { file, source, contentType } = job.editTarget;
  const messages = editMessages({ title: ctx.artifact.title, file, source, anchor: ctx.anchor, comments: ctx.comments, asker: ctx.asker });

  // Attempt 1
  job.rawReply = "";
  job.rawBytes = 0;
  job.editFilter = createEditStreamFilter();
  const ans1 = await ask(job.db, job.cfg, job.viewer.name, {
    choice: job.choice, messages, onText: (_, delta) => onEditText(job, delta, true), signal: job.controller.signal,
  }, fetchImpl);
  if (job.ended) return;
  appendProse(job, job.editFilter.finish());
  await flushTail(job);
  if (job.ended) return;
  if (ans1.finish === "length") return end(job, { state: "failed", error: TRUNCATED_EDIT });

  let outcome = applyEdits(source, job.rawReply, file);
  const attempt1Summary = outcome.summary;
  let retried = false;

  // 1 automatic mismatch/format repair retry
  if (!outcome.ok) {
    if (job.ended) return;
    if (!askerMayStill(job)) return end(job, { state: "stopped", error: null });
    retried = true;
    const attempt1Raw = job.rawReply;
    const repairMessages = [
      ...messages,
      { role: "assistant" as const, text: attempt1Raw },
      { role: "user" as const, text: repairEditMessage(outcome.reason) },
    ];
    job.rawReply = "";
    job.rawBytes = 0;
    job.editFilter = null;
    const ans2 = await ask(job.db, job.cfg, job.viewer.name, {
      choice: job.choice, messages: repairMessages, onText: (_, delta) => onEditText(job, delta, false), signal: job.controller.signal,
    }, fetchImpl);
    if (job.ended) return;
    if (ans2.finish === "length") return end(job, { state: "failed", error: TRUNCATED_EDIT });
    outcome = applyEdits(source, job.rawReply, file);
    if (!outcome.ok) {
      return end(job, { state: "failed", error: `Could not apply the model's edit: ${outcome.reason}` });
    }
  }

  const chosenSummary = outcome.summary || (retried ? attempt1Summary : "");
  const summary = cutToBytes(stripControls(chosenSummary), ANSWERS.answerBytes);
  if (outcome.kind === "noop") {
    job.text = summary;
    return end(job, { state: "done", error: null });
  }

  // Re-verify rights and existence right before publishing, and again atomically inside beforeCommit
  // so a revocation, Stop, deletion, or server shutdown during CDN localization never publishes.
  if (job.ended) return;
  if (!askerMayStill(job)) return end(job, { state: "stopped", error: null });
  if (!answerExists(job.db, job.commentId)) return end(job, "gone");

  const encoded = new TextEncoder().encode(outcome.content);
  const label = firstChars(`Edited by ${job.authorLabel} (#${ctx.thread.n})`, 120);
  let version: number;
  job.publishing = true;
  try {
    const published = await publishVersion(job.db, job.cfg, job.artifactId, {
      author: job.viewer.name,
      baseVersion: job.version,
      ...(file === INDEX_FILE
        ? { page: encoded, files: [] }
        : { files: [{ path: file, data: encoded, contentType, text: true }] }),
      label,
      fetcher: job.hooks.fetcher,
      beforeCommit: () => {
        if (job.ended || closing.has(job.db) || !askerMayStill(job) || !answerExists(job.db, job.commentId)) {
          throw new EditAborted();
        }
      },
    });
    version = published.version;
  } catch (err) {
    if (err instanceof EditAborted) {
      if (!job.ended) {
        if (!answerExists(job.db, job.commentId)) end(job, "gone");
        else end(job, { state: "stopped", error: null });
      }
      return;
    }
    if (job.ended) return;
    if (err instanceof ConflictError) {
      return end(job, {
        state: "failed",
        error: `Another version (v${err.live}) was published while the model was editing; switch to the latest version and try again.`,
      });
    }
    if (err instanceof NotFoundError) return end(job, "gone");
    if (err instanceof CdnError || err instanceof LimitError || err instanceof ContentError || err instanceof NotUtf8Error || err instanceof BadPathError) {
      return end(job, { state: "failed", error: `The edited page could not be published: ${err.message}` });
    }
    throw err;
  } finally {
    job.publishing = false;
  }

  if (job.ended) return;
  job.hooks.onPublished?.();
  job.text = summary || `Updated ${file}.`;
  end(job, { state: "done", error: null, editToVersion: version });
}

async function run(job: Job): Promise<void> {
  const fetchImpl = job.hooks.fetchImpl ?? fetch;
  try {
    if (job.mode === "edit") await runEdit(job, fetchImpl);
    else await runAnswer(job, fetchImpl);
  } catch (err) {
    if (job.ended) return; // stopped, cut or gone: that is why the request ended, whatever ask threw
    if (err instanceof ModelError) return end(job, { state: "failed", error: err.message });
    console.error("model answer failed:", err);
    end(job, { state: "failed", error: SERVER_FAULT });
  }
}

// Whether the person who asked may still have the answer (or publish the edit): their account is not
// disabled, and their level on the artifact, with the groups that hold now, is still sufficient.
function askerMayStill(job: Job): boolean {
  const { db, cfg, viewer, artifactId, mode } = job;
  if (isDisabled(db, viewer.name)) return false;
  const need = mode === "edit" ? ACTION_LEVELS["files.write"] : ACTION_LEVELS["comments.write"];
  return atLeast(levelFor(db, withCurrentGroups(viewer, cfg, db), artifactId), need);
}

// Starts the job for a running answer or edit, unawaited. The asker losing access by any route (a change
// of who may see/edit the artifact, their groups changing, their account disabled) stops the job; a
// change to the thread ends the job without a word if the answer went with it.
function startJob(
  db: Database, cfg: AnswerConfig, viewer: Viewer, artifactId: string, threadId: string, commentId: string, version: number,
  choice: ModelChoice, authorLabel: string, mode: AnswerMode, editTarget: EditTarget | null, hooks: AnswerHooks,
): void {
  if (closing.has(db)) {
    saveEnding(db, artifactId, threadId, commentId, { state: "failed", error: RESTART_REASON }, "");
    return;
  }
  const job: Job = {
    db, cfg, viewer, artifactId, threadId, commentId, version, mode,
    editTarget, choice, authorLabel, hooks,
    controller: new AbortController(), text: "", bytes: 0, rawReply: "", rawBytes: 0, editFilter: null, publishing: false,
    sent: 0, sentAt: 0, timer: null, ended: false, unsubscribe: () => {}, settled: Promise.resolve(),
  };
  const stopUnlessAllowed = () => {
    if (!askerMayStill(job)) end(job, { state: "stopped", error: null });
  };
  const unsubscribeArtifact = onChange((changed, e) => {
    if (changed !== artifactId || job.ended) return;
    if (e.type === "access") stopUnlessAllowed();
    else if (e.type === "comments" && e.thread === threadId && !answerExists(db, commentId)) end(job, "gone");
    else if (mode === "edit" && e.type === "version" && !job.publishing) {
      end(job, {
        state: "failed",
        error: `Another version (v${e.n}) was published while the model was editing; switch to the latest version and try again.`,
      });
    }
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
  job.settled = run(job)
    .catch((err) => console.error("model answer failed:", err))
    .finally(() => running.delete(job));
}

// ---- the verbs ----

function needsPerson(viewer: Viewer): asserts viewer is Extract<Viewer, { kind: "user" }> {
  if (viewer.kind !== "user") throw new CommentError("needs_person", "only a person signed in themself can ask a model: it runs on their model and keys");
}

// Inside the transaction that starts an answer or edit: room for it, and the model `current` comes to now
// (ModelError no_model when there is none): the answer's author, and the choice the job asks.
function answerModel(db: Database, artifactId: string, person: string, threadId: string, mode: AnswerMode): { author: string; choice: ModelChoice } {
  if (countAnsweringInThread(db, threadId) > 0) throw new CommentError("busy", "this thread already has an answer coming; wait for it, or stop it");
  if (mode === "edit" && countEditingInArtifact(db, artifactId) > 0) {
    throw new CommentError("busy", "this page already has a model edit running; wait for it, or stop it");
  }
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
// comment and the model's empty answer; the answer (or edit) arrives as the job runs. `version` names the
// version whose source the model is shown (for a new thread, also the thread's version; for an edit, it
// must be the artifact's live version).
export function sendToModel(
  db: Database, cfg: AnswerConfig, viewer: Viewer, artifactId: string,
  input: { thread?: string; text: unknown; anchor?: unknown; version: unknown; mode?: AnswerMode },
  fetchOrHooks?: typeof fetch | AnswerHooks,
): ThreadView {
  const mode: AnswerMode = input.mode ?? "answer";
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  needsPerson(viewer);
  if (mode === "edit" && !ctx.canEdit) throw new CommentError("forbidden", "editing the page needs admin access");
  const fresh = input.thread === undefined ? checkedNewThread(db, artifactId, input) : null;
  const text = fresh?.text ?? checkedText(input.text);
  const version = fresh?.version ?? checkedVersion(db, artifactId, input.version);
  const anchor = fresh !== null ? fresh.anchor : storedAnchor(foundThread(db, artifactId, input.thread!));
  const editTarget = mode === "edit" ? prepareEditTarget(db, cfg, artifactId, version, anchor) : null;
  const commentId = newId();
  let queued = 0;
  const { threadId, choice, author } = db.transaction(() => {
    if (mode === "edit") {
      const live = getArtifact(db, artifactId);
      if (live === null || live.deletedAt !== null) throw new CommentError("not_found", "no such artifact");
      if (live.currentVersion !== version) {
        throw new CommentError("conflict", `switch to the latest version (v${live.currentVersion}) to edit the page`);
      }
    }
    const now = nowIso();
    const id = fresh !== null ? addThread(db, ctx, artifactId, fresh, false, now) : addReply(db, ctx, artifactId, input.thread!, text, false, now, 2).id;
    const thread = threadById(db, artifactId, id)!;
    const comments = threadComments(db, id);
    const personComment = comments[comments.length - 1]!;
    queued = enqueueCommentCreatedInTx(db, cfg.publicAppOrigin, artifactId, thread, personComment, thread.waiting === 1, false, now);
    const model = answerModel(db, artifactId, viewer.name, id, mode);
    insertAnswer(db, {
      id: commentId, thread_id: id, author: model.author, acting_for: viewer.name, created_at: now,
      mode, edit_file: editTarget?.file ?? null, edit_from_version: editTarget !== null ? version : null,
    });
    return { threadId: id, choice: model.choice, author: model.author };
  }).immediate();
  announce(artifactId, threadId);
  if (queued > 0) notifyWebhooks();
  startJob(db, cfg, viewer, artifactId, threadId, commentId, version, choice, author, mode, editTarget, resolveHooks(fetchOrHooks));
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
// emptied, is asked again of the model `current` comes to now, in its original mode, under the same limits.
export function askAgain(
  db: Database, cfg: AnswerConfig, viewer: Viewer, artifactId: string, ref: string, commentId: string, version: unknown,
  fetchOrHooks?: typeof fetch | AnswerHooks,
): ThreadView {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  needsPerson(viewer);
  const v = checkedVersion(db, artifactId, version);
  const preThread = foundThread(db, artifactId, ref);
  const preRow = foundAnswer(db, preThread.id, commentId);
  const mode: AnswerMode = preRow.mode === "edit" ? "edit" : "answer";
  if (!mayAskAgain(viewer, preRow)) throw new CommentError("forbidden", "only the person who asked may ask again");
  if (mode === "edit" && !ctx.canEdit) throw new CommentError("forbidden", "editing the page needs admin access");
  if (!askableAgain(preRow.state)) invalid("only an answer that stopped or failed can be asked again");
  const editTarget = mode === "edit" ? prepareEditTarget(db, cfg, artifactId, v, storedAnchor(preThread)) : null;

  const { threadId, choice, author } = db.transaction(() => {
    const thread = foundThread(db, artifactId, ref);
    const row = foundAnswer(db, thread.id, commentId);
    if (!mayAskAgain(viewer, row)) throw new CommentError("forbidden", "only the person who asked may ask again");
    if (!askableAgain(row.state)) invalid("only an answer that stopped or failed can be asked again");
    if (mode === "edit") {
      const live = getArtifact(db, artifactId);
      if (live === null || live.deletedAt !== null) throw new CommentError("not_found", "no such artifact");
      if (live.currentVersion !== v) {
        throw new CommentError("conflict", `switch to the latest version (v${live.currentVersion}) to edit the page`);
      }
    }
    const model = answerModel(db, artifactId, viewer.name, thread.id, mode);
    restartAnswer(db, commentId, model.author, editTarget !== null ? { file: editTarget.file, fromVersion: v } : undefined);
    touchThread(db, thread.id, nowIso());
    return { threadId: thread.id, choice: model.choice, author: model.author };
  }).immediate();
  announce(artifactId, threadId);
  startJob(db, cfg, viewer, artifactId, threadId, commentId, v, choice, author, mode, editTarget, resolveHooks(fetchOrHooks));
  return fullView(db, ctx, threadById(db, artifactId, threadId)!);
}

// Reverts a published model edit by publishing a new immutable version restoring the edited file's exact
// bytes from `edit_from_version`. Only allowed while `edit_to_version` is still the live version.
export async function revertEdit(
  db: Database, cfg: AnswerConfig, viewer: Viewer, artifactId: string, ref: string, commentId: string,
  hooks: AnswerHooks = {},
): Promise<{ thread: ThreadView; version: number }> {
  const ctx = contextFor(db, viewer, artifactId, "comments.write");
  if (!ctx.canEdit) throw new CommentError("forbidden", "reverting a page edit needs admin access");
  const thread = foundThread(db, artifactId, ref);
  const row = foundAnswer(db, thread.id, commentId);
  if (row.mode !== "edit" || row.edit_file === null || row.edit_from_version === null || row.edit_to_version === null) {
    invalid("this comment did not publish a page edit");
  }
  if (row.reverted_to_version !== null) {
    throw new CommentError("conflict", `this edit was already reverted in v${row.reverted_to_version}`);
  }
  const artifact = getArtifact(db, artifactId);
  if (artifact === null || artifact.deletedAt !== null) throw new CommentError("not_found", "no such artifact");
  if (artifact.currentVersion !== row.edit_to_version) {
    throw new CommentError("conflict", `version v${row.edit_to_version} is no longer the latest version (now v${artifact.currentVersion})`);
  }
  const prev = getVersion(db, artifactId, row.edit_from_version);
  const entry = prev?.manifest[row.edit_file];
  if (entry === undefined) invalid(`cannot find ${row.edit_file} in version v${row.edit_from_version}`);
  const oldBytes = await Bun.file(blobPath(cfg.dataDir, entry.sha)).bytes();
  let version: number;
  try {
    const published = await publishVersion(db, cfg, artifactId, {
      author: actor(viewer),
      baseVersion: row.edit_to_version,
      ...(row.edit_file === INDEX_FILE
        ? { page: oldBytes, files: [] }
        : { files: [{ path: row.edit_file, data: oldBytes, contentType: entry.type, text: true }] }),
      label: `Reverted v${row.edit_to_version} to v${row.edit_from_version} (#${thread.n})`,
      fetcher: hooks.fetcher,
      beforeCommit: (nextVersion) => {
        if (isDisabled(db, actingUser(viewer)) || !atLeast(levelFor(db, withCurrentGroups(viewer, cfg, db), artifactId), ACTION_LEVELS["files.write"])) {
          throw new CommentError("forbidden", "reverting a page edit needs admin access");
        }
        if (threadById(db, artifactId, thread.id) === null || commentById(db, thread.id, row.id) === null) {
          throw new CommentError("not_found", "no such thread");
        }
        if (!markReverted(db, row.id, nextVersion)) {
          throw new CommentError("conflict", "this edit was already reverted");
        }
        touchThread(db, thread.id, nowIso());
      },
    });
    version = published.version;
  } catch (err) {
    if (err instanceof ConflictError) {
      throw new CommentError("conflict", `version v${row.edit_to_version} is no longer the latest version (now v${err.live})`);
    }
    if (err instanceof NotFoundError) throw new CommentError("not_found", "no such artifact");
    throw err;
  }
  hooks.onPublished?.();
  announce(artifactId, thread.id);
  const updated = threadById(db, artifactId, thread.id);
  if (updated === null) throw new CommentError("not_found", "no such thread");
  return { thread: fullView(db, ctx, updated), version };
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
