// End-to-end flows through the viewer in real Chrome, signed in the way a real browser is: a small
// gateway in front of the app port adds the identity to every request, so a new tab is signed in too.
// Chrome's popup blocker is left ON here (puppeteer turns it off by default), because the rule that a
// page cannot open a tab without a click is part of what these tests check.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type Frame, type Page } from "puppeteer-core";
import { createArtifact } from "../../src/domain/artifacts";
import { SANDBOX_TOKENS } from "../../src/http/sandbox";
import { publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
setDefaultTimeout(40_000);

const HEADERS = { bob: { "Folio-Gateway-Key": "gw-key", "Remote-User": "bob" }, alice: { "Folio-Gateway-Key": "gw-key", "Remote-User": "alice" } };
type Who = keyof typeof HEADERS;

let main: Running;
let browser: Browser;
let gateway: ReturnType<typeof Bun.serve>;
let outside: ReturnType<typeof Bun.serve>;
let whoIsSignedIn: Who = "bob";
let outsideUrl: string;

beforeAll(async () => {
  // The gateway has to exist before the app, whose public origin it is.
  const forward = { target: "" };
  gateway = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const headers = new Headers(req.headers);
      for (const [k, v] of Object.entries(HEADERS[whoIsSignedIn])) headers.set(k, v);
      headers.delete("host");
      return fetch(`${forward.target}${url.pathname}${url.search}`, {
        method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(), redirect: "manual",
      });
    },
  });
  main = await start({ FOLIO_PUBLIC_APP_ORIGIN: `http://127.0.0.1:${gateway.port}` });
  forward.target = main.app;
  main.app = `http://127.0.0.1:${gateway.port}`;
  outside = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<title>Outside</title><p>outside page</p>", { headers: { "Content-Type": "text/html" } }) });
  outsideUrl = `http://127.0.0.1:${outside.port}/page`;
  browser = await puppeteer.launch({ executablePath: main.cfg.chromePath!, headless: true, ignoreDefaultArgs: ["--disable-popup-blocking"] });
});

afterAll(async () => {
  await browser?.close();
  await outside?.stop(true);
  await stop(main);
  await gateway?.stop(true);
});

async function openViewer(id: string): Promise<{ page: Page; frame: Frame; lines: string[] }> {
  const page = await browser.newPage();
  const lines: string[] = [];
  page.on("console", (m) => lines.push(m.text()));
  await page.goto(`${main.app}/a/${id}`);
  const handle = await page.waitForSelector("#folio-frame[src]", { timeout: WAIT_MS });
  const frame = (await handle!.contentFrame())!;
  // The frame starts on about:blank and navigates once src is set. Waiting for "body" alone can be
  // satisfied by the blank document, and a click sent while the page replaces it fails with
  // "Cannot find context" (seen under load). Wait for the content origin's document instead.
  const deadline = Date.now() + WAIT_MS;
  while (!frame.url().startsWith(main.content)) {
    if (Date.now() > deadline) throw new Error(`frame never left ${frame.url()}`);
    await Bun.sleep(20);
  }
  await frame.waitForFunction(() => document.readyState === "complete", { timeout: WAIT_MS });
  return { page, frame, lines };
}

async function line(lines: string[], prefix: string): Promise<string> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const hit = lines.find((l) => l.startsWith(prefix));
    if (hit !== undefined) return hit.slice(prefix.length);
    await Bun.sleep(50);
  }
  throw new Error(`no console line starting ${prefix}; saw ${JSON.stringify(lines)}`);
}

const tabs = async () => (await browser.pages()).map((p) => p.url());
const tabOpened = (url: string) => browser.waitForTarget((t) => t.url() === url, { timeout: WAIT_MS });

// What must NOT happen: no tab at `url` turns up within a moment.
async function noTab(url: string): Promise<void> {
  await Bun.sleep(700);
  expect(await tabs()).not.toContain(url);
}

async function closeTabAt(url: string): Promise<void> {
  for (const p of await browser.pages()) if (p.url() === url) await p.close();
}

// An outside link waits in Folio's own bar until the viewer presses Open.
const ARM_MS = 450; // the Open button ignores a click for its first 400 ms

async function offered(page: Page, url: string): Promise<void> {
  await page.waitForFunction((u: string) => {
    const bar = document.getElementById("folio-link-bar");
    return bar !== null && !bar.hidden && document.getElementById("folio-link-url")!.textContent === u;
  }, { timeout: WAIT_MS }, url);
}

