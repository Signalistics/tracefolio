// The comments domain: who may read, write and delete threads, numbering, the text and anchor rules,
// the ceilings, the change events and the cascade. Synchronous over a real SQLite file; no HTTP.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { setGrants, type Grant } from "../src/domain/access";
import { createArtifact, publishVersion, trashArtifact } from "../src/domain/artifacts";
import { onChange, type ChangeEvent } from "../src/domain/changes";
import { ANCHOR_LIMITS, checkedAnchor, labelFor } from "../src/domain/comments/anchor";
import { CommentError, type CommentErrorCode } from "../src/domain/comments/errors";
import {
  LIMITS, changeThread, checkedText, listThreads, openCounts, readThread, removeComment, removeThread, reply, startThread,
  waitingThreads,
} from "../src/domain/comments";
import type { Viewer } from "../src/domain/identity";
import { recordPerson } from "../src/domain/people";
import { openDb } from "../src/store/db";

let dir: string;
let db: Database;
let cfg: Config;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-comments-"));
  cfg = loadConfig({ FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const user = (name: string): Viewer => ({ kind: "user", name, groups: [] });
const erin = user("erin"); // the owner
const bob = user("bob"); // comment
const carol = user("carol"); // comment, another commenter
const dave = user("dave"); // admin
const alice = user("alice"); // view
const nobody = user("nobody"); // no access
const bot: Viewer = { kind: "agent", name: "bot", actsFor: "bob" };

const SHARES: Grant[] = [
  { principal: "user:bob", level: "comment" },
  { principal: "user:carol", level: "comment" },
  { principal: "user:dave", level: "admin" },
  { principal: "user:alice", level: "view" },
];

async function make(grants: Grant[] = SHARES): Promise<string> {
  const { id } = await createArtifact(db, cfg, { owner: "erin", author: "erin", page: new TextEncoder().encode("<p>x</p>"), files: [] });
  setGrants(db, id, grants, () => true);
  return id;
}

function refused(fn: () => unknown, code: CommentErrorCode, message?: RegExp): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CommentError);
    expect((e as CommentError).code).toBe(code);
    if (message) expect((e as Error).message).toMatch(message);
    return;
  }
  throw new Error(`expected a CommentError ${code}`);
}

const start = (id: string, viewer: Viewer = bob, extra: Record<string, unknown> = {}) =>
  startThread(db, viewer, id, { text: "hello", version: 1, ...extra });
