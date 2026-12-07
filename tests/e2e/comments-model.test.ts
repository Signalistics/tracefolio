// End-to-end: Send to Model and Leave for an agent in the viewer's comments panel, in real headless Chrome
// against a real server whose instance provider is the fake one on this machine (bob's current model).
// The line under the buttons names the model; an answer grows live in every open view; Stop, Ask again,
// a failed and a cut answer; a thread left for an agent; and an answer's Markdown shown as elements.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { ANSWERS } from "../../src/domain/comments/answers";
import { addInstanceProvider } from "../../src/domain/models/providers";
import { setChoice } from "../../src/domain/models/roles";
import { createAgentToken } from "../../src/domain/tokens";
import { fakeProvider } from "../support/fake-provider";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
setDefaultTimeout(60_000);

const as = (name: string) => ({ ...GATEWAY, "Remote-User": name });
const bob = as("bob"); // the owner, whose current model is the fake's model-one
const alice = as("alice");
const AUTHOR = "fake/model-one"; // the answer's author: the model bob's current comes to
const SAVED_ANSWERS = { ...ANSWERS };

const fake = fakeProvider();
let r: Running;
let browser: Browser;
let providerId: string;

beforeAll(async () => {
  r = await start();
  // Two viewers are open at once in some tests: neither tab is put in the background (where it would draw
  // no frame and run its timers late).
  const args = ["--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"];
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true, args });
  providerId = addInstanceProvider(r.srv.db, r.cfg, { name: "fake", baseUrl: fake.url, api: "openai-chat", key: "sk-test-0123456789" }).id;
});

afterAll(async () => {
  await browser?.close();
  await stop(r); // its stop ends any answer still running
  Object.assign(ANSWERS, SAVED_ANSWERS);
  fake.stop();
});

afterEach(async () => {
  // Every answer a test starts has ended before it returns.
  const running = () => r.srv.db.query("SELECT count(*) AS n FROM comments WHERE state = 'answering'").get() as { n: number };
  const deadline = Date.now() + WAIT_MS;
  while (running().n > 0 && Date.now() < deadline) await Bun.sleep(50);
  expect(running().n).toBe(0);
  Object.assign(ANSWERS, SAVED_ANSWERS);
  r.srv.db.run("DELETE FROM model_roles");
  fake.reset();
});

const useFake = (person: string) => setChoice(r.srv.db, person, "current", { providerId, model: "model-one", level: null });