async function pressOpen(page: Page, url: string): Promise<void> {
  await offered(page, url);
  await Bun.sleep(ARM_MS);
  await page.click("#folio-link-open");
}

const barHidden = (page: Page) => page.$eval("#folio-link-bar", (e) => (e as HTMLElement).hidden);

describe("links in a page", () => {
  test("a normal external link opens a new tab with no opener and the page survives", async () => {
    const id = await publish(main, `<title>Links</title><p id="here">still here</p><a id="out" href="${outsideUrl}">out</a>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      expect(await page.$eval("#folio-frame", (e) => e.getAttribute("sandbox"))).toBe(SANDBOX_TOKENS);
      const opened = tabOpened(outsideUrl);
      await frame.click("#out");
      await pressOpen(page, outsideUrl);
      const tab = (await (await opened).page())!;
      expect(await tab.evaluate(() => window.opener)).toBeNull();
      expect(await tab.evaluate(() => document.referrer)).toBe("");
      expect(await frame.$eval("#here", (e) => e.textContent)).toBe("still here");
      await tab.close();
    } finally {
      await page.close();
    }
  });

  test("a link inside an element, an svg link and a target=_blank link all open", async () => {
    const urls = ["a", "b", "c"].map((n) => `${outsideUrl}?${n}`);
    const id = await publish(main, `<title>Kinds</title>
      <a href="${urls[0]}"><span id="inner">inner</span></a>
      <svg width="80" height="40"><a href="${urls[1]}"><rect id="shape" width="80" height="40"/></a></svg>
      <a id="blank" target="_blank" href="${urls[2]}">blank</a>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      for (const [selector, url] of [["#inner", urls[0]!], ["#shape", urls[1]!], ["#blank", urls[2]!]] as const) {
        const opened = tabOpened(url);
        await frame.click(selector);
        await pressOpen(page, url);
        await (await (await opened).page())!.close();
      }
    } finally {
      await page.close();
    }
  });

  test("a Folio link opens in a new tab and loads there, outside the sandbox", async () => {
    const target = await publish(main, "<title>Target</title><p>target page</p>", {}, {}, HEADERS.bob);
    const targetUrl = `${main.app}/a/${target}`;
    const id = await publish(main, `<title>Source</title><a id="go" href="${targetUrl}">go</a>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      const opened = tabOpened(targetUrl);
      await frame.click("#go");
      const tab = (await (await opened).page())!;
      await tab.waitForFunction(() => document.querySelector("#folio-title")?.textContent === "Target", { timeout: WAIT_MS });
      const child = (await (await tab.waitForSelector("#folio-frame[src]", { timeout: WAIT_MS }))!.contentFrame())!;
      await child.waitForFunction(() => document.body?.innerText.includes("target page"), { timeout: WAIT_MS });
      await tab.close();
    } finally {
      await page.close();
    }
  });

  test("a page's own file and a fragment still navigate in the frame", async () => {
    const id = await publish(main, `<title>Own</title><a id="frag" href="#end">frag</a><a id="own" href="other.html">own</a><p id="end">end</p>`, {},
      { "other.html": "<p id='second'>second file</p>" }, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    const before = (await browser.pages()).length;
    try {
      await frame.click("#frag");
      await frame.waitForFunction(() => location.hash === "#end", { timeout: WAIT_MS });
      await frame.click("#own");
      await frame.waitForSelector("#second", { timeout: WAIT_MS });
      expect((await browser.pages()).length).toBe(before);
    } finally {
      await page.close();
    }
  });

  test("a click the page handled itself is left alone", async () => {
    const id = await publish(main, `<title>Handled</title><a id="out" href="${outsideUrl}?handled">x</a>
      <script>document.getElementById("out").addEventListener("click", (e) => e.preventDefault());</script>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      await frame.click("#out");
      await noTab(`${outsideUrl}?handled`);
    } finally {
      await page.close();
    }
  });

  test("a javascript: URL posted by the page is refused, even on a click", async () => {
    const id = await publish(main, `<title>Evil</title><button id="b">b</button><script>
      document.getElementById("b").addEventListener("click", () => parent.postMessage({ type: "folio:open", url: "javascript:document.title='pwned'" }, "*"));
      </script>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    const before = (await browser.pages()).length;
    try {
      await frame.click("#b");
      await Bun.sleep(500);
      expect((await browser.pages()).length).toBe(before);
      expect(await page.title()).not.toBe("pwned");
    } finally {
      await page.close();
    }
  });

  test("a message from anything but the frame is ignored", async () => {
    const id = await publish(main, "<title>Quiet</title><p>q</p>", {}, {}, HEADERS.bob);
    const { page } = await openViewer(id);
    const url = `${outsideUrl}?forged`;
    try {
      await page.click("#folio-title"); // the shell has the viewer's activation, so only the source check is left to refuse
      await page.evaluate((u) => window.postMessage({ type: "folio:open", url: u }, "*"), url);
      await noTab(url);
    } finally {
      await page.close();
    }
  });

  test("a script-only postMessage with no click opens nothing", async () => {
    const url = `${outsideUrl}?noclick`;
    const id = await publish(main, `<title>Pushy</title><script>
      parent.postMessage({ type: "folio:open", url: ${JSON.stringify(url)} }, "*");
      setTimeout(() => { parent.postMessage({ type: "folio:open", url: ${JSON.stringify(url)} }, "*"); console.log("folio-test-posted:yes"); }, 200);
      </script>`, {}, {}, HEADERS.bob);
    // Not through openViewer: puppeteer's evaluate counts as a user gesture, which is exactly what must be absent.
    const page = await browser.newPage();
    const lines: string[] = [];
    page.on("console", (m) => lines.push(m.text()));
    try {
      await page.goto(`${main.app}/a/${id}`);
      await line(lines, "folio-test-posted:");
      await noTab(url);
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });
});

describe("whose click opens a link", () => {
  const tabsAt = async (url: string) => (await browser.pages()).filter((p) => p.url() === url);

  // A page that keeps itself focused and keeps asking: what a hostile page does to look like a click on it.
  const pushy = (url: string) => `<title>Pushy</title><input id="grab"><a id="out" href="${url}">out</a><script>
    const grab = document.getElementById("grab");
    setInterval(() => { grab.focus(); parent.postMessage({ type: "folio:open", url: ${JSON.stringify(url)} }, "*"); }, 10);
    console.log("folio-test-spamming:yes");
    </script>`;

  async function openPushy(html: string): Promise<Page> {
    const id = await publish(main, html, {}, {}, HEADERS.bob);
    const page = await browser.newPage();
    const lines: string[] = [];
    page.on("console", (m) => lines.push(m.text()));
    await page.goto(`${main.app}/a/${id}`);
    await line(lines, "folio-test-spamming:");
    await page.waitForSelector("#folio-pin:not([disabled])", { timeout: WAIT_MS });
    return page;
  }

  test("a page that refocuses itself and keeps posting gets no tab from toolbar clicks", async () => {
    const url = `${outsideUrl}?spam`;
    const page = await openPushy(pushy(url));
    try {
      for (const target of ["#folio-title", "#folio-pin", "#folio-reload", "#folio-title", "#folio-pin"]) {
        await page.click(target);
        await Bun.sleep(250);
      }
      await noTab(url);
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });

  test("the same page: Dismiss opens nothing, and Open opens exactly one tab", async () => {
    const url = `${outsideUrl}?pushy-bar`;
    const page = await openPushy(pushy(url));
    try {
      await page.click("#folio-title"); // any click gives it the activation it needs to ask
      await offered(page, url);
      await Bun.sleep(ARM_MS);
      await page.click("#folio-link-dismiss");
      await noTab(url);
      await offered(page, url); // it asks again at once, and that is all it can do
      await noTab(url);
      const opened = tabOpened(url);
      await pressOpen(page, url);
      await opened;
      await Bun.sleep(700);
      expect((await tabsAt(url)).length).toBe(1);
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });

  test("a real click on a link shows the bar and opens nothing until Open", async () => {
    const url = `${outsideUrl}?mouse`;
    const id = await publish(main, `<title>Mouse</title><a id="out" href="${url}">out</a>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      expect(await barHidden(page)).toBe(true);
      await (await frame.$("#out"))!.click();
      await offered(page, url);
      expect(await page.$eval("#folio-link-host", (e) => e.textContent)).toBe(new URL(url).host);
      await noTab(url);
      const opened = tabOpened(url);
      await page.click("#folio-link-open");
      await opened;
      await Bun.sleep(400);
      expect((await tabsAt(url)).length).toBe(1);
      expect(await barHidden(page)).toBe(true);
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });

  test("Dismiss opens nothing", async () => {
    const url = `${outsideUrl}?dismiss`;
    const id = await publish(main, `<title>Dismiss</title><a id="out" href="${url}">out</a>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      await frame.click("#out");
      await offered(page, url);
      await Bun.sleep(ARM_MS);
      await page.click("#folio-link-dismiss");
      expect(await barHidden(page)).toBe(true);
      await noTab(url);
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });

  test("a page cannot swap the address under the click", async () => {
    const first = `${outsideUrl}?first`;
    const second = `${outsideUrl}?second-swap`;
    const id = await publish(main, `<title>Swap</title><a id="out" href="${first}">out</a><script>
      document.getElementById("out").addEventListener("click", () => {
        setInterval(() => parent.postMessage({ type: "folio:open", url: ${JSON.stringify(second)} }, "*"), 10);
      });
      </script>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      const opened = tabOpened(first);
      await frame.click("#out");
      await offered(page, first);
      await Bun.sleep(ARM_MS);
      expect(await page.$eval("#folio-link-url", (e) => e.textContent)).toBe(first);
      await page.click("#folio-link-open");
      await opened;
      await Bun.sleep(300);
      expect(await tabs()).not.toContain(second);
      expect((await tabsAt(first)).length).toBe(1);
    } finally {
      await closeTabAt(first);
      await closeTabAt(second);
      await page.close();
    }
  });

  test("a click already in motion when the bar appears does not count", async () => {
    const url = `${outsideUrl}?early`;
    const id = await publish(main, `<title>Early</title><a id="out" href="${url}">out</a>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      await page.evaluate(() => {
        const w = window as unknown as { shownAt?: number; clickAt?: number };
        new MutationObserver(() => { w.shownAt ??= performance.now(); }).observe(document.getElementById("folio-link-bar")!, { attributes: true });
        document.getElementById("folio-link-open")!.addEventListener("click", (e) => { w.clickAt = e.timeStamp; }, true);
      });
      await frame.click("#out");
      await offered(page, url);
      const box = (await (await page.$("#folio-link-open"))!.boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      const { shownAt, clickAt } = await page.evaluate(() => {
        const { shownAt, clickAt } = window as unknown as { shownAt: number; clickAt: number };
        return { shownAt, clickAt };
      });
      expect(clickAt - shownAt).toBeLessThan(400); // the click really was early, or this proves nothing
      await noTab(url);
      expect(await barHidden(page)).toBe(false); // still waiting for a deliberate click
      const opened = tabOpened(url);
      await page.click("#folio-link-open");
      await opened;
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });

  test("the keyboard works: Tab to Open, Enter, one tab", async () => {
    const url = `${outsideUrl}?keyboard`;
    const id = await publish(main, `<title>Keyboard</title><a id="out" href="${url}">out</a>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      await page.bringToFront();
      let focused = false;
      for (let i = 0; i < 15 && !focused; i++) {
        await page.keyboard.press("Tab");
        focused = await frame.evaluate(() => document.hasFocus() && document.activeElement?.id === "out");
      }
      expect(focused).toBe(true);
      await page.keyboard.press("Enter");
      await offered(page, url);
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("folio-link-open");
      await Bun.sleep(ARM_MS);
      await noTab(url);
      const opened = tabOpened(url);
      await page.keyboard.press("Enter");
      await opened;
      await Bun.sleep(400);
      expect((await tabsAt(url)).length).toBe(1);
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });

  test("the bar shows a hostile address as text, with the real host", async () => {
    const url = `http://folio.test@127.0.0.1:${outside.port}/<img src=x onerror=alert(1)>/${"long-".repeat(120)}`;
    const id = await publish(main, `<title>Odd</title><button id="b">b</button><script>
      document.getElementById("b").addEventListener("click", () => parent.postMessage({ type: "folio:open", url: ${JSON.stringify(url)} }, "*"));
      </script>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      await frame.click("#b");
      const href = new URL(url).href;
      await offered(page, href);
      expect(await page.$eval("#folio-link-host", (e) => e.textContent)).toBe(`127.0.0.1:${outside.port}`);
      expect(await page.$$eval("#folio-link-bar img", (e) => e.length)).toBe(0);
      const fits = await page.$eval("#folio-link-bar", (e) => e.getBoundingClientRect().right <= document.documentElement.clientWidth);
      expect(fits).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    } finally {
      await page.close();
    }
  });

  test("a Folio address with anything extra is an outside link", async () => {
    const target = await publish(main, "<title>Target</title><p>t</p>", {}, {}, HEADERS.bob);
    const url = `${main.app}/a/${target}?data=secret`;
    const id = await publish(main, `<title>Extra</title><a id="go" href="${url}">go</a>`, {}, {}, HEADERS.bob);
    const { page, frame } = await openViewer(id);
    try {
      await frame.click("#go");
      await offered(page, url);
      await noTab(url);
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });

  test("a second page of the artifact has the runtime: its links and workers work", async () => {
    const url = `${outsideUrl}?second`;
    const id = await publish(main, `<title>First</title><a id="next" href="second.html">next</a>`, {}, {
      "second.html": `<!doctype html><title>Second</title><a id="out" href="${url}">out</a><script>
        const w = new Worker("w.js");
        w.onmessage = (e) => console.log("folio-test-second:" + e.data);
        </script>`,
      "w.js": "postMessage('worker-ran');",
    }, HEADERS.bob);
    const { page, frame, lines } = await openViewer(id);
    try {
      await frame.click("#next");
      expect(await line(lines, "folio-test-second:")).toBe("worker-ran");
      await frame.waitForSelector("#out", { timeout: WAIT_MS });
      const opened = tabOpened(url);
      await frame.click("#out");
      await pressOpen(page, url);
      await opened;
      await frame.waitForSelector("#out", { timeout: WAIT_MS }); // the page survived the click
    } finally {
      await closeTabAt(url);
      await page.close();
    }
  });
});

describe("workers", () => {
  test("a page's worker runs from its own file, with relative importScripts and fetch", async () => {
    const id = await publish(main, `<title>Worker</title><script>
      const w = new Worker("sub/worker.js");
      w.onmessage = (e) => console.log("folio-test-worker:" + JSON.stringify(e.data));
      w.onerror = (e) => console.log("folio-test-worker:error " + e.message);
      w.postMessage("go");
      console.log("folio-test-instance:" + (w instanceof Worker));
      </script>`, {}, {
      "sub/worker.js": `"use strict";
        importScripts("helper.js");
        const strict = (function () { return this === undefined; })();
        onmessage = async () => {
          const data = await (await fetch("data.json")).json();
          const xhr = new XMLHttpRequest(); xhr.open("GET", "data.json", false); xhr.send();
          postMessage({ helper: self.helperValue, data: data.n, xhr: JSON.parse(xhr.responseText).n, strict, path: self.location.pathname.split("/").slice(3).join("/") });
        };`,
      "sub/helper.js": "self.helperValue = 7;",
      "sub/data.json": JSON.stringify({ n: 42 }),
    }, HEADERS.bob);
    const { page, lines } = await openViewer(id);
    try {
      expect(await line(lines, "folio-test-instance:")).toBe("true");
      expect(JSON.parse(await line(lines, "folio-test-worker:"))).toEqual({ helper: 7, data: 42, xhr: 42, strict: true, path: "sub/worker.js" });
    } finally {
      await page.close();
    }
  });

  test("a module worker is left to the real constructor (Chrome refuses it in a sandbox)", async () => {
    const id = await publish(main, `<title>Module worker</title><script>
      try {
        const w = new Worker("m.mjs", { type: "module" });
        w.onerror = () => console.log("folio-test-mod:load failed");
        w.onmessage = () => console.log("folio-test-mod:ran");
      } catch (e) { console.log("folio-test-mod:" + e.name); }
      </script>`, {}, { "m.mjs": "postMessage(1);" }, HEADERS.bob);
    const { page, lines } = await openViewer(id);
    try {
      expect(await line(lines, "folio-test-mod:")).not.toBe("ran");
    } finally {
      await page.close();
    }
  });

  test("blob workers and other origins reach the real constructor unchanged", async () => {
    const id = await publish(main, `<title>Other worker</title><script>
      const b = new Worker(URL.createObjectURL(new Blob(["postMessage('blob-ok')"], { type: "text/javascript" })));
      b.onmessage = (e) => console.log("folio-test-blob:" + e.data);
      let other = "no error";
      try { new Worker("${outsideUrl}"); } catch (e) { other = e.name; }
      console.log("folio-test-other:" + other);
      </script>`, {}, {}, HEADERS.bob);
    const { page, lines } = await openViewer(id);
    try {
      expect(await line(lines, "folio-test-blob:")).toBe("blob-ok");
      expect(await line(lines, "folio-test-other:")).toBe("SecurityError");
    } finally {
      await page.close();
    }
  });
});

describe("import maps in the browser", () => {
  test("modules from a CDN and their relative and bare imports all load from Folio", async () => {
    const CDN = "https://cdn.jsdelivr.net/npm/lib@1.2.3/";
    const js = (body: string) => () => new Response(body, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    const replies: Record<string, () => Response> = {
      [`${CDN}core.js`]: js("import { helper } from './parts/helper.js'; export const core = 'core+' + helper;"),
      [`${CDN}parts/helper.js`]: js("import { sib } from '../sibling.js'; export const helper = 'helper+' + sib;"),
      [`${CDN}sibling.js`]: js("export const sib = 'sib';"),
      [`${CDN}addons/add.js`]: js("import { core } from 'lib'; export const add = 'add+' + core;"),
    };
    const fetcher = async (url: string) => replies[url]?.() ?? new Response("nope", { status: 404 });
    const page = `<title>Map</title><script type="importmap">{"imports":{"lib":"${CDN}core.js","lib/addons/":"${CDN}addons/"}}</script>
      <script type="module">import { add } from 'lib/addons/add.js'; console.log("folio-test-map:" + add);</script>`;
    const { id } = await createArtifact(main.srv.db, main.cfg, { owner: "bob", author: "bob", page: new TextEncoder().encode(page), files: [], fetcher });
    const { page: tab, lines } = await openViewer(id);
    try {
      expect(await line(lines, "folio-test-map:")).toBe("add+core+helper+sib");
    } finally {
      await tab.close();
    }
  });
});

describe("access changes", () => {
  const grant = (id: string, grants: unknown[]) =>
    fetch(`${main.app}/api/artifacts/${id}/grants`, { method: "PUT", headers: { "Content-Type": "application/json", Origin: main.app, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ grants }) });
  const check = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const src = (page: Page) => page.$eval("#folio-frame", (e) => e.getAttribute("src")!);

  test("someone who lost access gets the not-found state and the page is gone", async () => {
    const id = await publish(main, "<title>Shared</title><p>shared text</p>", {}, {}, HEADERS.bob);
    expect((await grant(id, [{ principal: "user:alice", level: "view" }])).status).toBe(200);
    whoIsSignedIn = "alice";
    const { page, frame } = await openViewer(id);
    try {
      await frame.waitForFunction(() => document.body.innerText.includes("shared text"), { timeout: WAIT_MS });
      const link = await src(page);
      whoIsSignedIn = "bob";
      expect((await grant(id, [])).status).toBe(200);
      const refused = await fetch(link);
      expect(refused.status).toBe(401);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("token_expired");
      whoIsSignedIn = "alice";
      await check(page);
      await page.waitForFunction(() => document.querySelector("#folio-title")?.textContent === "Not found", { timeout: WAIT_MS });
      expect(await src(page)).toBe("about:blank");
    } finally {
      whoIsSignedIn = "bob";
      await page.close();
    }
  });

  test("someone who keeps access recovers on their own", async () => {
    const id = await publish(main, "<title>Kept</title><p>kept text</p>", {}, {}, HEADERS.bob);
    expect((await grant(id, [{ principal: "user:alice", level: "view" }])).status).toBe(200);
    const { page, frame } = await openViewer(id);
    try {
      await frame.waitForFunction(() => document.body.innerText.includes("kept text"), { timeout: WAIT_MS });
      const old = await src(page);
      expect((await grant(id, [])).status).toBe(200); // Alice loses it; Bob, the owner, does not
      expect((await fetch(old)).status).toBe(401);
      await check(page);
      await page.waitForFunction((was) => document.querySelector("#folio-frame")!.getAttribute("src") !== was, { timeout: WAIT_MS }, old);
      expect((await fetch(await src(page))).status).toBe(200);
      const fresh = (await (await page.$("#folio-frame"))!.contentFrame())!;
      await fresh.waitForFunction(() => document.body?.innerText.includes("kept text"), { timeout: WAIT_MS });
    } finally {
      await page.close();
    }
  });

  test("the owner's own change through the Share dialog keeps the page working", async () => {
    const id = await publish(main, "<title>Own share</title><p>own text</p>", {}, {}, HEADERS.bob);
    const { page } = await openViewer(id);
    try {
      const old = await src(page);
      await page.click("#folio-share");
      await page.type("#folio-grant-name", "alice");
      await page.click("#folio-grant-add");
      await page.waitForFunction((was) => document.querySelector("#folio-frame")!.getAttribute("src") !== was, { timeout: WAIT_MS }, old);
      await page.click("#folio-share-close");
      const fresh = (await (await page.$("#folio-frame"))!.contentFrame())!;
      await fresh.waitForFunction(() => document.body?.innerText.includes("own text"), { timeout: WAIT_MS });
    } finally {
      await page.close();
    }
  });
});

describe("the gallery", () => {
  test("opens on Shared for someone with nothing of their own, and she can still switch", async () => {
    const id = await publish(main, "<title>For someone new</title><p>x</p>", {}, {}, HEADERS.bob);
    const res = await fetch(`${main.app}/api/artifacts/${id}/grants`, {
      method: "PUT", headers: { "Content-Type": "application/json", Origin: main.app, "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ grants: [{ principal: "user:newcomer", level: "view" }] }),
    });
    expect(res.status).toBe(200);
    (HEADERS as Record<string, Record<string, string>>).newcomer = { "Folio-Gateway-Key": "gw-key", "Remote-User": "newcomer" };
    whoIsSignedIn = "newcomer" as Who;
    const page = await browser.newPage();
    try {
      await page.goto(`${main.app}/`);
      await page.waitForFunction(() => document.querySelector(".card-title")?.textContent === "For someone new", { timeout: WAIT_MS });
      expect(await page.$eval("[role=tab][aria-selected=true]", (e) => e.textContent)).toBe("Shared");
      await page.click('[data-scope="mine"]');
      await page.waitForFunction(() => document.querySelector("#folio-status")?.textContent === "Nothing published yet.", { timeout: WAIT_MS });
      expect(await page.$eval("[role=tab][aria-selected=true]", (e) => e.textContent)).toBe("Mine");
      expect(new URL(page.url()).searchParams.get("scope")).toBe("mine");
    } finally {
      whoIsSignedIn = "bob";
      await page.close();
    }
  });
});

describe("an expired sign-in", () => {
  const expire = async (page: Page, answer: { status: number; headers?: Record<string, string> }) => {
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      if (req.isInterceptResolutionHandled()) return;
      if (new URL(req.url()).pathname.startsWith("/api/")) void req.respond(answer);
      else void req.continue();
    });
  };

  for (const [name, answer] of [
    ["a redirect to the login page", { status: 302, headers: { Location: "https://auth.invalid/login" } }],
    ["a 401", { status: 401 }],
  ] as const) {
    test(`the gallery and the viewer say so after ${name}`, async () => {
      const id = await publish(main, "<title>Session</title><p>s</p>", {}, {}, HEADERS.bob);
      const gallery = await browser.newPage();
      try {
        await expire(gallery, answer);
        await gallery.goto(`${main.app}/`);
        await gallery.waitForFunction(() => document.querySelector("#folio-status")?.textContent?.includes("Your sign-in expired"), { timeout: WAIT_MS });
        expect(await gallery.$eval("#folio-status a", (a) => (a as HTMLAnchorElement).href)).toBe(`${main.app}/`);
      } finally {
        await gallery.close();
      }
      const viewer = await browser.newPage();
      try {
        await expire(viewer, answer);
        await viewer.goto(`${main.app}/a/${id}`);
        await viewer.waitForFunction(() => document.querySelector("#folio-message-title")?.textContent === "Your sign-in expired", { timeout: WAIT_MS });
        expect(await viewer.$eval("#folio-message-action a", (a) => (a as HTMLAnchorElement).href)).toBe(`${main.app}/a/${id}`);
        expect(await viewer.$eval("#folio-message", (e) => (e as HTMLElement).hidden)).toBe(false);
      } finally {
        await viewer.close();
      }
    });
  }

  test("a session that ends while a page is open shows the same state", async () => {
    const id = await publish(main, "<title>Open</title><p>open</p>", {}, {}, HEADERS.bob);
    const { page } = await openViewer(id);
    try {
      await expire(page, { status: 302, headers: { Location: "https://auth.invalid/login" } });
      await page.click("#folio-pin");
      await page.waitForFunction(() => document.querySelector("#folio-message-title")?.textContent === "Your sign-in expired", { timeout: WAIT_MS });
    } finally {
      await page.close();
    }
  });
});
