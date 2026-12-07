// The comments routes over HTTP against a real server: each route's status and shape, the 404 that a
// viewer below comment gets on every one of them (the body of an unknown artifact), an agent token's
// thread, the cross-site refusal, the open count on the artifact and the gallery list, and the waiting
// list's links. The rules themselves are pinned in comments.test.ts.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ANSWERS, answersSettled } from "../src/domain/comments/answers";
import { addInstanceProvider } from "../src/domain/models/providers";
import { setChoice } from "../src/domain/models/roles";
import { createAgentToken } from "../src/domain/tokens";
import { fakeProvider } from "./support/fake-provider";
import { GATEWAY, publish, start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

const as = (name: string) => ({ ...GATEWAY, "Remote-User": name });
const bob = as("bob"); // the owner
const alice = as("alice"); // view
const nobody = as("nobody"); // no access

const fake = fakeProvider();
const SAVED_ANSWERS = { ...ANSWERS };
let r: Running;
let bot: Record<string, string>;
beforeAll(async () => {
  r = await start();
  bot = { Authorization: `Bearer ${createAgentToken(r.srv.db, "bot", "bob")}` };
  const providerId = addInstanceProvider(r.srv.db, r.cfg, { name: "fake", baseUrl: fake.url, api: "openai-chat", key: "sk-test-0123456789" }).id;
  setChoice(r.srv.db, "bob", "current", { providerId, model: "the-model", level: null });
  ANSWERS.pieceMs = 20;
});
afterAll(async () => {
  await stop(r); // its stop ends any answer still running
  Object.assign(ANSWERS, SAVED_ANSWERS);
  fake.stop();
});

function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
  return fetch(`${r.app}${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function okJson(res: Response, status = 200): Promise<any> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}

// An artifact of bob's that alice may only view.
async function make(): Promise<string> {
  const id = await publish(r, "<title>Notes</title><p>x</p>");
  await okJson(await call("PUT", `/api/artifacts/${id}/grants`, bob, { grants: [{ principal: "user:alice", level: "view" }] }));
  return id;
}

const startOn = async (id: string, headers: Record<string, string> = bob, body: Record<string, unknown> = {}) =>
  (await okJson(await call("POST", `/api/artifacts/${id}/comments`, headers, { text: "hello", version: 1, ...body }), 201)).thread;

describe("the routes", () => {
  test("start, list, read, reply, resolve, delete a reply and the thread, each with its status and shape", async () => {
    const id = await make();
    const anchor = { path: "p", label: "the paragraph" };
    const thread = await startOn(id, bob, { anchor });
    expect(thread).toMatchObject({ n: 1, version: 1, anchor: { file: "index.html", path: "p", label: "the paragraph" }, waiting: false, count: 1 });
    expect(thread.comments[0]).toMatchObject({ text: "hello", author: { kind: "person", name: "bob" } });

    const listed = await okJson(await call("GET", `/api/artifacts/${id}/comments`, bob));
    expect(listed.threads.map((t: { id: string }) => t.id)).toEqual([thread.id]);

    expect((await okJson(await call("GET", `/api/artifacts/${id}/comments/1`, bob))).thread.id).toBe(thread.id);
    expect((await okJson(await call("GET", `/api/artifacts/${id}/comments/${thread.id}`, bob))).thread.n).toBe(1);

    const replied = (await okJson(await call("POST", `/api/artifacts/${id}/comments/1/replies`, bob, { text: "more", then: "agent" }), 201)).thread;
    expect(replied.comments.map((c: { text: string }) => c.text)).toEqual(["hello", "more"]);
    expect(replied.waiting).toBe(true);

    const resolved = (await okJson(await call("PATCH", `/api/artifacts/${id}/comments/1`, bob, { resolved: true }))).thread;
    expect(resolved.resolved.by).toBe("bob");
    expect((await okJson(await call("GET", `/api/artifacts/${id}/comments`, bob))).threads).toEqual([]);
    expect((await okJson(await call("GET", `/api/artifacts/${id}/comments?show=resolved`, bob))).threads).toHaveLength(1);
    expect((await okJson(await call("GET", `/api/artifacts/${id}/comments?show=all`, bob))).threads).toHaveLength(1);
    expect((await okJson(await call("GET", `/api/artifacts/${id}/comments?show=waiting`, bob))).threads).toEqual([]);

    const replyId = replied.comments[1].id;
    const trimmed = (await okJson(await call("DELETE", `/api/artifacts/${id}/comments/1/replies/${replyId}`, bob))).thread;
    expect(trimmed.comments.map((c: { text: string }) => c.text)).toEqual(["hello"]);

    expect(await okJson(await call("DELETE", `/api/artifacts/${id}/comments/1`, bob))).toEqual({ deleted: true });
    expect((await call("GET", `/api/artifacts/${id}/comments/1`, bob)).status).toBe(404);
  });

  test("show=nope is 400, and a domain refusal keeps its status", async () => {
    const id = await make();
    expect((await call("GET", `/api/artifacts/${id}/comments?show=nope`, bob)).status).toBe(400);
    const empty = await call("POST", `/api/artifacts/${id}/comments`, bob, { text: " ", version: 1 });
    expect(((await okJson(empty, 400)) as { error: { code: string } }).error.code).toBe("invalid");
    const t = await startOn(id);
    const wait = await call("PATCH", `/api/artifacts/${id}/comments/${t.n}`, bob, { resolved: true, waiting: true });
    expect(((await okJson(wait, 400)) as { error: { code: string; message: string } }).error).toMatchObject({
      code: "invalid", message: expect.stringMatching(/resolved thread cannot wait.*reopen/),
    });
  });

  test("at view and with no access every comments route answers 404 with the body of an unknown artifact", async () => {
    const id = await make();
    const t = await startOn(id);
    const replyId = (await okJson(await call("POST", `/api/artifacts/${id}/comments/1/replies`, bob, { text: "r" }), 201)).thread.comments[1].id;
    const routes = (artifact: string): [string, string, unknown?][] => [
      ["GET", `/api/artifacts/${artifact}/comments`],
      ["GET", `/api/artifacts/${artifact}/comments?show=nope`],
      ["POST", `/api/artifacts/${artifact}/comments`, { text: "hi", version: 1 }],
      ["GET", `/api/artifacts/${artifact}/comments/${t.id}`],
      ["PATCH", `/api/artifacts/${artifact}/comments/1`, { resolved: true }],
      ["DELETE", `/api/artifacts/${artifact}/comments/1`],
      ["POST", `/api/artifacts/${artifact}/comments/1/replies`, { text: "hi" }],
      ["DELETE", `/api/artifacts/${artifact}/comments/1/replies/${replyId}`],
      ["POST", `/api/artifacts/${artifact}/comments/1/answers/${replyId}/stop`],
      ["POST", `/api/artifacts/${artifact}/comments/1/answers/${replyId}/retry`, { version: 1 }],
      ["POST", `/api/artifacts/${artifact}/comments/1/answers/${replyId}/revert`],
    ];
    const answer = async (headers: Record<string, string>, [method, path, body]: [string, string, unknown?]) => {
      const res = await call(method, path, headers, body);
      return { status: res.status, body: await res.text() };
    };
    const [known, unknownRoutes] = [routes(id), routes("no-such-artifact")];
    for (let i = 0; i < known.length; i++) {
      const unknown = await answer(bob, unknownRoutes[i]!);
      expect(unknown.status).toBe(404);
      for (const who of [alice, nobody]) expect(await answer(who, known[i]!)).toEqual(unknown);
    }
    // Nothing they sent was stored: one thread, still open, with its two comments.
    const { threads } = await okJson(await call("GET", `/api/artifacts/${id}/comments?show=all`, bob));
    expect(threads).toHaveLength(1);
    expect(threads[0].resolved).toBeNull();
    expect(threads[0].count).toBe(2);
  });

  test("an agent token starts a thread, replies as the agent and resolves", async () => {
    const id = await make();
    const t = await startOn(id, bot, { then: "agent" });
    expect(t.comments[0].author).toMatchObject({ kind: "agent", name: "bot", for: "bob" });
    const replied = (await okJson(await call("POST", `/api/artifacts/${id}/comments/${t.n}/replies`, bot, { text: "done" }), 201)).thread;
    expect(replied.comments[1].author).toMatchObject({ kind: "agent", name: "bot", for: "bob" });
    expect(replied.waiting).toBe(false);
    const resolved = (await okJson(await call("PATCH", `/api/artifacts/${id}/comments/${t.n}`, bot, { resolved: true }))).thread;
    expect(resolved.resolved.by).toBe("agent:bot");
  });

  test("a write from another site is refused as other writes are, and nothing is stored", async () => {
    const id = await make();
    const res = await call("POST", `/api/artifacts/${id}/comments`, { ...bob, Origin: "https://evil.example" }, { text: "hi", version: 1 });
    expect(((await okJson(res, 403)) as { error: { code: string } }).error.code).toBe("cross_site");
    expect((await okJson(await call("GET", `/api/artifacts/${id}/comments?show=all`, bob))).threads).toEqual([]);
  });
});

describe("the open count", () => {
  test("is on the artifact and the list for a commenter, and absent for a viewer at view", async () => {
    const id = await make();
    await startOn(id);
    await startOn(id);
    const third = await startOn(id);
    await okJson(await call("PATCH", `/api/artifacts/${id}/comments/${third.n}`, bob, { resolved: true }));

    expect((await okJson(await call("GET", `/api/artifacts/${id}`, bob))).openComments).toBe(2);
    const mine = (await okJson(await call("GET", "/api/artifacts?scope=mine", bob))).items.find((a: { id: string }) => a.id === id);
    expect(mine.openComments).toBe(2);

    expect("openComments" in (await okJson(await call("GET", `/api/artifacts/${id}`, alice)))).toBe(false);
    const shared = (await okJson(await call("GET", "/api/artifacts?scope=shared", alice))).items.find((a: { id: string }) => a.id === id);
    expect(shared).toBeDefined();
    expect("openComments" in shared).toBe(false);
  });
});

describe("the waiting list", () => {
  test("gives each waiting thread with its artifact's id, title and url", async () => {
    const id = await make();
    const t = await startOn(id, bob, { then: "agent" });
    const { items } = await okJson(await call("GET", "/api/comments/waiting", bot));
    const item = items.find((i: { thread: { id: string } }) => i.thread.id === t.id);
    expect(item.artifact).toEqual({ id, title: "Notes", url: `${r.cfg.publicAppOrigin}/a/${id}` });
    expect(item.thread.comments).toHaveLength(1);
  });
});

describe("Send to Model", () => {
  const thread = async (id: string, n: number) => (await okJson(await call("GET", `/api/artifacts/${id}/comments/${n}`, bob))).thread;

  test("then model on a new thread and on a reply: the person's comment and the model's empty answer, which then arrives", async () => {
    fake.reset();
    const id = await make();
    const t = await startOn(id, bob, { then: "model" });
    expect(t.comments).toHaveLength(2);
    expect(t.comments[1]).toMatchObject({ text: "", author: { kind: "model", name: "fake/the-model", for: "bob" }, answer: { state: "answering", canStop: true } });
    await answersSettled();
    expect((await thread(id, t.n)).comments[1]).toMatchObject({ text: "Hello", answer: { state: "done" } });

    const res = await call("POST", `/api/artifacts/${id}/comments/${t.n}/replies`, bob, { text: "more", then: "model", version: 1 });
    const replied = (await okJson(res, 201)).thread;
    expect(replied.comments.map((c: { author: { kind: string } }) => c.author.kind)).toEqual(["person", "model", "person", "model"]);
    await answersSettled();
    expect((await thread(id, t.n)).comments[3].answer.state).toBe("done");
  });

  test("stop and retry answer with the thread", async () => {
    fake.reset();
    fake.setMode("drip");
    const id = await make();
    const t = await startOn(id, bob, { then: "model" });
    const answerId = t.comments[1].id;
    const deadline = Date.now() + 5000;
    while ((await thread(id, t.n)).comments[1].text !== "Hel") {
      if (Date.now() > deadline) throw new Error("timed out waiting for the first piece of the answer");
      await Bun.sleep(5);
    }
    const stopped = (await okJson(await call("POST", `/api/artifacts/${id}/comments/${t.n}/answers/${answerId}/stop`, bob))).thread;
    expect(stopped.comments[1]).toMatchObject({ id: answerId, text: "Hel", answer: { state: "stopped", canAskAgain: true } });
    await answersSettled();

    fake.setMode("normal");
    const again = (await okJson(await call("POST", `/api/artifacts/${id}/comments/${t.id}/answers/${answerId}/retry`, bob, { version: 1 }))).thread;
    expect(again.comments[1]).toMatchObject({ id: answerId, text: "", answer: { state: "answering" } });
    await answersSettled();
    expect((await thread(id, t.n)).comments[1]).toMatchObject({ text: "Hello", answer: { state: "done" } });
  });

  test("then model from an agent token is 403 needs_person, and stores nothing", async () => {
    const id = await make();
    const res = await call("POST", `/api/artifacts/${id}/comments`, bot, { text: "hi", version: 1, then: "model" });
    expect(((await okJson(res, 403)) as { error: { code: string } }).error.code).toBe("needs_person");
    const t = await startOn(id);
    const reply = await call("POST", `/api/artifacts/${id}/comments/${t.n}/replies`, bot, { text: "hi", then: "model", version: 1 });
    expect(((await okJson(reply, 403)) as { error: { code: string } }).error.code).toBe("needs_person");
    expect((await okJson(await call("GET", `/api/artifacts/${id}/comments?show=all`, bob))).threads.map((x: { count: number }) => x.count)).toEqual([1]);
  });

  test("Edit page (then: edit) publishes v2, canEdit is reported on show, and revert publishes v3", async () => {
    const id = await make();
    const carol = as("carol");
    await okJson(await call("PUT", `/api/artifacts/${id}/grants`, bob, {
      grants: [{ principal: "user:alice", level: "view" }, { principal: "user:carol", level: "comment" }],
    }));
    expect((await okJson(await call("GET", `/api/artifacts/${id}`, bob))).canEdit).toBe(true);
    expect((await okJson(await call("GET", `/api/artifacts/${id}`, carol))).canEdit).toBe(false);
    expect((await okJson(await call("GET", `/api/artifacts/${id}`, alice))).canEdit).toBe(false);

    // Commenter is 403 forbidden for then: edit.
    const refused = await call("POST", `/api/artifacts/${id}/comments`, carol, { text: "edit", version: 1, then: "edit" });
    expect((await okJson(refused, 403)).error.code).toBe("forbidden");

    // Owner triggers edit -> publishes v2.
    fake.setCustomText("Changed x to y.\n<<<<<<< SEARCH\n<p>x</p>\n=======\n<p>y</p>\n>>>>>>> REPLACE");
    const t = await startOn(id, bob, { text: "Change x to y", then: "edit" });
    const editId = t.comments[1].id;
    await answersSettled();

    const after = await thread(id, t.n);
    expect(after.comments[1]).toMatchObject({
      text: "Changed x to y.",
      answer: { state: "done", mode: "edit", edit: { file: "index.html", fromVersion: 1, toVersion: 2, revertedToVersion: null, canRevert: true } },
    });
    expect((await okJson(await call("GET", `/api/artifacts/${id}`, bob))).artifact.currentVersion).toBe(2);

    // Older version edit is 409 conflict.
    const oldRes = await call("POST", `/api/artifacts/${id}/comments/${t.n}/replies`, bob, { text: "stale", version: 1, then: "edit" });
    expect((await okJson(oldRes, 409)).error.code).toBe("conflict");

    // Revert restores v1 as v3.
    const reverted = await okJson(await call("POST", `/api/artifacts/${id}/comments/${t.n}/answers/${editId}/revert`, bob));
    expect(reverted.version).toBe(3);
    expect(reverted.thread.comments[1].answer.edit).toMatchObject({ fromVersion: 1, toVersion: 2, revertedToVersion: 3, canRevert: false });

    // Second revert is 409 conflict.
    const again = await call("POST", `/api/artifacts/${id}/comments/${t.n}/answers/${editId}/revert`, bob);
    expect((await okJson(again, 409)).error.code).toBe("conflict");
  });
});