// ---- the server ----

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<any> {
  const res = await fetch(`${r.app}${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.ok, `${method} ${path}: ${text}`).toBe(true);
  return JSON.parse(text);
}

const grant = (id: string, level: string) => call("PUT", `/api/artifacts/${id}/grants`, bob, { grants: [{ principal: "user:alice", level }] });
const threadsOf = async (id: string) => (await call("GET", `/api/artifacts/${id}/comments?show=all`, bob)).threads;

// ---- the browser ----
//
// Clicks are made inside the page (a puppeteer click waits for the tab to draw a frame, which a tab not in
// front may never do), and waits ask the page on a timer, not on its animation frames, for the same reason.

type Tab = { page: Page; errors: string[] };

// A fresh tab on the artifact's viewer, signed in through the gateway (identity on app-origin requests only).
// With `slowReads`, each read of one thread answers the shell 300 ms late, and the tab counts the most
// reads of a thread out at once in window.__threadReads.most.
async function openViewer(id: string, headers: Record<string, string>, slowReads = false): Promise<Tab> {
  const page = await browser.newPage();
  const tab: Tab = { page, errors: [] };
  page.on("pageerror", (e) => tab.errors.push(String(e)));
  if (slowReads) {
    await page.evaluateOnNewDocument((origin: string) => {
      if (location.origin !== origin) return;
      const real = window.fetch.bind(window);
      const reads = { out: 0, most: 0 };
      Object.defineProperty(window, "__threadReads", { value: reads });
      (window as { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> }).fetch = async (input, init) => {
        const path = new URL(String(input), location.href).pathname;
        if ((init?.method ?? "GET") !== "GET" || !/^\/api\/artifacts\/[^/]+\/comments\/[^/]+$/.test(path)) return real(input, init);
        reads.most = Math.max(reads.most, ++reads.out);
        try {
          const res = await real(input, init);
          await new Promise((done) => setTimeout(done, 300));
          return res;
        } finally {
          reads.out--;
        }
      };
    }, r.app);
  }
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    void req.continue(req.url().startsWith(`${r.app}/`) ? { headers: { ...req.headers(), ...headers } } : undefined);
  });
  await page.goto(`${r.app}/a/${id}`);
  await waitFor(page, "the Comments button", () => document.querySelector<HTMLElement>("#folio-comments-toggle")?.hidden === false);
  return tab;
}

async function waitFor<A extends unknown[]>(page: Page, what: string, fn: (...args: A) => unknown, ...args: A): Promise<void> {
  try {
    await page.waitForFunction(fn as never, { timeout: WAIT_MS, polling: 50 }, ...(args as unknown as never[]));
  } catch {
    throw new Error(`timed out waiting for ${what}`);
  }
}

// Clicks the shown button with exactly this text inside the first element `scope` names, once there is one.
async function press(page: Page, scope: string, text: string): Promise<void> {
  await waitFor(page, `a "${text}" button in ${scope}`, (scope: string, text: string) => {
    const found = [...(document.querySelector(scope)?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.trim() === text && b.getClientRects().length > 0);
    found?.click();
    return found !== undefined;
  }, scope, text);
}

const card = (n: number) => `#folio-comments-list article[data-n="${n}"]`;
const answer = (n: number) => `${card(n)} .comment + .comment`; // the thread's second comment: the model's answer
const textOf = (page: Page, selector: string) => page.$eval(selector, (e) => e.textContent?.replace(/\s+/g, " ").trim() ?? "");
const hasButton = (page: Page, scope: string, text: string) => page.evaluate((scope: string, text: string) =>
  [...(document.querySelector(scope)?.querySelectorAll("button") ?? [])].some((b) => b.textContent?.trim() === text && b.getClientRects().length > 0), scope, text);

// Waits until the element `selector` names reads (white space folded) exactly `want`.
const untilText = (page: Page, selector: string, want: string) => waitFor(page, `"${want}" in ${selector}`, (s: string, w: string) =>
  document.querySelector(s)?.textContent?.replace(/\s+/g, " ").trim() === w, selector, want);
// Waits until the element `selector` names holds `want` somewhere in its text.
const untilHolds = (page: Page, selector: string, want: string) => waitFor(page, `"${want}" in ${selector}`, (s: string, w: string) =>
  document.querySelector(s)?.textContent?.includes(w) === true, selector, want);

// Clicks the element `selector` names, once there is one.
async function pressOn(page: Page, selector: string): Promise<void> {
  await waitFor(page, selector, (s: string) => {
    const found = document.querySelector<HTMLElement>(s);
    found?.click();
    return found !== null;
  }, selector);
}

async function openPanel(page: Page): Promise<void> {
  if ((await page.$eval("#folio-comments", (e) => (e as HTMLElement).hidden))) await pressOn(page, "#folio-comments-toggle");
  await waitFor(page, "the panel", () => (document.querySelector("#folio-comments")?.getClientRects().length ?? 0) > 0);
}

// Opens the new thread's box for the whole page and types `text` in it.
async function composeWhole(page: Page, text: string): Promise<void> {
  await pressOn(page, "#folio-comment");
  await press(page, "#folio-comment-hint", "Comment on the whole page");
  await page.waitForSelector("#folio-comments-list .composer textarea", { timeout: WAIT_MS });
  await page.type("#folio-comments-list .composer textarea", text);
}

// Opens thread `n` in the panel and types `text` in its box.
async function replyIn(page: Page, n: number, text: string): Promise<void> {
  await pressOn(page, `${card(n)} .where`); // already open: the click does nothing
  await page.waitForSelector(`${card(n)} .box textarea`, { timeout: WAIT_MS });
  await page.type(`${card(n)} .box textarea`, text);
}

// Keeps, in window.__answerTexts, each text the answer of thread `n` has shown, in order.
const recordAnswer = (page: Page, n: number) => page.evaluate((s: string) => {
  const texts: string[] = [];
  Object.defineProperty(window, "__answerTexts", { value: texts });
  new MutationObserver(() => {
    const text = document.querySelector(s)?.textContent;
    if (text !== undefined && text !== null && text !== texts.at(-1)) texts.push(text);
  }).observe(document.getElementById("folio-comments-list")!, { childList: true, subtree: true, characterData: true });
}, `${answer(n)} .text`);
const answerTexts = (page: Page) => page.evaluate(() => (window as unknown as { __answerTexts: string[] }).__answerTexts);

const PAGE = `<title>Plan</title><p id="first">First paragraph of the plan.</p>`;

describe("the line under the buttons", () => {
  test("names the model, says when it is remote, and with no model disables Send to Model and links to the Models page", async () => {
    useFake("bob");
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    const owner = await openViewer(id, bob);
    try {
      await composeWhole(owner.page, "draft");
      expect(await owner.page.$$eval("#folio-comments-list .composer .box-actions button:not([hidden])", (bs) => bs.map((b) => b.textContent)))
        .toEqual(["Comment", "Send to Model", "Edit page", "Leave for an agent", "Cancel"]);
      await untilText(owner.page, "#folio-comments-list .composer .box-model", "Send to Model and Edit page ask model-one.");

      // A model chosen elsewhere (a provider at a public address) shows when the box is opened again.
      const remote = addInstanceProvider(r.srv.db, r.cfg, { name: "far", baseUrl: "https://example.com/v1", api: "openai-chat", manualModels: ["far-model"] }).id;
      setChoice(r.srv.db, "bob", "current", { providerId: remote, model: "far-model", level: null });
      await press(owner.page, "#folio-comments-list .composer", "Cancel");
      await composeWhole(owner.page, "again");
      await untilText(owner.page, "#folio-comments-list .composer .box-model",
        "Send to Model and Edit page ask far-model. It is remote: the page and the comments leave this machine.");
      expect(owner.errors).toEqual([]); // the shell threw nothing
    } finally {
      await owner.page.close();
    }

    const viewer = await openViewer(id, alice); // alice has no model and comment-only access
    try {
      await composeWhole(viewer.page, "no model");
      expect(await viewer.page.$$eval("#folio-comments-list .composer .box-actions button:not([hidden])", (bs) => bs.map((b) => b.textContent)))
        .toEqual(["Comment", "Send to Model", "Leave for an agent", "Cancel"]);
      await untilText(viewer.page, "#folio-comments-list .composer .box-model", "No model is chosen. Choose one on the Models page.");
      expect(await viewer.page.$eval("#folio-comments-list .composer .box-model a", (a) => [a.textContent, a.getAttribute("href")])).toEqual(["Models page", "/models"]);
      const sendToModel = () => viewer.page.$$eval("#folio-comments-list .composer button", (bs) => bs.find((b) => b.textContent === "Send to Model")?.disabled);
      expect(await sendToModel()).toBe(true);
      useFake("alice");
      await press(viewer.page, "#folio-comments-list .composer", "Cancel");
      await composeWhole(viewer.page, "a model now");
      await untilText(viewer.page, "#folio-comments-list .composer .box-model", "Send to Model asks model-one.");
      expect(await sendToModel()).toBe(false);
      expect(viewer.errors).toEqual([]); // the shell threw nothing
    } finally {
      await viewer.page.close();
    }
  });
});

describe("an answer", () => {
  test("grows in the asker's panel and in another open view, then is the model's, in full", async () => {
    useFake("bob");
    ANSWERS.pieceMs = 2000; // "Hel" stays on screen alone for two seconds before the rest: time for the other view to open the thread
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    const owner = await openViewer(id, bob);
    const other = await openViewer(id, alice, true); // her reads of the thread come late
    try {
      await openPanel(other.page);
      await composeWhole(owner.page, "Say hello");
      await recordAnswer(owner.page, 1);
      await recordAnswer(other.page, 1);
      await press(owner.page, "#folio-comments-list .composer", "Send to Model");
      await pressOn(other.page, `${card(1)} .where`); // a card shows every comment once it is open
      for (const { page } of [owner, other]) {
        await untilText(page, `${answer(1)} .text`, "Hel");
        await untilHolds(page, `${answer(1)} .answer`, "Answering…");
      }
      expect(await hasButton(owner.page, answer(1), "Stop")).toBe(true);
      expect(await hasButton(other.page, answer(1), "Stop")).toBe(false); // alice did not ask
      for (const { page } of [owner, other]) {
        await untilText(page, `${answer(1)} .text`, "Hello");
        await waitFor(page, "the answer to end", (s: string) => document.querySelector(`${s} .answer`) === null, answer(1));
        expect(await textOf(page, `${answer(1)} .who`)).toBe(AUTHOR);
        expect(await page.$$eval(`${card(1)} .comment .text`, (els) => els.map((e) => e.textContent))).toEqual(["Say hello", "Hello"]);
        // The answer only ever grew: no text shown steps back from the one before it.
        const texts = await answerTexts(page);
        expect(texts.at(-1)).toBe("Hello");
        texts.forEach((text, i) => expect(i === 0 || text.startsWith(texts[i - 1]!)).toBe(true));
      }
      // One read of the thread out at a time, however many pieces came while it was out.
      expect(await other.page.evaluate(() => (window as unknown as { __threadReads: { most: number } }).__threadReads.most)).toBe(1);
      expect(owner.errors).toEqual([]); // the shells threw nothing
      expect(other.errors).toEqual([]);
    } finally {
      await owner.page.close();
      await other.page.close();
    }
  });

  test("Stop leaves it Stopped with the text so far", async () => {
    useFake("bob");
    fake.setMode("drip"); // sends "Hel", then waits
    const id = await publish(r, PAGE);
    const tab = await openViewer(id, bob);
    const { page } = tab;
    try {
      await composeWhole(page, "Start and stop");
      await press(page, "#folio-comments-list .composer", "Send to Model");
      await untilText(page, `${answer(1)} .text`, "Hel");
      // Pressed twice at once: the button is held while its request is out, so only one is sent.
      await page.$$eval(`${answer(1)} .answer button`, (bs) => {
        const stop = bs.find((b) => b.textContent === "Stop")!;
        stop.click();
        stop.click();
      });
      await untilHolds(page, `${answer(1)} .answer`, "Stopped");
      expect(await textOf(page, `${answer(1)} .text`)).toBe("Hel");
      expect(await hasButton(page, answer(1), "Stop")).toBe(false);
      await Bun.sleep(300); // time for a second request's refusal, had one gone
      expect(await page.$(`${card(1)} > .box-error`)).toBeNull();
      expect((await threadsOf(id))[0].count).toBe(2);
      expect(tab.errors).toEqual([]); // the shell threw nothing
    } finally {
      await page.close();
    }
  });

  test("a failed answer shows the reason and Ask again to the asker, only that it failed to another, and Ask again ends in the answer", async () => {
    useFake("bob");
    fake.setMode("fails-midway");
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    const owner = await openViewer(id, bob);
    const other = await openViewer(id, alice);
    try {
      await openPanel(other.page);
      await composeWhole(owner.page, "Try this");
      await press(owner.page, "#folio-comments-list .composer", "Send to Model");
      await untilHolds(owner.page, `${answer(1)} .answer`, "The model could not answer.");
      const [thread] = await threadsOf(id);
      const { error } = (await call("GET", `/api/artifacts/${id}/comments/${thread.id}`, bob)).thread.comments[1].answer;
      expect(typeof error).toBe("string");
      await untilText(owner.page, `${answer(1)} .answer-reason`, error);
      expect(await hasButton(owner.page, answer(1), "Ask again")).toBe(true);

      await pressOn(other.page, `${card(1)} .where`); // a card shows every comment once it is open
      await untilText(other.page, `${answer(1)} .answer`, "The model could not answer.");
      expect(await other.page.$(`${answer(1)} .answer-reason`)).toBeNull();
      expect(await hasButton(other.page, answer(1), "Ask again")).toBe(false);
      expect(await textOf(other.page, card(1))).not.toContain(error);

      fake.setMode("normal");
      await press(owner.page, `${answer(1)} .answer`, "Ask again");
      await untilText(owner.page, `${answer(1)} .text`, "Hello");
      await waitFor(owner.page, "the answer to end", (s: string) => document.querySelector(`${s} .answer`) === null, answer(1));
      expect(await owner.page.$(`${answer(1)} .answer-reason`)).toBeNull();
      await untilText(other.page, `${answer(1)} .text`, "Hello");
      expect(owner.errors).toEqual([]); // the shells threw nothing
      expect(other.errors).toEqual([]);
    } finally {
      await owner.page.close();
      await other.page.close();
    }
  });

  test("an answer cut by the model's limit says Cut short", async () => {
    useFake("bob");
    fake.setMode("length");
    const id = await publish(r, PAGE);
    const tab = await openViewer(id, bob);
    const { page } = tab;
    try {
      await composeWhole(page, "Make it long");
      await press(page, "#folio-comments-list .composer", "Send to Model");
      await untilText(page, `${answer(1)} .answer`, "Cut short");
      expect(await textOf(page, `${answer(1)} .text`)).toBe("Hel");
      expect(tab.errors).toEqual([]); // the shell threw nothing
    } finally {
      await page.close();
    }
  });

  test("an answer's **bold** is shown as a strong element", async () => {
    useFake("bob");
    fake.setMode("bold");
    const id = await publish(r, PAGE);
    const tab = await openViewer(id, bob);
    const { page } = tab;
    try {
      await composeWhole(page, "Be bold");
      await press(page, "#folio-comments-list .composer", "Send to Model");
      await waitFor(page, "the answer to end", (s: string) => document.querySelector(`${s} .text`)?.textContent === "Hello" && document.querySelector(`${s} .answer`) === null, answer(1));
      expect(await page.$eval(`${answer(1)} .text`, (e) => [...e.querySelectorAll("*")].map((x) => `${x.tagName}:${x.textContent}`))).toEqual(["P:Hello", "STRONG:Hello"]);
      expect(tab.errors).toEqual([]); // the shell threw nothing
    } finally {
      await page.close();
    }
  });

  test("Send to Model in a thread whose answer is still coming is refused in the server's words, with what was typed kept", async () => {
    useFake("bob");
    fake.setMode("drip");
    const id = await publish(r, PAGE);
    const tab = await openViewer(id, bob);
    const { page } = tab;
    try {
      await composeWhole(page, "First question");
      await press(page, "#folio-comments-list .composer", "Send to Model");
      await untilText(page, `${answer(1)} .text`, "Hel");
      await replyIn(page, 1, "Second question");
      await press(page, `${card(1)} .box`, "Send to Model");
      await untilText(page, `${card(1)} .box .box-error`, "this thread already has an answer coming; wait for it, or stop it");
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("Second question");
      await press(page, `${answer(1)} .answer`, "Stop");
      await untilHolds(page, `${answer(1)} .answer`, "Stopped");
      expect(tab.errors).toEqual([]); // the shell threw nothing
    } finally {
      await page.close();
    }
  });
});

describe("a thread left for an agent", () => {
  test("says Waiting for an agent until an agent replies, or until Stop waiting", async () => {
    const id = await publish(r, PAGE);
    const tab = await openViewer(id, bob);
    const { page } = tab;
    const bot = { Authorization: `Bearer ${createAgentToken(r.srv.db, "bot", "bob")}` };
    try {
      await composeWhole(page, "For the agent");
      await press(page, "#folio-comments-list .composer", "Leave for an agent");
      await untilHolds(page, `${card(1)} .waiting`, "Waiting for an agent");
      expect(await hasButton(page, `${card(1)} .waiting`, "Stop waiting")).toBe(true);
      const [thread] = await threadsOf(id);
      expect(thread.waiting).toBe(true);

      await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, bot, { text: "Done by the agent" });
      await waitFor(page, "the waiting to end", (s: string) => document.querySelector(`${s} .waiting`) === null, card(1));
      expect(await page.$$eval(`${card(1)} .comment .who`, (els) => els.map((e) => e.textContent))).toEqual(["bob", "bot (agent of bob)"]);

      await replyIn(page, 1, "Once more");
      await press(page, `${card(1)} .box`, "Leave for an agent");
      await untilHolds(page, `${card(1)} .waiting`, "Waiting for an agent");
      await press(page, `${card(1)} .waiting`, "Stop waiting");
      await waitFor(page, "the waiting to end", (s: string) => document.querySelector(`${s} .waiting`) === null, card(1));
      expect((await threadsOf(id))[0].waiting).toBe(false);
      expect(tab.errors).toEqual([]); // the shell threw nothing
    } finally {
      await page.close();
    }
  });
});

describe("Edit page and Revert", () => {
  const frameText = async (page: Page) => {
    const handle = await page.$("#folio-frame");
    const frame = await handle?.contentFrame();
    if (!frame) return "";
    return await frame.$eval("p", (e) => e.textContent ?? "").catch(() => "");
  };

  const waitFrameText = async (page: Page, want: string) => {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      if ((await frameText(page)) === want) return;
      await Bun.sleep(50);
    }
    throw new Error(`timed out waiting for frame text "${want}", saw "${await frameText(page)}"`);
  };

  test("editor clicks Edit page, sees live reload to v2 with Updated to v2 + Revert, clicks Revert to restore v3; commenter sees neither button", async () => {
    useFake("bob");
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    fake.setCustomText(
      "Updated the paragraph.\n<<<<<<< SEARCH\n<p id=\"first\">First paragraph of the plan.</p>\n=======\n<p id=\"first\">Updated paragraph of the plan.</p>\n>>>>>>> REPLACE",
    );
    const owner = await openViewer(id, bob);
    const commenter = await openViewer(id, alice);
    try {
      await waitFrameText(owner.page, "First paragraph of the plan.");
      await composeWhole(owner.page, "Update the first paragraph");
      await press(owner.page, "#folio-comments-list .composer", "Edit page");

      await untilText(owner.page, `${answer(1)} .text`, "Updated the paragraph.");
      await untilHolds(owner.page, `${answer(1)} .answer`, "Updated to v2");
      expect(await hasButton(owner.page, `${answer(1)} .answer`, "Revert")).toBe(true);
      await waitFrameText(owner.page, "Updated paragraph of the plan.");
      expect(await owner.page.$eval("#folio-version", (e) => (e as HTMLSelectElement).value)).toBe("2");

      // Commenter sees the updated page and summary + version badge, but no Revert or Edit page.
      await waitFrameText(commenter.page, "Updated paragraph of the plan.");
      await openPanel(commenter.page);
      await pressOn(commenter.page, `${card(1)} .where`);
      await untilHolds(commenter.page, `${answer(1)} .answer`, "Updated to v2");
      expect(await hasButton(commenter.page, `${answer(1)} .answer`, "Revert")).toBe(false);
      expect(await hasButton(commenter.page, `${card(1)} .box`, "Edit page")).toBe(false);

      // Switching owner to v1 disables Edit page and shows hint.
      await owner.page.select("#folio-version", "1");
      await waitFrameText(owner.page, "First paragraph of the plan.");
      await waitFor(owner.page, "Edit page disabled on v1", () => {
        const b = [...document.querySelectorAll("#folio-comments-list .box button")].find((x) => x.textContent?.trim() === "Edit page") as HTMLButtonElement | undefined;
        return b?.disabled === true;
      });
      await untilHolds(owner.page, `${card(1)} .box .box-model`, "Switch to the latest version to edit.");

      // Switch back to v2 via the version badge in the comment card, then click Revert.
      await press(owner.page, `${answer(1)} .answer`, "Updated to v2");
      await waitFrameText(owner.page, "Updated paragraph of the plan.");
      await press(owner.page, `${answer(1)} .answer`, "Revert");
      await untilHolds(owner.page, `${answer(1)} .answer`, "Reverted in v3");
      expect(await hasButton(owner.page, `${answer(1)} .answer`, "Revert")).toBe(false);
      await waitFrameText(owner.page, "First paragraph of the plan.");
      expect(await owner.page.$eval("#folio-version", (e) => (e as HTMLSelectElement).value)).toBe("3");

      expect(owner.errors).toEqual([]);
      expect(commenter.errors).toEqual([]);
    } finally {
      await owner.page.close();
      await commenter.page.close();
    }
  });

  test("an external publish landing a newer version hides the stale Revert button live", async () => {
    useFake("bob");
    const id = await publish(r, PAGE);
    fake.setCustomText(
      "Tweaked text.\n<<<<<<< SEARCH\n<p id=\"first\">First paragraph of the plan.</p>\n=======\n<p id=\"first\">Second version text.</p>\n>>>>>>> REPLACE",
    );
    const owner = await openViewer(id, bob);
    try {
      await composeWhole(owner.page, "Tweak text");
      await press(owner.page, "#folio-comments-list .composer", "Edit page");
      await untilHolds(owner.page, `${answer(1)} .answer`, "Updated to v2");
      expect(await hasButton(owner.page, `${answer(1)} .answer`, "Revert")).toBe(true);

      // Close the panel (so thread #1 is cached but not active), then land v3 externally.
      await pressOn(owner.page, "#folio-comments-close");
      const form = new FormData();
      form.append("page", new Blob([`<title>Plan</title><p id="first">Manual v3.</p>`], { type: "text/html" }), "index.html");
      form.append("base_version", "2");
      const pub = await fetch(`${r.app}/api/artifacts/${id}/versions`, { method: "POST", headers: bob, body: form });
      expect(pub.ok).toBe(true);

      await waitFrameText(owner.page, "Manual v3.");
      // Re-open the panel and thread #1 -> stale cache refreshes and Revert is gone.
      await openPanel(owner.page);
      await pressOn(owner.page, `${card(1)} .where`);
      await waitFor(owner.page, "Revert button to hide", (s: string) =>
        ![...(document.querySelector(s)?.querySelectorAll("button") ?? [])].some((b) => b.textContent?.trim() === "Revert"), `${answer(1)} .answer`);
      expect(owner.errors).toEqual([]);
    } finally {
      await owner.page.close();
    }
  });
});
