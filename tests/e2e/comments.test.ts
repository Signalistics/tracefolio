// End-to-end: comments in the viewer, in real headless Chrome against a real server. The shell's
// Comments button and panel, comment mode and the pins the runtime draws in the page. The page is
// not trusted, so the last tests look through the whole framed document, its shadow roots included,
// for any comment's text or author.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type CDPSession, type Frame, type Page } from "puppeteer-core";
import { ANSWERS } from "../../src/domain/comments/answers";
import { addInstanceProvider } from "../../src/domain/models/providers";
import { setChoice } from "../../src/domain/models/roles";
import { createAgentToken } from "../../src/domain/tokens";
import { fakeProvider } from "../support/fake-provider";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
setDefaultTimeout(60_000);

const as = (name: string) => ({ ...GATEWAY, "Remote-User": name });
const bob = as("bob"); // the owner
const alice = as("alice");

const fake = fakeProvider(); // bob's current model, for the answers the last test asks for
const SAVED_ANSWERS = { ...ANSWERS };
let r: Running;
let browser: Browser;

beforeAll(async () => {
  r = await start();
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
  const providerId = addInstanceProvider(r.srv.db, r.cfg, { name: "fake", baseUrl: fake.url, api: "openai-chat", key: "sk-test-0123456789" }).id;
  setChoice(r.srv.db, "bob", "current", { providerId, model: "model-one", level: null });
});

afterAll(async () => {
  await browser?.close();
  await stop(r); // its stop ends any answer still running
  Object.assign(ANSWERS, SAVED_ANSWERS);
  fake.stop();
});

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
const startThread = async (id: string, body: Record<string, unknown>, headers = bob) =>
  (await call("POST", `/api/artifacts/${id}/comments`, headers, { version: 1, ...body })).thread;
const threadsOf = async (id: string, show = "all") => (await call("GET", `/api/artifacts/${id}/comments?show=${show}`, bob)).threads;
const quoteOf = (path: string, exact: string) => ({ path, quote: { exact, prefix: "", suffix: "" } });

async function publishVersion(id: string, base: number, page: string, files: Record<string, string> = {}): Promise<void> {
  const form = new FormData();
  form.set("page", page);
  form.set("base_version", String(base));
  for (const [path, text] of Object.entries(files)) form.set(`file:${path}`, new File([text], "f"));
  const res = await fetch(`${r.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form });
  expect(res.status).toBe(200);
}

// ---- the browser ----

// `requests`: every request the tab made to the app, as "METHOD /path?query".
// `trouble`, when a test sets it, says which app requests fail or wait: "busy" answers 503, "drop" fails as a
// network would, "late" goes through after LATE_MS.
type Trouble = "busy" | "drop" | "late";
type Tab = { page: Page; errors: string[]; requests: string[]; trouble: ((request: string) => Trouble | null) | null };
const LATE_MS = 3000; // past a frame move: the bridge may wait a second for the page to save first

// A fresh tab signed in through the gateway (identity on app-origin requests only, as Caddy adds it).
// Every shadow root a content-origin document attaches is kept on its window as __folioTestRoots, so a
// test can look inside the runtime's closed one; nothing else of the page changes.
async function openTab(headers: Record<string, string> = bob): Promise<Tab> {
  const page = await browser.newPage();
  const tab: Tab = { page, errors: [], requests: [], trouble: null };
  page.on("pageerror", (e) => tab.errors.push(String(e)));
  await page.evaluateOnNewDocument((origin) => {
    if (location.origin !== origin) return;
    const real = Element.prototype.attachShadow;
    const roots: ShadowRoot[] = [];
    Object.defineProperty(window, "__folioTestRoots", { value: roots });
    Element.prototype.attachShadow = function (init: ShadowRootInit) {
      const root = real.call(this, init);
      roots.push(root);
      return root;
    };
  }, r.content);
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    const toApp = req.url().startsWith(`${r.app}/`);
    const request = `${req.method()} ${new URL(req.url()).pathname}${new URL(req.url()).search}`;
    if (toApp) tab.requests.push(request);
    const trouble = toApp ? tab.trouble?.(request) : null;
    if (trouble === "busy") {
      void req.respond({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "unavailable", message: "the server is busy" } }) });
      return;
    }
    if (trouble === "drop") {
      void req.abort("failed");
      return;
    }
    const go = () => void req.continue(toApp ? { headers: { ...req.headers(), ...headers } } : undefined);
    if (trouble === "late") setTimeout(go, LATE_MS);
    else go();
  });
  return tab;
}

async function waitFor<A extends unknown[]>(page: Page, what: string, fn: (...args: A) => unknown, ...args: A): Promise<void> {
  try {
    await page.waitForFunction(fn as never, { timeout: WAIT_MS }, ...(args as unknown as never[]));
  } catch {
    throw new Error(`timed out waiting for ${what}`);
  }
}

const frameOf = async (page: Page): Promise<Frame | null> => (await (await page.$("#folio-frame"))?.contentFrame()) ?? null;

// Asks the framed document until `fn` answers truthy, and returns that answer.
async function untilFrame<T, A extends unknown[]>(page: Page, what: string, fn: (...args: A) => T, ...args: A): Promise<NonNullable<T>> {
  const deadline = Date.now() + WAIT_MS;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const frame = await frameOf(page);
      if (frame) {
        last = await frame.evaluate(fn as never, ...(args as unknown as never[]));
        if (last) return last as NonNullable<T>;
      }
    } catch {
      // the frame is navigating; ask again
    }
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}; last saw ${JSON.stringify(last)}`);
}

// The whole framed document as markup, its shadow roots included.
const frameDocument = (page: Page) => inFrame(page, () => {
  const roots = (window as unknown as { __folioTestRoots?: ShadowRoot[] }).__folioTestRoots ?? [];
  return [document.documentElement.outerHTML, ...roots.map((root) => root.innerHTML)].join("\n");
});

async function inFrame<T, A extends unknown[]>(page: Page, fn: (...args: A) => T, ...args: A): Promise<T> {
  return (await (await frameOf(page))!.evaluate(fn as never, ...(args as unknown as never[]))) as T;
}

type Pin = { text: string | null; label: string | null; current: string | null; left: number; bottom: number };

// The pins the runtime shows in the page, read from inside its shadow root.
const pinsShown = (): Pin[] =>
  ((window as unknown as { __folioTestRoots?: ShadowRoot[] }).__folioTestRoots ?? [])
    .flatMap((root) => [...root.querySelectorAll("button")])
    .filter((b) => b.getClientRects().length > 0)
    .map((b) => {
      const box = b.getBoundingClientRect();
      return { text: b.textContent, label: b.getAttribute("aria-label"), current: b.getAttribute("aria-current"), left: box.left, bottom: box.bottom };
    });

const pins = (page: Page) => inFrame(page, pinsShown);

// Whether the pin numbered `n` stands on the element `selector` names: its tip (the bottom left corner) in the element's box.
async function pinOn(page: Page, n: number, selector: string): Promise<boolean> {
  return untilFrame(page, `pin ${n} on ${selector}`, (n: number, selector: string) => {
    const roots = (window as unknown as { __folioTestRoots?: ShadowRoot[] }).__folioTestRoots ?? [];
    const pin = roots.flatMap((root) => [...root.querySelectorAll("button")]).find((b) => b.textContent === String(n) && b.getClientRects().length > 0);
    const el = document.querySelector(selector);
    if (!pin || !el) return false;
    const p = pin.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return p.left >= box.left - 1 && p.left <= box.right + 1 && p.bottom >= box.top - 1 && p.bottom <= box.bottom + 1;
  }, n, selector);
}

// A real click on an element of the framed page, through the mouse.
async function clickInFrame(page: Page, selector: string): Promise<void> {
  const handle = await (await frameOf(page))!.$(selector);
  const box = (await handle!.boundingBox())!;
  await page.mouse.click(box.x + Math.min(20, box.width / 2), box.y + box.height / 2);
}

// Clicks the shown button with exactly this text inside the first element `scope` names, in the shell,
// once there is one. Found and clicked in one step, since the panel draws its cards afresh as news comes.
async function press(page: Page, scope: string, text: string): Promise<void> {
  await waitFor(page, `a "${text}" button in ${scope}`, (scope: string, text: string) => {
    const found = [...(document.querySelector(scope)?.querySelectorAll("button") ?? [])].find((b) => b.textContent?.trim() === text && b.getClientRects().length > 0);
    found?.click();
    return found !== undefined;
  }, scope, text);
}

// Clicks the element `selector` names in the shell, once there is one.
async function pressOn(page: Page, selector: string): Promise<void> {
  await waitFor(page, selector, (s: string) => {
    const found = document.querySelector<HTMLElement>(s);
    found?.click();
    return found !== null;
  }, selector);
}