const count = (table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("who may", () => {
  test("at view and with no access every function answers not_found", async () => {
    const id = await make();
    const t = start(id);
    const c = reply(db, bob, id, t.id, { text: "more" }).comments[1]!;
    for (const viewer of [alice, nobody]) {
      refused(() => listThreads(db, viewer, id, "all"), "not_found");
      refused(() => readThread(db, viewer, id, t.id), "not_found");
      refused(() => start(id, viewer), "not_found");
      refused(() => reply(db, viewer, id, t.id, { text: "x" }), "not_found");
      refused(() => changeThread(db, viewer, id, t.id, { resolved: true }), "not_found");
      refused(() => removeComment(db, viewer, id, t.id, c.id), "not_found");
      refused(() => removeThread(db, viewer, id, t.id), "not_found");
      expect(waitingThreads(db, viewer)).toEqual([]);
      expect(openCounts(db, viewer, [id])).toEqual(new Map());
    }
  });

  test("at comment, start, reply, resolve, reopen and set waiting all work", async () => {
    const id = await make();
    const t = start(id);
    expect(t.comments).toHaveLength(1);
    expect(reply(db, bob, id, t.id, { text: "again" }).count).toBe(2);
    expect(changeThread(db, bob, id, t.id, { resolved: true }).resolved?.by).toBe("bob");
    expect(changeThread(db, bob, id, t.id, { resolved: false }).resolved).toBeNull();
    expect(changeThread(db, bob, id, t.id, { waiting: true }).waiting).toBe(true);
    expect(changeThread(db, bob, id, t.id, { waiting: false }).waiting).toBe(false);
    expect(listThreads(db, bob, id, "all").map((x) => x.id)).toEqual([t.id]);
  });

  test("openCounts leaves out an artifact the viewer holds only view on, and gives 0 for none", async () => {
    const shared = await make();
    const viewOnly = await make([{ principal: "user:bob", level: "view" }]);
    const quiet = await make();
    start(shared);
    start(shared);
    changeThread(db, bob, shared, start(shared).id, { resolved: true });
    start(viewOnly, erin);
    expect(openCounts(db, bob, [shared, viewOnly, quiet])).toEqual(new Map([[shared, 2], [quiet, 0]]));
  });
});

describe("numbering", () => {
  test("threads count up and a number is never reused; a thread is found by id or number", async () => {
    const id = await make();
    const [a, b, c] = [start(id), start(id), start(id)];
    expect([a.n, b.n, c.n]).toEqual([1, 2, 3]);
    removeThread(db, bob, id, c.id);
    expect(start(id).n).toBe(4);
    expect(readThread(db, bob, id, "2")).toEqual(readThread(db, bob, id, b.id));
    refused(() => readThread(db, bob, id, "3"), "not_found");
    refused(() => readThread(db, bob, id, "nope"), "not_found");
  });

  test("a thread of one artifact is not found through another", async () => {
    const one = await make();
    const two = await make();
    const t = start(one);
    refused(() => readThread(db, bob, two, t.id), "not_found");
    expect(start(two).n).toBe(1);
  });
});

describe("startThread", () => {
  test("version must be a version of the artifact", async () => {
    const id = await make();
    for (const version of [2, 0, "1", 1.5, undefined, null]) refused(() => start(id, bob, { version }), "invalid");
    await publishVersion(db, cfg, id, { author: "erin", baseVersion: 1, page: new TextEncoder().encode("<p>y</p>"), files: [] });
    expect(start(id, bob, { version: 2 }).version).toBe(2);
    expect(start(id, bob, { version: 1 }).version).toBe(1);
  });

  test("no anchor is the whole page; then: agent sets waiting; any other then is invalid", async () => {
    const id = await make();
    const t = start(id);
    expect(t).toMatchObject({ anchor: null, waiting: false, resolved: null, count: 1, canDelete: true });
    expect(t.comments[0]).toMatchObject({ text: "hello", author: { kind: "person", name: "bob", for: "bob", display: "bob" }, canDelete: false });
    expect(t.comments[0]!.answer).toBeUndefined();
    expect(start(id, bob, { then: "agent" }).waiting).toBe(true);
    refused(() => start(id, bob, { then: "model" }), "invalid");
    refused(() => start(id, bob, { then: true }), "invalid");
  });

  test("an anchor is kept as checked", async () => {
    const id = await make();
    const t = start(id, bob, { anchor: { path: "main > p", x: 0.5, y: 0, label: "the intro" } });
    expect(t.anchor).toEqual({ file: "index.html", path: "main > p", x: 0.5, y: 0, label: "the intro" });
    refused(() => start(id, bob, { anchor: { x: 0.5 } }), "invalid");
  });

  test("a person's display name is shown", async () => {
    const id = await make();
    recordPerson(db, "bob", "Bob Builder", null, []);
    expect(start(id).comments[0]!.author.display).toBe("Bob Builder");
  });
});

describe("reply", () => {
  test("an agent's reply names the person it acts for and ends the waiting", async () => {
    const id = await make();
    const t = start(id, carol, { then: "agent" });
    const after = reply(db, bot, id, t.id, { text: "done" });
    expect(after.comments[1]!.author).toEqual({ kind: "agent", name: "bot", for: "bob", display: "bot (agent of bob)" });
    expect(after.waiting).toBe(false);
  });

  test("an agent named like another person is shown with the person it acts for, by their display name", async () => {
    const id = await make();
    recordPerson(db, "carol", "Carol Sands", null, []);
    const t = start(id);
    const after = reply(db, { kind: "agent", name: "bob", actsFor: "carol" }, id, t.id, { text: "Yes, ship it." });
    expect(after.comments[1]!.author).toEqual({ kind: "agent", name: "bob", for: "carol", display: "bob (agent of Carol Sands)" });
  });

  test("a person's reply leaves the waiting; then: agent sets it", async () => {
    const id = await make();
    const t = start(id, carol, { then: "agent" });
    expect(reply(db, bob, id, t.id, { text: "me too" }).waiting).toBe(true);
    const u = start(id);
    expect(reply(db, bob, id, u.id, { text: "for an agent", then: "agent" }).waiting).toBe(true);
    refused(() => reply(db, bob, id, u.id, { text: "x", then: "model" }), "invalid");
  });

  test("a reply to a resolved thread reopens it", async () => {
    const id = await make();
    const t = start(id);
    changeThread(db, carol, id, t.id, { resolved: true });
    expect(reply(db, bob, id, t.id, { text: "not yet" }).resolved).toBeNull();
  });

  test("a reply to a missing thread is not_found", async () => {
    const id = await make();
    refused(() => reply(db, bob, id, "7", { text: "x" }), "not_found");
  });
});

describe("changeThread", () => {
  test("resolved: true records who and when; false clears both", async () => {
    const id = await make();
    const t = start(id);
    const before = Date.now();
    const resolved = changeThread(db, carol, id, t.id, { resolved: true }).resolved!;
    expect(resolved.by).toBe("carol");
    expect(Date.parse(resolved.at)).toBeGreaterThanOrEqual(before - 1);
    expect(changeThread(db, bot, id, t.id, { resolved: true }).resolved!.by).toBe("agent:bot");
    expect(changeThread(db, carol, id, t.id, { resolved: false }).resolved).toBeNull();
  });

  test("resolving a waiting thread ends its waiting, everywhere it is read; reopening does not bring it back", async () => {
    const id = await make();
    const t = start(id, bob, { then: "agent" });
    expect(changeThread(db, bob, id, t.id, { resolved: true }).waiting).toBe(false);
    expect(readThread(db, bob, id, t.id).waiting).toBe(false);
    expect(listThreads(db, bob, id, "all").map((x) => x.waiting)).toEqual([false]);
    expect(listThreads(db, bob, id, "resolved").map((x) => x.waiting)).toEqual([false]);
    expect(listThreads(db, bob, id, "waiting")).toEqual([]);
    expect(waitingThreads(db, bot)).toEqual([]);
    expect(changeThread(db, bob, id, t.id, { resolved: false }).waiting).toBe(false);
    expect(readThread(db, bob, id, t.id).waiting).toBe(false);
  });

  test("asking a thread to wait while resolving it is invalid, and nothing is stored or announced", async () => {
    const id = await make();
    const t = start(id);
    const seen: ChangeEvent[] = [];
    const off = onChange((_, e) => seen.push(e));
    try {
      refused(() => changeThread(db, bob, id, t.id, { resolved: true, waiting: true }), "invalid", /resolved thread cannot wait.*reopen/);
    } finally {
      off();
    }
    expect(seen).toEqual([]);
    expect(readThread(db, bob, id, t.id)).toMatchObject({ resolved: null, waiting: false, updatedAt: t.updatedAt });
  });

  test("asking a resolved thread to wait is invalid, and nothing is stored or announced", async () => {
    const id = await make();
    const t = start(id);
    const resolved = changeThread(db, bob, id, t.id, { resolved: true });
    const seen: ChangeEvent[] = [];
    const off = onChange((_, e) => seen.push(e));
    try {
      refused(() => changeThread(db, bob, id, t.id, { waiting: true }), "invalid", /resolved thread cannot wait.*reopen/);
    } finally {
      off();
    }
    expect(seen).toEqual([]);
    expect(readThread(db, bob, id, t.id)).toMatchObject({ resolved: resolved.resolved, waiting: false, updatedAt: resolved.updatedAt });
    expect(listThreads(db, bob, id, "waiting")).toEqual([]);
  });

  test("reopening and waiting in one change is allowed; waiting: false on a resolved thread is too", async () => {
    const id = await make();
    const t = start(id);
    changeThread(db, bob, id, t.id, { resolved: true });
    expect(changeThread(db, bob, id, t.id, { resolved: true, waiting: false })).toMatchObject({ waiting: false });
    const reopened = changeThread(db, bob, id, t.id, { resolved: false, waiting: true });
    expect(reopened).toMatchObject({ resolved: null, waiting: true });
    expect(listThreads(db, bob, id, "waiting").map((x) => x.id)).toEqual([t.id]);
  });

  test("anything but a boolean is invalid, and so is no change at all", async () => {
    const id = await make();
    const t = start(id);
    for (const value of ["true", 1, null]) {
      refused(() => changeThread(db, bob, id, t.id, { resolved: value }), "invalid");
      refused(() => changeThread(db, bob, id, t.id, { waiting: value }), "invalid");
    }
    refused(() => changeThread(db, bob, id, t.id, {}), "invalid");
  });
});

describe("delete", () => {
  test("a thread goes by its starter, an agent acting for them or an admin, never another commenter", async () => {
    const id = await make();
    const threads = [start(id), start(id), start(id), start(id)];
    refused(() => removeThread(db, carol, id, threads[0]!.id), "forbidden");
    expect(readThread(db, carol, id, threads[0]!.id).canDelete).toBe(false);
    for (const [viewer, t] of [[bob, threads[0]!], [bot, threads[1]!], [dave, threads[2]!], [erin, threads[3]!]] as const) {
      expect(readThread(db, viewer, id, t.id).canDelete).toBe(true);
      removeThread(db, viewer, id, t.id);
      refused(() => readThread(db, bob, id, t.id), "not_found");
    }
    expect(count("comment_threads")).toBe(0);
    expect(count("comments")).toBe(0);
  });

  test("a reply goes by its author or an admin, never another commenter; the first comment never alone", async () => {
    const id = await make();
    const t = start(id);
    refused(() => removeComment(db, bob, id, t.id, t.comments[0]!.id), "invalid", /delete the thread instead/);
    const r1 = reply(db, carol, id, t.id, { text: "one" }).comments[1]!;
    const r2 = reply(db, carol, id, t.id, { text: "two" }).comments[2]!;
    const r3 = reply(db, bot, id, t.id, { text: "three" }).comments[3]!;
    const flags = (viewer: Viewer) => readThread(db, viewer, id, t.id).comments.map((c) => c.canDelete);
    expect(flags(bob)).toEqual([false, false, false, true]); // the agent acts for bob
    expect(flags(carol)).toEqual([false, true, true, false]);
    expect(flags(dave)).toEqual([false, true, true, true]);
    refused(() => removeComment(db, bob, id, t.id, r1.id), "forbidden");
    expect(removeComment(db, carol, id, t.id, r1.id).comments.map((c) => c.id)).not.toContain(r1.id);
    expect(removeComment(db, dave, id, t.id, r2.id).count).toBe(2);
    expect(removeComment(db, bob, id, t.id, r3.id).count).toBe(1);
    refused(() => removeComment(db, bob, id, t.id, r3.id), "not_found");
  });
});

describe("text", () => {
  test.each([
    ["empty", ""],
    ["blank", "   \n\t"],
    ["4097 bytes", "a".repeat(4095) + "é"],
    ["a bell", "ding\u0007"],
    ["a lone carriage return", "a\rb"],
    ["a number", 42],
    ["missing", undefined],
  ])("%s is invalid", (_, text) => refused(() => checkedText(text), "invalid"));

  test("4096 bytes is kept; CRLF is stored as LF; tabs and newlines stay", async () => {
    expect(checkedText("a".repeat(4094) + "é")).toHaveLength(4095);
    expect(checkedText("a\r\nb")).toBe("a\nb");
    expect(checkedText("\tx\ny")).toBe("\tx\ny");
    const id = await make();
    expect(start(id, bob, { text: "a\r\nb" }).comments[0]!.text).toBe("a\nb");
    refused(() => start(id, bob, { text: "" }), "invalid");
  });
});

describe("anchor", () => {
  const at = (n: number, unit = "a") => unit.repeat(n);

  test("each limit at its size is kept and one past it is invalid", () => {
    const L = ANCHOR_LIMITS;
    const base = { path: "p" };
    expect(checkedAnchor({ ...base, file: at(L.fileBytes) }).file).toHaveLength(L.fileBytes);
    refused(() => checkedAnchor({ ...base, file: at(L.fileBytes - 1) + "é" }), "invalid"); // 513 bytes
    expect(checkedAnchor({ path: at(L.pathBytes) }).path).toHaveLength(L.pathBytes);
    refused(() => checkedAnchor({ path: at(L.pathBytes + 1) }), "invalid");
    expect(checkedAnchor({ ...base, label: at(L.labelBytes - 2) + "é" }).label).toHaveLength(L.labelBytes - 1);
    refused(() => checkedAnchor({ ...base, label: at(L.labelBytes - 1) + "é" }), "invalid");
    // Characters, not bytes: 256 two-byte letters are kept.
    expect(checkedAnchor({ quote: { exact: at(L.exactChars, "é") } }).quote!.exact).toHaveLength(L.exactChars);
    refused(() => checkedAnchor({ quote: { exact: at(L.exactChars + 1) } }), "invalid");
    const ctx = at(L.contextChars, "é");
    expect(checkedAnchor({ quote: { exact: "x", prefix: ctx, suffix: ctx } }).quote).toEqual({ exact: "x", prefix: ctx, suffix: ctx });
    refused(() => checkedAnchor({ quote: { exact: "x", prefix: at(L.contextChars + 1) } }), "invalid");
    refused(() => checkedAnchor({ quote: { exact: "x", suffix: at(L.contextChars + 1) } }), "invalid");
  });

  test.each([
    ["an unknown key", { path: "p", colour: "red" }],
    ["x past 1", { path: "p", x: 1.5 }],
    ["y below 0", { path: "p", y: -0.1 }],
    ["x as a string", { path: "p", x: "0" }],
    ["x not finite", { path: "p", x: Number.NaN }],
    ["neither path nor quote", { file: "index.html", label: "here" }],
    ["an empty path", { path: "" }],
    ["an empty file", { path: "p", file: "" }],
    ["a quote with no exact", { quote: { prefix: "a" } }],
    ["a quote with an empty exact", { quote: { exact: "" } }],
    ["a quote with an unknown key", { quote: { exact: "x", near: "y" } }],
    ["a quote that is a string", { quote: "x" }],
    ["a label that is a number", { path: "p", label: 3 }],
    ["a label with an escape sequence", { path: "p", label: "plain \u001b[31mred" }],
    ["a label with a newline", { path: "p", label: "one\ntwo" }],
    ["a label with a tab", { path: "p", label: "one\ttwo" }],
    ["a label with a C1 control", { path: "p", label: "one\u0085two" }],
    ["a string", "main > p"],
    ["an array", [{ path: "p" }]],
    ["null", null],
  ])("%s is invalid", (_, raw) => refused(() => checkedAnchor(raw), "invalid"));

  test("a quote alone is kept, with file index.html, empty context and the quote as its label", () => {
    expect(checkedAnchor({ quote: { exact: "the words" } })).toEqual({
      file: "index.html", quote: { exact: "the words", prefix: "", suffix: "" }, label: "the words",
    });
  });

  test("a quote sent with no label is named by its first 60 characters, counted by code points", () => {
    const quote = (exact: string) => ({ quote: { exact } });
    expect(checkedAnchor(quote("a".repeat(100))).label).toBe("a".repeat(60));
    expect(checkedAnchor(quote("a".repeat(60))).label).toBe("a".repeat(60));
    expect(labelFor("a".repeat(59) + "😀😀")).toBe("a".repeat(59) + "😀"); // a pair of UTF-16 units is one character, never cut
    expect(checkedAnchor({ ...quote("the words"), label: "my label" }).label).toBe("my label");
    expect(checkedAnchor({ ...quote("the words"), label: "" }).label).toBe(""); // sent empty is sent, not left out
    expect(checkedAnchor({ path: "main > p" }).label).toBe(""); // no quote to name it by
  });

  test("a label made from a quote is one line: each run of white space or control characters in the quote is one space", () => {
    const across = "the end of one line\n\t  and the start\u0000\u001b of the next";
    expect(labelFor(across)).toBe("the end of one line and the start of the next");
    expect(checkedAnchor({ path: "p", quote: { exact: across }, label: labelFor(across) }).label).toBe(labelFor(across));
    expect(checkedAnchor({ quote: { exact: "two\r\nlines" } }).label).toBe("two lines");
    expect(checkedText("a comment's text\n\tkeeps its lines and tabs")).toBe("a comment's text\n\tkeeps its lines and tabs");
  });

  test("a label made from a quote never passes the label's byte limit", () => {
    const L = ANCHOR_LIMITS;
    for (const unit of ["é", "字", "😀"]) {
      const label = labelFor(unit.repeat(100));
      expect(new TextEncoder().encode(label).length).toBeLessThanOrEqual(L.labelBytes);
      expect(label).toBe(unit.repeat(Array.from(label).length));
      expect(Array.from(label).length).toBeLessThanOrEqual(60);
    }
    expect(Array.from(labelFor("é".repeat(100)))).toHaveLength(60);
    expect(checkedAnchor({ quote: { exact: "字".repeat(100) } }).label).toBe("字".repeat(42)); // 126 bytes; a 43rd would be 129
  });
});

describe("ceilings", () => {
  test("one thread past the ceiling and one comment past it are limit, and nothing is stored", async () => {
    const saved = { ...LIMITS };
    try {
      LIMITS.threads = 2;
      LIMITS.comments = 2;
      const id = await make();
      const t = start(id);
      changeThread(db, bob, id, start(id).id, { resolved: true }); // resolved threads count
      refused(() => start(id), "limit");
      expect(count("comment_threads")).toBe(2);
      expect(count("comments")).toBe(2);
      reply(db, bob, id, t.id, { text: "second" });
      refused(() => reply(db, bob, id, t.id, { text: "third" }), "limit");
      expect(readThread(db, bob, id, t.id).count).toBe(2);
      expect(count("comments")).toBe(3);
    } finally {
      Object.assign(LIMITS, saved);
    }
  });
});

describe("events", () => {
  test("each write emits one comments event for its artifact after it is stored; a removed thread is gone", async () => {
    const id = await make();
    const seen: { artifact: string; e: ChangeEvent; stored: boolean; inTransaction: boolean }[] = [];
    const threadStored = (e: ChangeEvent) =>
      e.type === "comments" && db.query("SELECT 1 FROM comment_threads WHERE id = ?").get(e.thread) !== null;
    const off = onChange((artifact, e) => {
      if (e.type === "comments") seen.push({ artifact, e, stored: threadStored(e), inTransaction: db.inTransaction });
    });
    try {
      const t = start(id);
      const r = reply(db, bob, id, t.id, { text: "r" }).comments[1]!;
      changeThread(db, bob, id, t.id, { resolved: true });
      removeComment(db, bob, id, t.id, r.id);
      listThreads(db, bob, id, "all");
      readThread(db, bob, id, t.id);
      removeThread(db, bob, id, t.id);
      expect(seen).toEqual([
        ...Array.from({ length: 4 }, () => ({ artifact: id, e: { type: "comments" as const, thread: t.id }, stored: true, inTransaction: false })),
        { artifact: id, e: { type: "comments" as const, thread: t.id, gone: true as const }, stored: false, inTransaction: false },
      ]);
      seen.length = 0;
      refused(() => start(id, bob, { text: "" }), "invalid");
      refused(() => removeThread(db, carol, id, start(id).id), "forbidden");
      expect(seen).toHaveLength(1); // the start alone
    } finally {
      off();
    }
  });
});

describe("listThreads", () => {
  test("oldest first, each with its first comment only and the whole count, filtered by show", async () => {
    const id = await make();
    const a = start(id, bob, { text: "first" });
    reply(db, carol, id, a.id, { text: "second" });
    const b = start(id, carol, { then: "agent" });
    const c = start(id);
    changeThread(db, bob, id, c.id, { resolved: true });
    const all = listThreads(db, bob, id, "all");
    expect(all.map((t) => t.n)).toEqual([1, 2, 3]);
    expect(all[0]!.comments.map((x) => x.text)).toEqual(["first"]);
    expect(all[0]!.count).toBe(2);
    expect(listThreads(db, bob, id, "open").map((t) => t.id)).toEqual([a.id, b.id]);
    expect(listThreads(db, bob, id, "resolved").map((t) => t.id)).toEqual([c.id]);
    expect(listThreads(db, bob, id, "waiting").map((t) => t.id)).toEqual([b.id]);
    refused(() => listThreads(db, bob, id, "everything" as "all"), "invalid");
  });

  test("readThread gives every comment, oldest first", async () => {
    const id = await make();
    const t = start(id, bob, { text: "one" });
    reply(db, carol, id, t.id, { text: "two" });
    reply(db, bob, id, t.id, { text: "three" });
    expect(readThread(db, bob, id, "1").comments.map((c) => c.text)).toEqual(["one", "two", "three"]);
  });
});

describe("waitingThreads", () => {
  test("lists waiting open threads across artifacts the viewer may comment on, none from view-only ones", async () => {
    const one = await make();
    const two = await make();
    const viewOnly = await make([{ principal: "user:bob", level: "view" }]);
    const a = start(one, carol, { then: "agent" });
    start(one, carol);
    const b = start(two, erin, { then: "agent" });
    start(viewOnly, erin, { then: "agent" });
    const resolved = start(two, erin, { then: "agent" });
    changeThread(db, erin, two, resolved.id, { resolved: true });
    const waiting = waitingThreads(db, bot);
    expect(waiting.map((w) => [w.artifact.id, w.thread.id])).toEqual([[one, a.id], [two, b.id]]);
    expect(waiting[0]!.artifact.title).toBe("Untitled");
    expect(waiting[0]!.thread.comments).toHaveLength(1);
  });
});

describe("the answer part of a view", () => {
  test("is built from a row's state: stop for the asker or an admin, ask again for the asker in person, the error for the asker", async () => {
    const id = await make();
    const t = start(id);
    const add = (seq: number, state: string, error: string | null) => {
      const cid = `c${seq}`;
      db.query(
        "INSERT INTO comments (id, thread_id, seq, kind, author, acting_for, text, created_at, state, error) VALUES (?, ?, ?, 'model', 'lan/m', 'bob', 'x', ?, ?, ?)",
      ).run(cid, t.id, seq, new Date().toISOString(), state, error);
      return cid;
    };
    add(2, "answering", null);
    add(3, "failed", "the provider stopped answering");
    add(4, "done", null);
    const answers = (viewer: Viewer) => readThread(db, viewer, id, t.id).comments.slice(1).map((c) => c.answer);
    expect(readThread(db, bob, id, t.id).comments[1]!.author).toEqual({ kind: "model", name: "lan/m", for: "bob", display: "lan/m" });
    expect(answers(bob)).toEqual([
      { state: "answering", canStop: true, canAskAgain: false },
      { state: "failed", error: "the provider stopped answering", canStop: false, canAskAgain: true },
      { state: "done", canStop: false, canAskAgain: false },
    ]);
    expect(answers(bot)).toEqual([
      { state: "answering", canStop: true, canAskAgain: false },
      { state: "failed", error: "the provider stopped answering", canStop: false, canAskAgain: false },
      { state: "done", canStop: false, canAskAgain: false },
    ]);
    expect(answers(carol)).toEqual([
      { state: "answering", canStop: false, canAskAgain: false },
      { state: "failed", canStop: false, canAskAgain: false },
      { state: "done", canStop: false, canAskAgain: false },
    ]);
    expect(answers(dave).map((a) => a!.canStop)).toEqual([true, false, false]);
    expect(readThread(db, bob, id, t.id).comments.slice(1).map((c) => c.canDelete)).toEqual([true, true, true]);
  });

  test("an edit answer carries mode and edit fields; canRevert and canAskAgain require files.write and current version", async () => {
    const id = await make();
    const t = start(id);
    const now = new Date().toISOString();
    const addEdit = (seq: number, actingFor: string, state: string, toV: number | null, revV: number | null) => {
      db.query(
        `INSERT INTO comments (id, thread_id, seq, kind, author, acting_for, text, created_at, state, mode, edit_file, edit_from_version, edit_to_version, reverted_to_version)
         VALUES (?, ?, ?, 'model', 'lan/m', ?, 'Edited', ?, ?, 'edit', 'index.html', 1, ?, ?)`,
      ).run(`e${seq}`, t.id, seq, actingFor, now, state, toV, revV);
    };
    addEdit(2, "dave", "done", 1, null); // published at current version (1)
    addEdit(3, "dave", "done", 1, 2); // already reverted
    addEdit(4, "bob", "failed", null, null); // asker is bob (comment only, not editor)
    addEdit(5, "dave", "failed", null, null); // asker is dave (admin)

    const forDave = readThread(db, dave, id, t.id).comments.slice(1).map((c) => c.answer);
    expect(forDave).toEqual([
      { state: "done", mode: "edit", canStop: false, canAskAgain: false, edit: { file: "index.html", fromVersion: 1, toVersion: 1, revertedToVersion: null, canRevert: true } },
      { state: "done", mode: "edit", canStop: false, canAskAgain: false, edit: { file: "index.html", fromVersion: 1, toVersion: 1, revertedToVersion: 2, canRevert: false } },
      { state: "failed", mode: "edit", canStop: false, canAskAgain: false, edit: { file: "index.html", fromVersion: 1, toVersion: null, revertedToVersion: null, canRevert: false } },
      { state: "failed", mode: "edit", canStop: false, canAskAgain: true, edit: { file: "index.html", fromVersion: 1, toVersion: null, revertedToVersion: null, canRevert: false } },
    ]);
    const forBob = readThread(db, bob, id, t.id).comments.slice(1).map((c) => c.answer);
    expect(forBob[0]!.edit!.canRevert).toBe(false); // commenter cannot revert
    expect(forBob[2]!.canAskAgain).toBe(false); // commenter who lost edit rights cannot ask again on an edit
    // Once a newer version exists, canRevert turns false even for an admin.
    db.query("UPDATE artifacts SET current_version = 2 WHERE id = ?").run(id);
    expect(readThread(db, dave, id, t.id).comments[1]!.answer!.edit!.canRevert).toBe(false);
  });
});

describe("the artifact's life", () => {
  test("a trashed artifact answers not_found", async () => {
    const id = await make();
    const t = start(id);
    trashArtifact(db, id);
    refused(() => readThread(db, erin, id, t.id), "not_found");
    refused(() => listThreads(db, erin, id, "all"), "not_found");
    expect(openCounts(db, erin, [id])).toEqual(new Map());
  });

  test("deleting the artifact's row removes its threads, comments and counter", async () => {
    const id = await make();
    reply(db, bob, id, start(id).id, { text: "r" });
    start(id);
    expect([count("comment_threads"), count("comments"), count("comment_counters")]).toEqual([2, 3, 1]);
    db.query("DELETE FROM artifacts WHERE id = ?").run(id);
    expect([count("comment_threads"), count("comments"), count("comment_counters")]).toEqual([0, 0, 0]);
  });
});