const card = (n: number) => `#folio-comments-list article[data-n="${n}"]`;
const shown = (page: Page, selector: string) => page.evaluate((s: string) => {
  const el = document.querySelector(s);
  return el !== null && el.getClientRects().length > 0;
}, selector);
const textOf = (page: Page, selector: string) => page.$eval(selector, (e) => e.textContent?.replace(/\s+/g, " ").trim() ?? "");

// `before` runs on the tab before the viewer is opened in it (a narrow window, failing requests).
async function openViewer(id: string, headers = bob, before?: (tab: Tab) => Promise<void> | void): Promise<Tab> {
  const tab = await openTab(headers);
  await before?.(tab);
  await tab.page.goto(`${r.app}/a/${id}`);
  await untilFrame(tab.page, "the page in the frame", () => document.readyState === "complete" && document.body?.innerText.trim() !== "");
  return tab;
}

async function openPanel(page: Page): Promise<void> {
  await waitFor(page, "the Comments button", () => document.querySelector<HTMLElement>("#folio-comments-toggle")?.hidden === false);
  if (!(await shown(page, "#folio-comments"))) await page.click("#folio-comments-toggle");
  await waitFor(page, "the panel", () => (document.querySelector("#folio-comments")?.getClientRects().length ?? 0) > 0);
}

// Starts comment mode, and waits until the page has it (its pins' host is there once the mode reaches it).
async function commentMode(page: Page): Promise<void> {
  await page.click("#folio-comment");
  await waitFor(page, "the hint", () => document.querySelector<HTMLElement>("#folio-comment-hint")?.hidden === false);
  // While the mode is on, the page's own listeners hear no mouse event.
  await untilFrame(page, "the mode in the page", () => {
    let heard = false;
    const listen = () => {
      heard = true;
    };
    addEventListener("mousemove", listen, true);
    dispatchEvent(new MouseEvent("mousemove"));
    removeEventListener("mousemove", listen, true);
    return !heard;
  });
}

// Waits until the page shows no pin.
async function noPins(page: Page): Promise<void> {
  await untilFrame(page, "the pins to go", () =>
    ((window as unknown as { __folioTestRoots?: ShadowRoot[] }).__folioTestRoots ?? [])
      .flatMap((root) => [...root.querySelectorAll("button")]).every((b) => b.getClientRects().length === 0));
}

const PAGE = `<title>Plan</title>
<p id="first">First paragraph of the plan, a spot to comment on.</p>
<p id="second">Second paragraph, with other words in it.</p>`;

describe("who sees comments", () => {
  test("a viewer at view level sees no Comments button; the owner's shows the open count", async () => {
    const id = await publish(r, PAGE);
    await grant(id, "view");
    await startThread(id, { text: "one", anchor: quoteOf("#first", "First paragraph") });
    await startThread(id, { text: "two" });
    const done = await startThread(id, { text: "three" });
    await call("PATCH", `/api/artifacts/${id}/comments/${done.id}`, bob, { resolved: true });

    const owner = await openViewer(id);
    try {
      await waitFor(owner.page, "the count", () => document.querySelector("#folio-comments-toggle")?.textContent?.replace(/\s+/g, " ").trim() === "Comments 2");
      expect(await shown(owner.page, "#folio-comment")).toBe(true);
      expect(await pinOn(owner.page, 1, "#first")).toBe(true);
      expect(owner.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await owner.page.close();
    }

    const viewer = await openViewer(id, alice);
    try {
      await viewer.page.waitForSelector("#folio-version:not([disabled]), #folio-reload:not([disabled])", { timeout: WAIT_MS });
      expect(await shown(viewer.page, "#folio-comments-toggle")).toBe(false);
      expect(await shown(viewer.page, "#folio-comment")).toBe(false);
      expect(await shown(viewer.page, "#folio-comments")).toBe(false);
      expect(await pins(viewer.page)).toEqual([]);
      expect(viewer.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await viewer.page.close();
    }
  });

  test("a gallery card shows how many open threads its artifact has, to the owner and not to a viewer at view level", async () => {
    const two = await publish(r, "<title>Tallied two</title><p>two</p>");
    const one = await publish(r, "<title>Tallied one</title><p>one</p>");
    const none = await publish(r, "<title>Tallied none</title><p>none</p>");
    for (const id of [two, one, none]) await grant(id, "view");
    await startThread(two, { text: "a" });
    await startThread(two, { text: "b" });
    const done = await startThread(two, { text: "resolved, so not counted" });
    await call("PATCH", `/api/artifacts/${two}/comments/${done.id}`, bob, { resolved: true });
    await startThread(one, { text: "c" });

    // Each card's title and the count it shows, or null when it shows none.
    const counts = async (page: Page, scope: string): Promise<Record<string, string | null>> => {
      await page.goto(`${r.app}/?scope=${scope}&q=Tallied`);
      await waitFor(page, "three cards", () => document.querySelectorAll(".card").length === 3);
      return Object.fromEntries(await page.$$eval(".card", (els) =>
        els.map((e) => [e.querySelector(".card-title")?.textContent, e.querySelector(".card-comments")?.textContent ?? null])));
    };
    for (const [who, scope, want] of [
      [bob, "mine", { "Tallied two": "2 comments", "Tallied one": "1 comment", "Tallied none": null }],
      [alice, "shared", { "Tallied two": null, "Tallied one": null, "Tallied none": null }],
    ] as const) {
      const tab = await openTab(who);
      try {
        expect(await counts(tab.page, scope)).toEqual(want);
        expect(tab.errors).toEqual([]);
      } finally {
        await tab.page.close();
      }
    }
  });

  // Review Focus 1, on screen: nothing the viewer does is needed for the comments to go.
  test("a viewer whose access drops from comment to view loses the button, the panel and the pins with an open view", async () => {
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    const words = "Words only commenters may read";
    await startThread(id, { text: words, anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id, alice);
    const { page } = tab;
    try {
      await openPanel(page);
      await waitFor(page, "the thread", (s: string, t: string) => document.querySelector(s)?.textContent?.includes(t) === true, card(1), words);
      expect(await pinOn(page, 1, "#first")).toBe(true);
      await inFrame(page, () => {
        (window as unknown as { before: boolean }).before = true;
      });
      await grant(id, "view");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); // the shell checks its link
      await waitFor(page, "the comments to go", () =>
        ["#folio-comments-toggle", "#folio-comment", "#folio-comments"].every((s) => document.querySelector<HTMLElement>(s)?.hidden === true));
      expect(await page.$eval("#folio-comments-list", (e) => e.textContent)).not.toContain(words);
      await untilFrame(page, "the page loaded again under its new link", () =>
        !(window as unknown as { before?: boolean }).before && document.readyState === "complete");
      await Bun.sleep(500); // time for the new document's word to the shell, and any answer
      expect(await pins(page)).toEqual([]);
      expect(await shown(page, "#folio-comments-toggle")).toBe(false);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });
});

describe("comment mode", () => {
  test("a click on a paragraph opens the box; Comment stores a thread there, and the page never heard the click", async () => {
    const id = await publish(r, `${PAGE}<script>
      window.heard = [];
      for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) addEventListener(type, () => heard.push(type), true);
      document.getElementById("first").addEventListener("click", () => heard.push("first"));
    </script>`);
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await commentMode(page);
      expect(await textOf(page, "#folio-comment-hint")).toContain("Click a spot on the page, or select some text first. Esc cancels.");
      await clickInFrame(page, "#first");
      await waitFor(page, "the box", () => document.querySelector("#folio-comments-list .composer textarea") !== null);
      expect(await page.evaluate(() => document.activeElement === document.querySelector("#folio-comments-list .composer textarea"))).toBe(true);
      expect(await page.$eval("#folio-comments-list .composer textarea", (e) => (e as HTMLTextAreaElement).placeholder)).toBe("Write a comment");
      expect(await textOf(page, "#folio-comments-list .composer .where")).toBe("“First paragraph of the plan, a spot to comment on.”");
      expect(await page.$eval("#folio-comment", (e) => e.getAttribute("aria-pressed"))).toBe("false");
      expect(await shown(page, "#folio-comment-hint")).toBe(false);
      await page.keyboard.type("Is this the right spot?");
      await press(page, "#folio-comments-list .composer", "Comment");

      await waitFor(page, "the new card", (s: string) => document.querySelector(s) !== null, card(1));
      const [thread] = await threadsOf(id);
      expect(thread.comments[0].text).toBe("Is this the right spot?");
      expect(thread.anchor.file).toBe("index.html");
      expect(thread.anchor.quote.exact.startsWith("First paragraph of the plan")).toBe(true);
      expect(thread.version).toBe(1);
      expect(await pinOn(page, thread.n, "#first")).toBe(true);
      expect((await pins(page)).map((p) => p.label)).toEqual([`Comment ${thread.n}`]);
      expect(await inFrame(page, () => (window as unknown as { heard: string[] }).heard)).toEqual([]);

      // Escape in the shell leaves the mode; the next click is the page's own.
      await commentMode(page);
      await page.keyboard.press("Escape");
      await waitFor(page, "the mode to end", () => document.querySelector("#folio-comment")?.getAttribute("aria-pressed") === "false");
      expect(await shown(page, "#folio-comment-hint")).toBe(false);
      await untilFrame(page, "the mode to leave the page", () => {
        let heard = false;
        const listen = () => {
          heard = true;
        };
        addEventListener("mousemove", listen, true);
        dispatchEvent(new MouseEvent("mousemove"));
        removeEventListener("mousemove", listen, true);
        return heard;
      });
      await clickInFrame(page, "#second");
      await untilFrame(page, "the page to hear the click", () => (window as unknown as { heard: string[] }).heard.includes("click"));

      // Escape in the page does too.
      await commentMode(page);
      await page.$eval("#folio-frame", (f) => (f as HTMLIFrameElement).focus());
      await page.keyboard.press("Escape");
      await waitFor(page, "the page to end the mode", () => document.querySelector("#folio-comment")?.getAttribute("aria-pressed") === "false");
      expect(await shown(page, "#folio-comment-hint")).toBe(false);
      await inFrame(page, () => { (window as unknown as { heard: string[] }).heard.length = 0; });
      await clickInFrame(page, "#first");
      await untilFrame(page, "the page to hear the click", () => (window as unknown as { heard: string[] }).heard.includes("first"));
      expect(await page.$("#folio-comments-list .composer")).toBeNull();
      expect(await threadsOf(id)).toHaveLength(1);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a selection made before Comment is pressed opens the box at once with that text as the quote", async () => {
    const id = await publish(r, PAGE);
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await inFrame(page, () => {
        const text = document.getElementById("second")!.firstChild!;
        const range = document.createRange();
        range.setStart(text, "Second paragraph, with ".length);
        range.setEnd(text, "Second paragraph, with other words".length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
      });
      await page.click("#folio-comment");
      await waitFor(page, "the box", () => document.querySelector("#folio-comments-list .composer textarea") !== null);
      expect(await textOf(page, "#folio-comments-list .composer .where")).toBe("“other words”");
      expect(await page.$eval("#folio-comment", (e) => e.getAttribute("aria-pressed"))).toBe("false");
      await page.keyboard.type("Which words?");
      await press(page, "#folio-comments-list .composer", "Comment");
      await waitFor(page, "the new card", (s: string) => document.querySelector(s) !== null, card(1));
      const [thread] = await threadsOf(id);
      expect(thread.anchor.quote.exact).toBe("other words");
      expect(await pinOn(page, 1, "#second")).toBe(true);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a selection across two paragraphs is stored as one line of words, and its label is accepted", async () => {
    const id = await publish(r, PAGE);
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await inFrame(page, () => {
        const range = document.createRange();
        range.setStart(document.getElementById("first")!.firstChild!, "First paragraph of the plan, a spot to ".length);
        range.setEnd(document.getElementById("second")!.firstChild!, "Second paragraph".length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
      });
      await page.click("#folio-comment");
      await waitFor(page, "the box", () => document.querySelector("#folio-comments-list .composer textarea") !== null);
      await page.keyboard.type("Across the two");
      await press(page, "#folio-comments-list .composer", "Comment");
      await waitFor(page, "the new card", (s: string) => document.querySelector(s) !== null, card(1));
      const [thread] = await threadsOf(id);
      expect(thread.anchor.quote.exact).toBe("comment on. Second paragraph");
      expect(thread.anchor.label).toBe("comment on. Second paragraph");
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("Comment on the whole page stores a thread with no anchor and draws no pin", async () => {
    const id = await publish(r, PAGE);
    await startThread(id, { text: "on the first", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      expect(await pinOn(page, 1, "#first")).toBe(true);
      await commentMode(page);
      await press(page, "#folio-comment-hint", "Comment on the whole page");
      await waitFor(page, "the box", () => document.querySelector("#folio-comments-list .composer textarea") !== null);
      expect(await textOf(page, "#folio-comments-list .composer .where")).toBe("The whole page");
      await page.keyboard.type("About all of it");
      await press(page, "#folio-comments-list .composer", "Comment");
      await waitFor(page, "the new card", (s: string) => document.querySelector(s) !== null, card(2));
      const whole = (await threadsOf(id)).find((t: { n: number }) => t.n === 2);
      expect(whole.anchor).toBeNull();
      expect(await textOf(page, `${card(2)} .where`)).toBe("The whole page");
      // Opening thread 1 marks its pin; by then the page has had every list sent before it.
      await pressOn(page, `${card(1)} .where`);
      const marked = await untilFrame(page, "pin 1 marked", (): Pin[] | null => {
        const roots = (window as unknown as { __folioTestRoots?: ShadowRoot[] }).__folioTestRoots ?? [];
        const all = roots.flatMap((root) => [...root.querySelectorAll("button")]).filter((b) => b.getClientRects().length > 0);
        return all.some((b) => b.getAttribute("aria-current") === "true") ? all.map((b) => ({ text: b.textContent, label: null, current: null, left: 0, bottom: 0 })) : null;
      });
      expect(marked.map((p) => p.text)).toEqual(["1"]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });
});

describe("what the runtime costs a page", () => {
  // The frame's window listeners as Chrome lists them: [type, capture, passive].
  async function windowListeners(page: Page): Promise<[string, boolean, boolean][]> {
    const frame = (await frameOf(page))!;
    const handle = await frame.evaluateHandle(() => window);
    // An object's id is known only to the session that made it: the frame's own (puppeteer's `client`, not in its typings).
    const client = (frame as unknown as { client: CDPSession }).client;
    try {
      const { listeners } = await client.send("DOMDebugger.getEventListeners", { objectId: handle.remoteObject().objectId! });
      return listeners.map((l) => [l.type, l.useCapture, l.passive ?? false]);
    } finally {
      await handle.dispose();
    }
  }
  const has = (all: [string, boolean, boolean][], type: string) => all.filter(([t]) => t === type);

  test("touch listeners are passive, raw pointer moves are held in comment mode, and pins are kept in place only while there are some", async () => {
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      const quiet = await windowListeners(page);
      for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) expect(has(quiet, type)).toEqual([[type, true, true]]);
      expect(has(quiet, "pointerrawupdate")).toEqual([]); // only in comment mode
      for (const type of ["scroll", "resize", "transitionend", "animationend"]) expect(has(quiet, type)).toEqual([]); // nothing drawn

      await commentMode(page);
      expect(has(await windowListeners(page), "pointerrawupdate")).toEqual([["pointerrawupdate", true, false]]);
      await page.keyboard.press("Escape");
      await waitFor(page, "the mode to end", () => document.querySelector("#folio-comment")?.getAttribute("aria-pressed") === "false");
      const left = Date.now() + WAIT_MS;
      while (has(await windowListeners(page), "pointerrawupdate").length > 0 && Date.now() < left) await Bun.sleep(50);
      expect(has(await windowListeners(page), "pointerrawupdate")).toEqual([]);

      const thread = await startThread(id, { text: "a pin", anchor: quoteOf("#first", "First paragraph") }, alice);
      expect(await pinOn(page, 1, "#first")).toBe(true);
      expect(has(await windowListeners(page), "scroll")).toEqual([["scroll", true, true]]);

      await call("PATCH", `/api/artifacts/${id}/comments/${thread.id}`, alice, { resolved: true });
      await noPins(page);
      const deadline = Date.now() + WAIT_MS;
      while (has(await windowListeners(page), "scroll").length > 0 && Date.now() < deadline) await Bun.sleep(50);
      expect(has(await windowListeners(page), "scroll")).toEqual([]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a thread list sent again does not lose a found spot whose words the page changed since, on another version", async () => {
    const counter = (n: number) => `<title>Counter</title><p id="seen">Seen 0 times</p><p>Version ${n}.</p>
<script>setTimeout(() => { document.getElementById("seen").textContent = "Seen 1 times"; }, 1000);</script>`;
    const id = await publish(r, counter(1));
    await startThread(id, { text: "counted", anchor: quoteOf("#seen", "Seen 0 times") });
    await publishVersion(id, 1, counter(2));
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      expect(await pinOn(page, 1, "#seen")).toBe(true);
      await untilFrame(page, "the page to change its words", () => document.getElementById("seen")?.textContent === "Seen 1 times");
      await pressOn(page, `${card(1)} .where`); // the shell sends the list again, with thread 1 marked
      await untilFrame(page, "pin 1 marked", () =>
        ((window as unknown as { __folioTestRoots?: ShadowRoot[] }).__folioTestRoots ?? [])
          .flatMap((root) => [...root.querySelectorAll("button")]).some((b) => b.getAttribute("aria-current") === "true"));
      await Bun.sleep(1500); // past the second a spot must stay unfound before it is called missing
      expect(await pinOn(page, 1, "#seen")).toBe(true);
      expect(await page.$$("#folio-comments-list .thread-note")).toHaveLength(0);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });
});

describe("comment mode and links", () => {
  test("in comment mode a click on a link picks it and does not follow it", async () => {
    const id = await publish(r, `<title>Links</title><p><a id="go" href="other.html">Go to the other file</a></p>`, {}, {
      "other.html": `<title>Other</title><p id="there">Over there</p>`,
    });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await commentMode(page);
      await clickInFrame(page, "#go");
      await waitFor(page, "the box", () => document.querySelector("#folio-comments-list .composer textarea") !== null);
      expect(await textOf(page, "#folio-comments-list .composer .where")).toBe("“Go to the other file”");
      await Bun.sleep(500); // time for a navigation the click might have started
      expect(await inFrame(page, () => [document.getElementById("go") !== null, location.pathname.endsWith("other.html")])).toEqual([true, false]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });
});

describe("pins and the panel", () => {
  test("a spot whose element has no box gets no pin and is not called missing", async () => {
    const id = await publish(r, `${PAGE}<p id="hid" hidden>Hidden words for now.</p>`);
    await startThread(id, { text: "first", anchor: quoteOf("#first", "First paragraph") });
    await startThread(id, { text: "hidden", anchor: quoteOf("#hid", "Hidden words for now") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      expect(await pinOn(page, 1, "#first")).toBe(true);
      await Bun.sleep(1500); // past the second a spot must stay unfound before it is called missing
      expect((await pins(page)).map((p) => p.text)).toEqual(["1"]);
      expect(await page.$$("#folio-comments-list .thread-note")).toHaveLength(0);
      await inFrame(page, () => {
        document.getElementById("hid")!.hidden = false;
      });
      expect(await pinOn(page, 2, "#hid")).toBe(true);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("under 700 px wide the panel is a sheet at the bottom, over the page", async () => {
    const id = await publish(r, PAGE);
    const tab = await openViewer(id, bob, (t) => t.page.setViewport({ width: 600, height: 800 }));
    const { page } = tab;
    try {
      await openPanel(page);
      const box = await page.evaluate(() => {
        const panel = document.getElementById("folio-comments")!.getBoundingClientRect();
        const frame = document.getElementById("folio-frame")!.getBoundingClientRect();
        return { left: panel.left, right: panel.right, bottom: panel.bottom, top: panel.top, frameWidth: frame.width, width: innerWidth, height: innerHeight };
      });
      expect(box.left).toBe(0);
      expect(box.right).toBe(box.width);
      expect(box.bottom).toBe(box.height);
      expect(box.top).toBeGreaterThan(box.height / 4); // at most 72% of the stage high
      expect(box.frameWidth).toBe(box.width); // the page keeps its width under the sheet
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a list that could not be read says so with Try again; a reply the network lost says so and keeps what was typed", async () => {
    const id = await publish(r, PAGE);
    await startThread(id, { text: "Started", anchor: quoteOf("#first", "First paragraph") });
    const list = `GET /api/artifacts/${id}/comments?show=open`;
    const tab = await openViewer(id, bob, (t) => {
      t.trouble = (q) => (q === list ? "busy" : null);
    });
    const { page } = tab;
    try {
      await openPanel(page);
      await waitFor(page, "the failure said", () => document.querySelector("#folio-comments-list .comments-failed")?.textContent?.includes("Comments could not be loaded.") === true);
      expect(await page.$(card(1))).toBeNull();
      tab.trouble = null;
      await press(page, "#folio-comments-list", "Try again");
      await page.waitForSelector(card(1), { timeout: WAIT_MS });
      expect(await page.$("#folio-comments-list .comments-failed")).toBeNull();

      await pressOn(page, `${card(1)} .where`);
      await page.type(`${card(1)} .box textarea`, "Kept after a failure");
      tab.trouble = (q) => (q.startsWith("POST ") && q.endsWith("/replies") ? "drop" : null);
      await press(page, `${card(1)} .box`, "Comment");
      await waitFor(page, "the failure under the box", (s: string) => {
        const error = document.querySelector<HTMLElement>(`${s} .box .box-error`);
        return error !== null && !error.hidden && error.textContent !== "";
      }, card(1));
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("Kept after a failure");
      tab.trouble = null;
      await press(page, `${card(1)} .box`, "Comment");
      await waitFor(page, "the reply", (s: string) => document.querySelectorAll(`${s} .comment`).length === 2, card(1));
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("");
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("the pins' host is put back when the page removes it", async () => {
    const id = await publish(r, PAGE);
    await startThread(id, { text: "kept", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      expect(await pinOn(page, 1, "#first")).toBe(true);
      await inFrame(page, () => (window as unknown as { __folioTestRoots: ShadowRoot[] }).__folioTestRoots[0]!.host.remove());
      await untilFrame(page, "the host back on the root element", () =>
        (window as unknown as { __folioTestRoots: ShadowRoot[] }).__folioTestRoots[0]!.host.parentNode === document.documentElement);
      expect(await pinOn(page, 1, "#first")).toBe(true);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  const TALL = `<title>Tall</title>
<p id="top">The spot near the top of the page.</p>
<div style="height: 3000px"></div>
<p id="far">The spot far down the page.</p>`;

  test("a pin opens its thread in the panel; a thread opened in the panel shows its spot and marks its pin", async () => {
    const id = await publish(r, TALL);
    await startThread(id, { text: "near", anchor: quoteOf("#top", "The spot near the top") });
    await startThread(id, { text: "far away", anchor: quoteOf("#far", "The spot far down") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      expect(await pinOn(page, 1, "#top")).toBe(true);
      expect(await shown(page, "#folio-comments")).toBe(false);
      const pin = (await pins(page)).find((p) => p.text === "1")!;
      const frameBox = (await (await page.$("#folio-frame"))!.boundingBox())!;
      await page.mouse.click(frameBox.x + pin.left + 8, frameBox.y + pin.bottom - 8);
      await waitFor(page, "the panel on thread 1", (s: string) => document.querySelector(s)?.classList.contains("active") === true, card(1));
      expect(await shown(page, "#folio-comments")).toBe(true);

      await pressOn(page, `${card(2)} .where`);
      await untilFrame(page, "the far spot in view", () => {
        const box = document.getElementById("far")!.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= innerHeight;
      });
      expect(await pinOn(page, 2, "#far")).toBe(true);
      await untilFrame(page, "pin 2 marked", () =>
        ((window as unknown as { __folioTestRoots?: ShadowRoot[] }).__folioTestRoots ?? [])
          .flatMap((root) => [...root.querySelectorAll("button")]).find((b) => b.textContent === "2")?.getAttribute("aria-current") === "true");
      expect((await pins(page)).filter((p) => p.current === "true").map((p) => p.text)).toEqual(["2"]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  // A filter or a transform on <html> makes it the box the pins' host is placed in, instead of the window.
  test.each([
    ["a filter", "filter: invert(1)"],
    ["a transform", "transform: translate(30px, 40px)"],
  ])("with %s on the root element, a pin stands on its spot after the page is scrolled", async (_, rule) => {
    const id = await publish(r, `<style>html { ${rule} }</style>${TALL}`);
    await startThread(id, { text: "far away", anchor: quoteOf("#far", "The spot far down") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await inFrame(page, () => document.getElementById("far")!.scrollIntoView({ block: "center" }));
      await untilFrame(page, "the page scrolled", () => scrollY > 1000);
      expect(await pinOn(page, 1, "#far")).toBe(true);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("the pin of the thread already open brings its card into view", async () => {
    const id = await publish(r, PAGE);
    await startThread(id, { text: "The pinned one", anchor: quoteOf("#first", "First paragraph") });
    for (let i = 2; i <= 12; i++) await startThread(id, { text: `Whole page thread ${i}, long enough to take a few lines of the panel's width.` });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await page.waitForSelector(`${card(1)} .box textarea`, { timeout: WAIT_MS });
      await page.waitForSelector(card(12), { timeout: WAIT_MS });
      // Whether the card `s` names is (want true) or is not (want false) wholly in the list's view.
      const inView = (s: string, want: boolean) => {
        const list = document.getElementById("folio-comments-list")!.getBoundingClientRect();
        const box = document.querySelector(s)!.getBoundingClientRect();
        return (box.top >= list.top - 1 && box.bottom <= list.bottom + 1) === want;
      };
      await page.$eval("#folio-comments-list", (e) => e.scrollTo({ top: e.scrollHeight }));
      await waitFor(page, "card 1 scrolled out of view", inView, card(1), false);
      expect(await pinOn(page, 1, "#first")).toBe(true);
      const pin = (await pins(page)).find((p) => p.text === "1")!;
      const frameBox = (await (await page.$("#folio-frame"))!.boundingBox())!;
      await page.mouse.click(frameBox.x + pin.left + 8, frameBox.y + pin.bottom - 8);
      await waitFor(page, "card 1 in view", inView, card(1), true);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a real click on another thread's pin while typing in a box opens that thread, and the box keeps its text", async () => {
    const id = await publish(r, PAGE);
    await startThread(id, { text: "On the first", anchor: quoteOf("#first", "First paragraph") });
    await startThread(id, { text: "On the second", anchor: quoteOf("#second", "Second paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await page.type(`${card(1)} .box textarea`, "Half typed");
      expect(await pinOn(page, 2, "#second")).toBe(true);
      const pin = (await pins(page)).find((p) => p.text === "2")!;
      const frameBox = (await (await page.$("#folio-frame"))!.boundingBox())!;
      await page.mouse.click(frameBox.x + pin.left + 8, frameBox.y + pin.bottom - 8);
      await waitFor(page, "thread 2 open", (s: string) => document.querySelector(s)?.classList.contains("active") === true, card(2));
      await pressOn(page, `${card(1)} .where`);
      await page.waitForSelector(`${card(1)} .box textarea`, { timeout: WAIT_MS });
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("Half typed");
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("reply, Resolve, Reopen, delete a reply and the thread after the question", async () => {
    const id = await publish(r, PAGE);
    await startThread(id, { text: "Starting words", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await page.waitForSelector(`${card(1)} .box textarea`, { timeout: WAIT_MS });
      expect(await textOf(page, `${card(1)} .num`)).toBe("#1");
      expect(await textOf(page, `${card(1)} .where`)).toBe("“First paragraph”");
      expect(await page.$(`${card(1)} .ver`)).toBeNull(); // made on the version on screen
      await page.type(`${card(1)} .box textarea`, "A reply\non two lines");
      await press(page, `${card(1)} .box`, "Comment");
      await waitFor(page, "the reply", (s: string) => document.querySelectorAll(`${s} .comment`).length === 2, card(1));
      expect(await page.$$eval(`${card(1)} .comment .text`, (els) => els.map((e) => e.textContent))).toEqual(["Starting words", "A reply\non two lines"]);
      expect(await page.$eval(`${card(1)} .comment .text`, (e) => getComputedStyle(e).whiteSpace)).toBe("pre-wrap");
      expect((await page.$$eval(`${card(1)} .comment .who`, (els) => els.map((e) => e.textContent)))).toEqual(["bob", "bob"]);
      expect((await threadsOf(id))[0].count).toBe(2);

      await press(page, `${card(1)}`, "Resolve");
      await waitFor(page, "the card to leave Open", (s: string) => document.querySelector(s) === null, card(1));
      await noPins(page);
      await waitFor(page, "the count", () => document.querySelector("#folio-comments-toggle")?.textContent?.replace(/\s+/g, " ").trim() === "Comments 0");
      expect(await textOf(page, "#folio-comments-list")).toBe("No open comments. Press Comment, then click the page.");
      await press(page, "#folio-comments", "Resolved");
      await press(page, card(1), "Reopen");
      await waitFor(page, "the card to leave Resolved", (s: string) => document.querySelector(s) === null, card(1));
      expect(await textOf(page, "#folio-comments-list")).toBe("No resolved comments.");
      await press(page, "#folio-comments", "Open");
      await page.waitForSelector(card(1), { timeout: WAIT_MS });
      expect(await pinOn(page, 1, "#first")).toBe(true);
      expect((await threadsOf(id, "open"))).toHaveLength(1);

      await pressOn(page, `${card(1)} .where`);
      await press(page, `${card(1)} .comment + .comment`, "Delete");
      expect(await textOf(page, `${card(1)} .question`)).toContain("Delete this comment?");
      await press(page, `${card(1)} .question`, "Delete");
      await waitFor(page, "the reply to go", (s: string) => document.querySelectorAll(`${s} .comment`).length === 1, card(1));

      await press(page, `${card(1)} .actions`, "Delete thread");
      expect(await textOf(page, `${card(1)} .question`)).toContain("Delete this thread and its replies?");
      await press(page, `${card(1)} .question`, "Cancel");
      expect(await page.$(`${card(1)} .question`)).toBeNull();
      await press(page, `${card(1)} .actions`, "Delete thread");
      await press(page, `${card(1)} .question`, "Delete");
      await waitFor(page, "the card to go", (s: string) => document.querySelector(s) === null, card(1));
      expect(await threadsOf(id)).toEqual([]);
      await noPins(page);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("live: a thread, a reply and a delete made by someone else appear without a reload", async () => {
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      const thread = await startThread(id, { text: "Seen from afar", anchor: quoteOf("#second", "Second paragraph") }, alice);
      await waitFor(page, "alice's card", (s: string) => document.querySelector(s)?.textContent?.includes("Seen from afar") === true, card(1));
      expect(await pinOn(page, 1, "#second")).toBe(true);
      await waitFor(page, "the count", () => document.querySelector("#folio-comments-toggle")?.textContent?.replace(/\s+/g, " ").trim() === "Comments 1");
      await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, alice, { text: "And a reply" });
      // Not open in the panel, the card says how many comments there are; opened, it shows them.
      await waitFor(page, "the count of alice's comments", (s: string) => document.querySelector(`${s} .thread-count`)?.textContent === "2 comments", card(1));
      await pressOn(page, `${card(1)} .where`);
      await waitFor(page, "alice's reply", (s: string) => document.querySelector(s)?.textContent?.includes("And a reply") === true, card(1));
      await press(page, "#folio-comments", "Open"); // the thread is left, so a delete takes its card away
      await call("DELETE", `/api/artifacts/${id}/comments/${thread.id}`, alice);
      await waitFor(page, "the card to go", (s: string) => document.querySelector(s) === null, card(1));
      await noPins(page);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a card not open shows the first comment and how many comments the thread has, live too; opened, it shows every comment", async () => {
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    const thread = await startThread(id, { text: "First words" });
    await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, alice, { text: "A reply made before" });
    await startThread(id, { text: "A thread of one" });
    const tab = await openViewer(id);
    const { page } = tab;
    const texts = (n: number) => page.$$eval(`${card(n)} .comment .text`, (els) => els.map((e) => e.textContent));
    const countOf = (n: number) => page.$eval(card(n), (e) => e.querySelector(".thread-count")?.textContent ?? null);
    try {
      await openPanel(page);
      await waitFor(page, "the count on card 1", (s: string) => document.querySelector(`${s} .thread-count`)?.textContent === "2 comments", card(1));
      expect(await texts(1)).toEqual(["First words"]);
      expect(await texts(2)).toEqual(["A thread of one"]);
      expect(await countOf(2)).toBeNull(); // a thread of one says no count

      await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, alice, { text: "A live reply" });
      await waitFor(page, "the new count on card 1", (s: string) => document.querySelector(`${s} .thread-count`)?.textContent === "3 comments", card(1));
      expect(await texts(1)).toEqual(["First words"]);

      await pressOn(page, `${card(1)} .where`);
      await waitFor(page, "every comment of thread 1", (s: string) => document.querySelectorAll(`${s} .comment`).length === 3, card(1));
      expect(await texts(1)).toEqual(["First words", "A reply made before", "A live reply"]);
      expect(await countOf(1)).toBeNull();
      expect(await texts(2)).toEqual(["A thread of one"]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("an agent's comment is shown under its name and the person it acts for, even when its name is another person's", async () => {
    const id = await publish(r, PAGE);
    const thread = await startThread(id, { text: "Is this ready?" });
    const agent = { Authorization: `Bearer ${createAgentToken(r.srv.db, "alice", "bob")}` }; // bob's token, named alice
    await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, agent, { text: "Yes, ship it." });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await waitFor(page, "both comments", (s: string) => document.querySelectorAll(`${s} .comment`).length === 2, card(1));
      expect(await page.$$eval(`${card(1)} .comment .who`, (els) => els.map((e) => e.textContent))).toEqual(["bob", "alice (agent of bob)"]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });
});

describe("versions and files", () => {
  test("a kept spot keeps its pin in version 2, a removed one is said to be gone, and another file pins only its own threads", async () => {
    const id = await publish(r, `<title>Versions</title>
<p id="keep">Kept words stay in every version.</p>
<p id="drop">Dropped words leave in version two.</p>`);
    await startThread(id, { text: "keep", anchor: quoteOf("#keep", "Kept words stay") });
    await startThread(id, { text: "drop", anchor: quoteOf("#drop", "Dropped words leave") });
    await publishVersion(id, 1, `<title>Versions</title>
<p>A new opening line.</p>
<p id="keep">Kept words stay in every version.</p>
<p><a id="other" href="other.html">The other file</a></p>`, { "other.html": `<title>Other</title><p id="here">Words of the other file.</p>` });
    await startThread(id, { text: "other", version: 2, anchor: { file: "other.html", ...quoteOf("#here", "Words of the other file") } });

    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      expect(await pinOn(page, 1, "#keep")).toBe(true);
      await waitFor(page, "thread 2 said to be gone", (s: string) => document.querySelector(`${s} .thread-note`)?.textContent === "The spot this was on is not on this version.", card(2));
      expect(await textOf(page, `${card(1)} .ver`)).toBe("v1");
      expect(await page.$(`${card(1)} .thread-note`)).toBeNull();
      expect(await page.$(`${card(3)} .thread-note`)).toBeNull();
      expect((await pins(page)).map((p) => p.text)).toEqual(["1"]);

      await clickInFrame(page, "#other");
      await untilFrame(page, "the other file", () => document.getElementById("here") !== null);
      expect(await pinOn(page, 3, "#here")).toBe(true);
      await waitFor(page, "thread 2 no longer said to be gone", (s: string) => document.querySelector(`${s} .thread-note`) === null, card(2));
      await Bun.sleep(1500); // past the second a spot must stay unfound before it is called missing
      expect(await page.$$("#folio-comments-list .thread-note")).toHaveLength(0);
      expect((await pins(page)).map((p) => p.text)).toEqual(["3"]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a comment on words the page changes itself keeps its pin while the page is open and after a reload, and is gone from a version without them", async () => {
    const id = await publish(r, `<title>Counter</title>
<p id="seen">Seen 0 times</p>
<p>Words that stay.</p>
<script>
  const seen = Number(localStorage.getItem("seen") ?? 0);
  const p = document.getElementById("seen");
  p.textContent = "Seen " + seen + " times";
  setTimeout(() => {
    localStorage.setItem("seen", String(seen + 1));
    p.textContent = "Seen " + (seen + 1) + " times";
  }, 1000);
</script>`);
    await startThread(id, { text: "counted", anchor: quoteOf("#seen", "Seen 0 times") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      expect(await pinOn(page, 1, "#seen")).toBe(true);
      await untilFrame(page, "the page to change its words", () => document.getElementById("seen")?.textContent === "Seen 1 times");
      await Bun.sleep(1500); // past the second a spot must stay unfound before it is called missing
      expect(await pinOn(page, 1, "#seen")).toBe(true);
      expect(await page.$$("#folio-comments-list .thread-note")).toHaveLength(0);

      // Reloaded, the page shows other words from the start; on the version the thread was made on, its path holds.
      await inFrame(page, () => {
        (window as unknown as { before: boolean }).before = true;
      });
      await page.click("#folio-reload");
      await untilFrame(page, "the reloaded page", () =>
        !(window as unknown as { before?: boolean }).before && document.readyState === "complete" && document.getElementById("seen")?.textContent !== "Seen 0 times");
      expect(await pinOn(page, 1, "#seen")).toBe(true);
      await Bun.sleep(1500);
      expect(await pinOn(page, 1, "#seen")).toBe(true);
      expect(await page.$$("#folio-comments-list .thread-note")).toHaveLength(0);

      // A new version without those words: the spot is gone there.
      await publishVersion(id, 1, `<title>Counter</title><p id="seen">Different words now.</p><p>Words that stay.</p>`);
      await untilFrame(page, "version 2", () => document.getElementById("seen")?.textContent === "Different words now.");
      await waitFor(page, "thread 1 said to be gone", (s: string) => document.querySelector(`${s} .thread-note`)?.textContent === "The spot this was on is not on this version.", card(1));
      expect(await pins(page)).toEqual([]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a move to another version reads the comments again once its stream is open", async () => {
    const id = await publish(r, PAGE);
    await publishVersion(id, 1, `${PAGE}<p>And a third paragraph.</p>`);
    await startThread(id, { text: "on one", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    const lists = () => tab.requests.filter((q) => q === `GET /api/artifacts/${id}/comments?show=open`).length;
    try {
      expect(await pinOn(page, 1, "#first")).toBe(true);
      const before = lists();
      expect(before).toBe(1);
      await page.select("#folio-version", "1");
      await untilFrame(page, "version 1", () => document.readyState === "complete" && !document.body.innerText.includes("third paragraph"));
      const deadline = Date.now() + WAIT_MS;
      while (lists() === before && Date.now() < deadline) await Bun.sleep(50);
      expect(lists()).toBe(before + 1);
      expect(tab.requests.some((q) => q.startsWith(`GET /api/artifacts/${id}/events?v=1`))).toBe(true);
      expect(await pinOn(page, 1, "#first")).toBe(true);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  // RF2
  test("a page that rebuilds its body after load with the same words keeps its pin, and nothing is called missing", async () => {
    const id = await publish(r, `<title>Rebuilt</title>
<p id="first">Words that are put back in new markup.</p>
<script>addEventListener("load", () => setTimeout(() => {
  document.body.innerHTML = '<div class="again"><section><p id="first">Words that are put back in new markup.</p></section></div>';
}, 300));</script>`);
    await startThread(id, { text: "rebuilt", anchor: quoteOf("body > p:nth-of-type(1)", "Words that are put back") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await untilFrame(page, "the rebuilt body", () => document.querySelector(".again") !== null);
      await Bun.sleep(1500); // past the second a spot must stay unfound before it is called missing
      expect(await pinOn(page, 1, ".again #first")).toBe(true);
      expect(await page.$$("#folio-comments-list .thread-note")).toHaveLength(0);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });
});

describe("the page is not trusted", () => {
  // A hostile page can hold the runtime's port: its script runs before the handshake, so it can catch the
  // port as the runtime sets its onmessage, and send the shell what it likes. No hook in the product.
  const PORT_THIEF = `<script>
    const set = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
    Object.defineProperty(MessagePort.prototype, "onmessage", { configurable: true, get: set.get, set(fn) {
      window.stolen = this;
      this.addEventListener("message", (e) => window.heard.push(JSON.stringify(e.data))); // all the shell sends the page
      set.set.call(this, fn);
    } });
    window.heard = [];
    window.say = (id, method, args) => new Promise((resolve) => {
      const heard = (e) => {
        if (e.data?.id !== id) return;
        window.stolen.removeEventListener("message", heard);
        resolve(e.data);
      };
      window.stolen.addEventListener("message", heard);
      window.stolen.postMessage({ id, cap: "comments.ui", method, args });
    });
  </script>`;
  type Thief = { stolen?: MessagePort; heard: string[]; say: (id: number, method: string, args: unknown[]) => Promise<unknown> };

  test("a page holding the port: a pick with the mode off and a pin for a thread not held do nothing; a pin reads its thread once", async () => {
    const id = await publish(r, `${PAGE}${PORT_THIEF}`);
    // The label is the caller's own words over the API: the page is never told it.
    const thread = await startThread(id, { text: "Start of it", anchor: { ...quoteOf("#first", "First paragraph"), label: "Planted label words" } });
    await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, bob, { text: "A reply not read yet" });
    const tab = await openViewer(id);
    const { page } = tab;
    const reads = () => tab.requests.filter((q) => q === `GET /api/artifacts/${id}/comments/${thread.id}`).length;
    const say = (n: number, method: string, args: unknown[]) =>
      inFrame(page, (n: number, method: string, args: unknown[]) => (window as unknown as Thief).say(n, method, args), n, method, args);
    try {
      expect(await pinOn(page, 1, "#first")).toBe(true);
      await untilFrame(page, "the port in the page's hands", () => (window as unknown as Thief).stolen !== undefined);
      expect(reads()).toBe(0); // the list's first comment and count; nothing read ahead

      expect(await say(9001, "picked", [{ file: "index.html", path: "#second", label: "Planted" }])).toEqual({ id: 9001, ok: true, value: null });
      expect(await say(9002, "pin", ["not-a-thread"])).toEqual({ id: 9002, ok: true, value: null });
      expect(await say(9003, "placed", [{ missing: ["not-a-thread", thread.id, 7] }])).toEqual({ id: 9003, ok: true, value: null });
      expect(await say(9004, "nonsense", [1, 2, 3])).toEqual({ id: 9004, ok: true, value: null });
      expect(await shown(page, "#folio-comments")).toBe(false);
      expect(await page.$("#folio-comments-list .composer")).toBeNull();
      expect(await page.$eval("#folio-comment", (e) => e.getAttribute("aria-pressed"))).toBe("false");

      // Five pins for the thread at once: one read, then none once it is read.
      await Promise.all([9005, 9006, 9007, 9008, 9009].map((n) => say(n, "pin", [thread.id])));
      await waitFor(page, "the thread read whole", (s: string) => document.querySelectorAll(`${s} .comment`).length === 2, card(1));
      // `placed` counts for the ids the shell holds, and only those: the page may say its own spots are gone.
      expect(await textOf(page, `${card(1)} .thread-note`)).toBe("The spot this was on is not on this version.");
      await say(9010, "pin", [thread.id]);
      expect(reads()).toBe(1);
      expect(tab.requests.filter((q) => q.includes("/comments") && !q.startsWith("GET "))).toEqual([]);

      // Pins for the thread already open, and readys, draw nothing again (one ready first clears the missing mark).
      await say(9011, "ready", []);
      await waitFor(page, "the missing mark to go", (s: string) => document.querySelector(`${s} .thread-note`) === null, card(1));
      await page.evaluate(() => {
        const w = window as unknown as { draws: number };
        w.draws = 0;
        new MutationObserver((records) => (w.draws += records.length)).observe(document.getElementById("folio-comments-list")!, { childList: true, subtree: true, characterData: true, attributes: true });
      });
      await Promise.all(Array.from({ length: 20 }, (_, i) => say(9100 + i, "pin", [thread.id])));
      await Promise.all(Array.from({ length: 20 }, (_, i) => say(9200 + i, "ready", [])));
      expect(await page.evaluate(() => (window as unknown as { draws: number }).draws)).toBe(0);
      expect(reads()).toBe(1);

      // What the page heard from the shell: thread lists, the mode; no comment's text and no author.
      const heard = await inFrame(page, () => (window as unknown as Thief).heard.join("\n"));
      expect(heard).toContain('"push":"comments.threads"');
      for (const word of ["Start of it", "A reply not read yet", "bob", "Planted label words", '"label"']) expect(heard).not.toContain(word);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a page's pins switching between two threads read the current model once, and each thread once", async () => {
    const id = await publish(r, `${PAGE}${PORT_THIEF}`);
    const one = await startThread(id, { text: "On the first", anchor: quoteOf("#first", "First paragraph") });
    const two = await startThread(id, { text: "On the second", anchor: quoteOf("#second", "Second paragraph") });
    for (const t of [one, two]) await call("POST", `/api/artifacts/${id}/comments/${t.id}/replies`, bob, { text: "A reply, so the thread is read whole" });
    const tab = await openViewer(id);
    const { page } = tab;
    const say = (n: number, method: string, args: unknown[]) =>
      inFrame(page, (n: number, method: string, args: unknown[]) => (window as unknown as Thief).say(n, method, args), n, method, args);
    const modelReads = () => tab.requests.filter((q) => q === "GET /api/models").length;
    try {
      expect(await pinOn(page, 2, "#second")).toBe(true);
      await untilFrame(page, "the port in the page's hands", () => (window as unknown as Thief).stolen !== undefined);
      const before = modelReads(); // the shell's own, as it starts
      for (let i = 0; i < 20; i++) await say(9300 + i, "pin", [i % 2 === 0 ? one.id : two.id]);
      await waitFor(page, "thread 2 open", (s: string) => document.querySelector(s)?.classList.contains("active") === true, card(2));
      await Bun.sleep(300); // time for any request the pins caused
      expect(modelReads()).toBe(before + 1); // the first pin's, for the panel's boxes; none after it
      for (const t of [one, two]) expect(tab.requests.filter((q) => q === `GET /api/artifacts/${id}/comments/${t.id}`)).toHaveLength(1);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a page's pin while a box has the focus changes nothing", async () => {
    const id = await publish(r, `${PAGE}${PORT_THIEF}`);
    await startThread(id, { text: "On the first", anchor: quoteOf("#first", "First paragraph") });
    const two = await startThread(id, { text: "On the second", anchor: quoteOf("#second", "Second paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      expect(await pinOn(page, 2, "#second")).toBe(true);
      await untilFrame(page, "the port in the page's hands", () => (window as unknown as Thief).stolen !== undefined);
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await page.type(`${card(1)} .box textarea`, "Half typed");
      expect(await inFrame(page, (id: string) => (window as unknown as Thief).say(9400, "pin", [id]), two.id)).toEqual({ id: 9400, ok: true, value: null });
      await Bun.sleep(300); // time for the pin to be acted on, had it been
      expect(await page.$eval(card(1), (e) => e.classList.contains("active"))).toBe(true);
      expect(await page.$eval(card(2), (e) => e.classList.contains("active"))).toBe(false);
      expect(await page.evaluate((s: string) => document.activeElement === document.querySelector(s), `${card(1)} .box textarea`)).toBe(true);
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("Half typed");
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a fault in the shell's comments code is not told to the page: its call is answered as any other", async () => {
    const id = await publish(r, `${PAGE}${PORT_THIEF}`);
    const thread = await startThread(id, { text: "On the first", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      expect(await pinOn(page, 1, "#first")).toBe(true);
      await untilFrame(page, "the port in the page's hands", () => (window as unknown as Thief).stolen !== undefined);
      // The pin opens the thread, which brings its card into view: that throws, in the shell.
      await page.evaluate(() => {
        Element.prototype.scrollIntoView = () => {
          throw new Error("Words of the shell's own fault");
        };
      });
      expect(await inFrame(page, (id: string) => (window as unknown as Thief).say(9500, "pin", [id]), thread.id)).toEqual({ id: 9500, ok: true, value: null });
      const heard = await inFrame(page, () => (window as unknown as Thief).heard.join("\n"));
      expect(heard).not.toContain("Words of the shell's own fault");
    } finally {
      await tab.page.close();
    }
  });

  test("after access drops, the reloaded page is sent no thread, even when the artifact's info comes late", async () => {
    const id = await publish(r, `${PAGE}${PORT_THIEF}`);
    await grant(id, "comment");
    await startThread(id, { text: "Seen before the change", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id, alice);
    const { page } = tab;
    try {
      expect(await pinOn(page, 1, "#first")).toBe(true);
      await inFrame(page, () => {
        (window as unknown as { before: boolean }).before = true;
      });
      tab.trouble = (q) => (q === `GET /api/artifacts/${id}` ? "late" : null); // the info read again after the change
      await grant(id, "view");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); // the shell checks its link
      await untilFrame(page, "the page loaded again under its new link", () =>
        !(window as unknown as { before?: boolean }).before && document.readyState === "complete" && (window as unknown as Thief).stolen !== undefined);
      await waitFor(page, "the comments to go", () => document.querySelector<HTMLElement>("#folio-comments-toggle")?.hidden === true);
      await Bun.sleep(500); // time for the new document's word to the shell, and any answer
      const heard = await inFrame(page, () => (window as unknown as Thief).heard);
      const threadLists = heard.map((m) => JSON.parse(m)).filter((m) => m.push === "comments.threads");
      expect(threadLists.filter((m) => m.data.threads.length > 0)).toEqual([]);
      expect(await pins(page)).toEqual([]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("after access drops, a version picked while the artifact's info is read again is sent no thread either", async () => {
    const id = await publish(r, `${PAGE}${PORT_THIEF}`);
    await publishVersion(id, 1, `${PAGE}<p>And a third paragraph.</p>${PORT_THIEF}`);
    await grant(id, "comment");
    await startThread(id, { text: "Seen before the change", version: 2, anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id, alice);
    const { page } = tab;
    const infoReads = () => tab.requests.filter((q) => q === `GET /api/artifacts/${id}`).length;
    try {
      expect(await pinOn(page, 1, "#first")).toBe(true);
      const before = infoReads();
      // The info read again after the change comes late, and so does the list the new version's stream reads
      // (which would otherwise withdraw the comments first, with its 404).
      const late = [`GET /api/artifacts/${id}`, `GET /api/artifacts/${id}/comments?show=open`];
      tab.trouble = (q) => (late.includes(q) ? "late" : null);
      await grant(id, "view");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); // the shell checks its link
      const deadline = Date.now() + WAIT_MS;
      while (infoReads() === before && Date.now() < deadline) await Bun.sleep(20);
      expect(infoReads()).toBe(before + 1);
      await page.select("#folio-version", "1"); // a newer move, while that read is on its way
      await untilFrame(page, "version 1 under the new link", () =>
        document.readyState === "complete" && !document.body.innerText.includes("third paragraph") && (window as unknown as Thief).stolen !== undefined);
      await waitFor(page, "the comments to go", () => document.querySelector<HTMLElement>("#folio-comments-toggle")?.hidden === true);
      await Bun.sleep(500); // time for the new document's word to the shell, and any answer
      const heard = await inFrame(page, () => (window as unknown as Thief).heard);
      const threadLists = heard.map((m) => JSON.parse(m)).filter((m) => m.push === "comments.threads");
      expect(threadLists.filter((m) => m.data.threads.length > 0)).toEqual([]);
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("the thread open in the panel, deleted while the stream missed it, says so on the next list and keeps its box", async () => {
    const id = await publish(r, PAGE);
    await publishVersion(id, 1, `${PAGE}<p>And a third paragraph.</p>`);
    const thread = await startThread(id, { text: "Soon gone unseen", version: 2, anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await page.type(`${card(1)} .box textarea`, "Half typed");
      // Gone with no event, as in a gap in the stream; a move to another version reads the list again.
      r.srv.db.query("DELETE FROM comment_threads WHERE id = ?").run(thread.id);
      await page.select("#folio-version", "1");
      await waitFor(page, "the thread said to be deleted", (s: string) => document.querySelector(s)?.textContent?.includes("This thread was deleted.") === true, card(1));
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("Half typed");
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("the thread open in the panel, resolved by someone else, stays with its box until the person leaves it", async () => {
    const id = await publish(r, PAGE);
    await publishVersion(id, 1, `${PAGE}<p>And a third paragraph.</p>`);
    await grant(id, "comment");
    const thread = await startThread(id, { text: "Being answered", version: 2, anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await page.type(`${card(1)} .box textarea`, "Still typing");
      await call("PATCH", `/api/artifacts/${id}/comments/${thread.id}`, alice, { resolved: true });
      await waitFor(page, "the card marked resolved", (s: string) => document.querySelector(s)?.classList.contains("resolved") === true, card(1));
      await noPins(page);
      expect(await page.$eval("#folio-comments-open", (e) => e.getAttribute("aria-pressed"))).toBe("true");
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("Still typing");
      expect(await textOf(page, `${card(1)} .thread-head button`)).toBe("Reopen");

      // A list read again (a move to another version) keeps it too.
      const lists = () => tab.requests.filter((q) => q === `GET /api/artifacts/${id}/comments?show=open`).length;
      const before = lists();
      await page.select("#folio-version", "1");
      const deadline = Date.now() + WAIT_MS;
      while (lists() === before && Date.now() < deadline) await Bun.sleep(50);
      expect(lists()).toBe(before + 1);
      await Bun.sleep(300); // the list's answer applied
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("Still typing");

      // Left (the panel closed and opened again), it is under Resolved only.
      await page.click("#folio-comments-close");
      await page.click("#folio-comments-toggle");
      await waitFor(page, "the card to leave Open", (s: string) => document.querySelector(s) === null, card(1));
      await press(page, "#folio-comments", "Resolved");
      await page.waitForSelector(card(1), { timeout: WAIT_MS });
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  // RF3
  test("a thread deleted while a reply is half typed: Comment says so and keeps the text", async () => {
    const id = await publish(r, PAGE);
    const thread = await startThread(id, { text: "Soon gone", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await page.type(`${card(1)} .box textarea`, "Half a thou");
      await call("DELETE", `/api/artifacts/${id}/comments/${thread.id}`, bob);
      await press(page, `${card(1)} .box`, "Comment");
      await waitFor(page, "the thread said to be deleted", (s: string) => document.querySelector(s)?.textContent?.includes("This thread was deleted.") === true, card(1));
      expect(await page.$eval(`${card(1)} .box textarea`, (e) => (e as HTMLTextAreaElement).value)).toBe("Half a thou");
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a page holding the port hears nothing of a model's answer, while it arrives or after", async () => {
    const id = await publish(r, `${PAGE}${PORT_THIEF}`);
    const thread = await startThread(id, { text: "Asked of the model", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    const heard = () => inFrame(page, () => (window as unknown as Thief).heard.join("\n"));
    try {
      expect(await pinOn(page, 1, "#first")).toBe(true);
      await untilFrame(page, "the port in the page's hands", () => (window as unknown as Thief).stolen !== undefined);
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      ANSWERS.pieceMs = 1000;
      fake.setMode("bold");
      try {
        const asked = "Silver otters juggle pebbles";
        await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, bob, { text: asked, then: "model", version: 1 });
        await waitFor(page, "the answer arriving", (s: string) => document.querySelector(s)?.textContent?.includes("**Hel") === true, card(1));
        const arriving = await heard();
        await waitFor(page, "the answer ended", (s: string) =>
          document.querySelector(`${s} strong`)?.textContent === "Hello" && !document.querySelector(s)!.textContent!.includes("Answering"), card(1));
        const ended = await heard();
        for (const all of [arriving, ended]) {
          for (const word of ["comment-text", '"comments"', "Hel", asked, "Asked of the model", "model-one", "bob"]) expect(all).not.toContain(word);
        }
        const kinds = new Set(ended.split("\n").map((m) => JSON.parse(m)).filter((m) => typeof m.push === "string").map((m) => m.push));
        expect(kinds.has("comments.threads")).toBe(true);
        for (const kind of [...kinds].filter((k) => k.startsWith("comment"))) expect(["comments.threads", "comments.mode", "comments.reveal"]).toContain(kind);
      } finally {
        fake.reset();
        Object.assign(ANSWERS, SAVED_ANSWERS);
      }
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("a deleted thread kept open with its box leaves the list when its box is cancelled", async () => {
    const id = await publish(r, PAGE);
    const thread = await startThread(id, { text: "Soon gone", anchor: quoteOf("#first", "First paragraph") });
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await page.type(`${card(1)} .box textarea`, "Never sent");
      await call("DELETE", `/api/artifacts/${id}/comments/${thread.id}`, bob);
      await waitFor(page, "the thread said to be deleted", (s: string) => document.querySelector(s)?.textContent?.includes("This thread was deleted.") === true, card(1));
      await press(page, `${card(1)} .box`, "Cancel");
      await waitFor(page, "the card to go", (s: string) => document.querySelector(s) === null, card(1));
      expect(await textOf(page, "#folio-comments-list")).toBe("No open comments. Press Comment, then click the page.");
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });

  test("no comment text, no author and no model's answer is ever in the framed document", async () => {
    const id = await publish(r, PAGE);
    await grant(id, "comment");
    const sentence = "Purple elephants dance at midnight";
    const thread = await startThread(id, { text: sentence, anchor: quoteOf("#first", "First paragraph") }, alice);
    const tab = await openViewer(id);
    const { page } = tab;
    try {
      await openPanel(page);
      await pressOn(page, `${card(1)} .where`);
      await waitFor(page, "the thread", (s: string, t: string) => document.querySelector(s)?.textContent?.includes(t) === true, card(1), sentence);
      expect(await pinOn(page, 1, "#first")).toBe(true);
      const later = "Quiet llamas hum softly";
      await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, alice, { text: later });
      await waitFor(page, "the live reply", (s: string, t: string) => document.querySelector(s)?.textContent?.includes(t) === true, card(1), later);
      const everything = await frameDocument(page);
      expect(everything).toContain("First paragraph of the plan");
      expect(everything).toContain('aria-label="Comment 1"');
      for (const word of [sentence, later, "alice"]) expect(everything).not.toContain(word);

      // A model's answer, while it arrives ("**Hel", a second alone on screen) and after it has ended ("**Hello**").
      const helsBefore = everything.split("Hel").length; // the pins' style names Helvetica
      const asked = "Grey herons wade slowly";
      ANSWERS.pieceMs = 1000;
      fake.setMode("bold");
      try {
        await call("POST", `/api/artifacts/${id}/comments/${thread.id}/replies`, bob, { text: asked, then: "model", version: 1 });
        await waitFor(page, "the answer arriving", (s: string) => document.querySelector(s)?.textContent?.includes("**Hel") === true, card(1));
        const arriving = await frameDocument(page);
        expect(arriving.split("Hel").length).toBe(helsBefore);
        for (const word of [asked, "**Hel", "fake/model-one", "model-one"]) expect(arriving).not.toContain(word);
        await waitFor(page, "the answer ended", (s: string) =>
          document.querySelector(`${s} strong`)?.textContent === "Hello" && !document.querySelector(s)!.textContent!.includes("Answering"), card(1));
        const ended = await frameDocument(page);
        for (const word of [asked, "Hello", "fake/model-one", "model-one"]) expect(ended).not.toContain(word);
      } finally {
        fake.reset();
        Object.assign(ANSWERS, SAVED_ANSWERS);
      }
      expect(tab.errors).toEqual([]); // the page and the shell threw nothing
    } finally {
      await tab.page.close();
    }
  });
});
