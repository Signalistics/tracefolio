// Export: the one headless Chrome. It is launched by the first export, shared by the renders after
// it, and closed once no export has needed it for a minute, or when the server stops: it runs outside
// the service's memory limit, so it must not sit idle on the machine. A render gets a fresh browser
// context (nothing leaks from one export to the next), the caller holds an export slot (queue.ts),
// and the wait for the page is capped: a page that never goes quiet is exported as it stands.
// The page is loaded at the public content origin, exactly as the viewer loads it, but Chrome never
// touches the network: every request is intercepted, answered by the content handler in this
// process when it is for the public content origin, and aborted otherwise.
import type { Database } from "bun:sqlite";
import puppeteer, { TimeoutError, type Browser, type HTTPRequest, type Page, type ResourceType } from "puppeteer-core";
import type { Config } from "../config";
import { answerExportCall } from "../bridge/dispatch";
import { storedPosterUrl } from "../domain/assets";
import type { Viewer } from "../domain/identity";
import { contentHandler } from "../http/content";
import { exportsUnderway } from "./queue";
import { MAX_EXPORT_BYTES } from "./stored";

const RENDER_CAP_MS = 20_000;
// A page can hang its own main thread, and then Chrome never answers: capture and clean-up are given
// a deadline too, so a render slot is always handed back.
const CAPTURE_CAP_MS = 15_000;
const CLOSE_CAP_MS = 3_000;
const IDLE_MS = 500; // networkidle0: no request for this long
// An app that builds its page in script goes network-quiet before it has drawn anything.
const DOM_QUIET_MS = 750; // no DOM change for this long, once the page shows something
const DOM_WAIT_CAP_MS = 6_000; // a page that never stops changing is captured as it stands
// A page that never goes quiet still gets this much of the cap to load its lazy images.
const LAZY_SHARE_MS = 6_000;
// The window a page is laid out in, in CSS pixels: a screen, unless the export asks for another.
export type Viewport = { width: number; height: number };
const SCREEN: Viewport = { width: 1280, height: 800 };
// Pages that know when they are done say so with a window event; this records it for the wait below.
const READY_HOOK = "window.addEventListener('folio:ready', () => { window.__folioReady = true; });";
// An app that shows "Loading" until its own timer fires has a quiet DOM while it waits: each pending
// setTimeout is recorded with the time it is due, so the wait below can let it run. The page's own
// timer functions are kept for that wait, whose timers are not the page's.
const TIMER_HOOK = `(() => {
  const set = window.setTimeout, clear = window.clearTimeout, clearRepeat = window.clearInterval;
  const due = new Map();
  window.__folioTimers = { due, setTimeout: set, clearTimeout: clear };
  window.setTimeout = function (handler, ms, ...args) {
    if (typeof handler !== "function") return set(handler, ms, ...args);
    const id = set((...a) => { due.delete(id); handler.apply(window, a); }, ms, ...args);
    due.set(id, performance.now() + (Number(ms) || 0));
    return id;
  };
  window.clearTimeout = function (id) { due.delete(id); clear(id); };
  window.clearInterval = function (id) { due.delete(id); clearRepeat(id); };
})();`;
// A page that loads nothing from the internet needs none of Chrome's own background traffic either.
// The rest keep a page's own scripts from reaching out where request interception cannot see:
// WebRTC sends UDP (STUN/ICE) straight from the network process (only --webrtc-ip-handling-policy
// stops it: --force-webrtc-ip-handling-policy leaves the packets going, tested on Chrome 157), and a
// name lookup is a lookup whatever the answer. Popup blocking stays at Chrome's default (puppeteer
// turns it off unless told).
export const CHROME_ARGS = [
  "--disable-background-networking", "--disable-component-update", "--disable-sync",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--host-resolver-rules=MAP * ~NOTFOUND",
];
export const IGNORED_DEFAULT_ARGS = ["--disable-popup-blocking"];

// What the page's runtime may ask for while it is exported: the one artifact and version the export is of,
// as the viewer who asked. There is no shell to relay its calls, so a binding answers them read-only
// (src/bridge/dispatch.ts decides every call); the page names none of the three.
export type LiveScope = { artifactId: string; version: number; viewer: Viewer };
const EXPORT_BINDING = "__folioExportCall";

// The link a render loads, or a function that makes it once the render has its place in the queue
// (a link minted while waiting could expire before its turn).
export type RenderSource = string | (() => string);

// The page could not be loaded (the content port refused it, or the load failed); an export of that
// would be a picture of an error page.
export class RenderFailedError extends Error {
  readonly code = "render_failed";
  constructor(message: string) {
    super(message);
    this.name = "RenderFailedError";
  }
}

// No Chrome or Chromium was found at start, so nothing can be rendered. Raised where the browser would launch.
export class NoBrowserError extends Error {
  readonly code = "no_browser";
  constructor() {
    super("no Chrome or Chromium for exports; set FOLIO_CHROME");
    this.name = "NoBrowserError";
  }
}

export type RequestRoute = "serve" | "continue" | "abort";

// What a render does with one request. Only the content origin is served (its own CSP still applies,
// so the page behaves as in the viewer); a video is never buffered through here (an export shows its
// poster); everything else, the internet and this machine's other ports included, is refused.
export function routeRequest(cfg: Pick<Config, "publicContentOrigin">, url: string, resourceType: ResourceType): RequestRoute {
  if (/^(?:data|blob):/i.test(url)) return "continue";
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return "abort";
  }
  if (origin !== new URL(cfg.publicContentOrigin).origin || resourceType === "media") return "abort";
  return "serve";
}

// Reads a response whole, or null when it is larger than MAX_EXPORT_BYTES.
export async function bufferedBody(res: Response): Promise<Buffer | null> {
  const length = Number(res.headers.get("content-length"));
  if (length > MAX_EXPORT_BYTES || !res.body) return res.body ? null : Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_EXPORT_BYTES) {
      await res.body.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// What one render has handed to Chrome so far: everything passes through this process's memory, so a
// page is held to the same total as any other export. Past it, a file simply does not load.
type Budget = { served: number };

async function serve(handle: (req: Request) => Promise<Response>, request: HTTPRequest, budget: Budget): Promise<void> {
  const headers = request.headers();
  // Chrome may not show its Sec-Fetch headers here, and the content port would take a page's fetch for a navigation.
  if (!request.isNavigationRequest()) headers["sec-fetch-dest"] ??= "empty";
  const res = await handle(new Request(request.url(), { method: request.method(), headers }));
  const declared = Number(res.headers.get("content-length")) || 0;
  if (budget.served + declared > MAX_EXPORT_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    await request.abort();
    return;
  }
  const body = request.method() === "HEAD" ? undefined : await bufferedBody(res);
  if (body === null) {
    await request.abort();
    return;
  }
  budget.served += body?.length ?? 0;
  await request.respond({ status: res.status, headers: Object.fromEntries(res.headers), body });
}

function guardRequests(page: Page, cfg: Config, handle: (req: Request) => Promise<Response>): Promise<void> {
  const budget: Budget = { served: 0 };
  page.on("request", (request) => {
    if (request.isInterceptResolutionHandled()) return;
    const route = routeRequest(cfg, request.url(), request.resourceType());
    const done = route === "continue" ? request.continue() : route === "abort" ? request.abort() : serve(handle, request, budget);
    // A page that closed mid-request has nothing left to answer.
    done.catch(() => request.abort().catch(() => undefined));
  });
  return page.setRequestInterception(true);
}

let browser: Promise<Browser> | null = null;
// Whether the last launch worked. A Chrome that is found but will not start is told once, and callers
// that only want to know whether a render can succeed (the thumbnail worker) ask rendererAvailable.
let launchFailed = false;

// False when no Chrome was found, or the last attempt to start one failed; the next attempt may succeed.
export function rendererAvailable(cfg: Pick<Config, "chromePath">): boolean {
  return cfg.chromePath !== null && !launchFailed;
}

function sharedBrowser(cfg: Config): Promise<Browser> {
  if (cfg.chromePath === null) return Promise.reject(new NoBrowserError());
  if (browser === null) {
    // Signals are the server's to handle: puppeteer's own handler closes Chrome and leaves the process running.
    const launching = puppeteer.launch({
      executablePath: cfg.chromePath, headless: true, args: CHROME_ARGS, ignoreDefaultArgs: IGNORED_DEFAULT_ARGS,
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    });
    browser = launching;
    launching.then(
      (b) => {
        launchFailed = false;
        b.on("disconnected", () => { if (browser === launching) browser = null; });
      },
      (err) => {
        if (!launchFailed) console.error("export: Chrome would not start:", err instanceof Error ? err.message : err);
        launchFailed = true;
        if (browser === launching) browser = null;
      },
    );
  }
  return browser;
}

// Runs in the page. A capture has no scrolling to trigger `loading=lazy`, so each such image is
// switched to eager and waited for until it loads or fails (a file past the export's budget fails).
// One that will be drawn is decoded too: `decoding=async` may otherwise miss the capture.
async function loadLazyImages(): Promise<void> {
  const images = Array.from(document.querySelectorAll<HTMLImageElement>("img[loading=lazy i]"));
  for (const image of images) image.loading = "eager";
  await Promise.all(images.map(async (image) => {
    if (!image.complete) {
      await new Promise((resolve) => {
        image.addEventListener("load", resolve, { once: true });
        image.addEventListener("error", resolve, { once: true });
      });
    }
    if (image.naturalWidth > 0 && image.checkVisibility()) await image.decode().catch(() => undefined);
  }));
}

// Runs in the page. Resolves once it shows something, its DOM has stopped changing and no timer of
// its own is due before the cap, or at the cap.
async function waitForDomToSettle(quietMs: number, capMs: number): Promise<void> {
  const page = window as { __folioReady?: boolean; __folioTimers?: { due: Map<number, number>; setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } };
  if (page.__folioReady === true) return;
  const { due = new Map<number, number>(), setTimeout: set = setTimeout, clearTimeout: clear = clearTimeout } = page.__folioTimers ?? {};
  const capAt = performance.now() + capMs;
  const timerDue = () => Array.from(due.values()).some((at) => at <= capAt);
  const showsSomething = () =>
    Boolean(document.body?.innerText.trim()) || document.querySelector("img,svg,canvas,video") !== null;
  await new Promise<void>((resolve) => {
    let quietTimer: ReturnType<typeof setTimeout>;
    const finish = () => {
      observer.disconnect();
      clear(quietTimer);
      clear(capTimer);
      resolve();
    };
    const arm = () => {
      clear(quietTimer);
      quietTimer = set(() => (showsSomething() && !timerDue() ? finish() : arm()), quietMs);
    };
    const observer = new MutationObserver(arm);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    const capTimer = set(finish, capMs);
    arm();
  });
}

// Stops one Chrome. A Chrome that will not close politely must not hold anything up.
async function stopChrome(running: Browser): Promise<void> {
  await withinDeadline(running.close(), CLOSE_CAP_MS, () => new Error("close timed out")).catch(() => running.process()?.kill("SIGKILL"));
}

let rendering = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
const stopping = new Set<Promise<void>>();

function cancelIdleClose(): void {
  if (idleTimer !== null) clearTimeout(idleTimer);
  idleTimer = null;
}

// The shared Chrome stops being the shared one at once, so a render arriving now launches its own
// and never gets a browser that is on its way out.
function retireBrowser(): void {
  const retiring = browser;
  browser = null;
  if (retiring === null) return;
  const stopped: Promise<void> = retiring.then(stopChrome, () => undefined).finally(() => stopping.delete(stopped));
  stopping.add(stopped);
}

function closeWhenIdle(idleMs: number): void {
  cancelIdleClose();
  if (browser === null || rendering > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    // An export in line will want the browser in a moment: look again later.
    if (exportsUnderway()) closeWhenIdle(idleMs);
    else retireBrowser();
  }, idleMs);
  idleTimer.unref();
}

// Waits for the page to go quiet or announce itself ready, whichever comes first, for at most what
// is left of the cap. Running out of time is not an error; a page that did not load is.
async function settle(page: Page, src: string): Promise<void> {
  const deadline = Date.now() + RENDER_CAP_MS;
  const left = () => Math.max(1, deadline - Date.now());
  try {
    let response;
    try {
      response = await page.goto(src, { waitUntil: "domcontentloaded", timeout: left() });
    } catch (err) {
      if (err instanceof TimeoutError) throw err;
      throw new RenderFailedError(`the page could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response?.ok()) throw new RenderFailedError(`the page answered ${response?.status() ?? "nothing"}, not 2xx`);
    // Both waits end in the page closing or the cap; a loser must not surface as an unhandled rejection.
    const quiet = <T>(p: Promise<T>) => p.catch(() => undefined);
    const settled = Promise.race([
      quiet(page.waitForNetworkIdle({ idleTime: IDLE_MS, timeout: left() })),
      quiet(page.waitForFunction("window.__folioReady === true", { timeout: left(), polling: 100 })),
    ]);
    await Promise.race([settled, Bun.sleep(Math.max(0, left() - LAZY_SHARE_MS))]);
    await Promise.race([
      quiet(page.evaluate(waitForDomToSettle, DOM_QUIET_MS, DOM_WAIT_CAP_MS)),
      Bun.sleep(Math.min(DOM_WAIT_CAP_MS + 500, Math.max(0, left() - LAZY_SHARE_MS))),
    ]);
    const lazy = page.frames().map((frame) => quiet(frame.evaluate(loadLazyImages)));
    await Promise.race([Promise.all(lazy), Bun.sleep(left())]);
    await settled;
    await Promise.race([quiet(page.evaluate(() => document.fonts.ready)), Bun.sleep(left())]);
  } catch (err) {
    if (!(err instanceof TimeoutError)) throw err;
  }
}

// `work`'s answer, or `onLate`'s error once `ms` have passed. Work that loses the race is abandoned
// (its page is about to be closed), so its eventual failure is not reported.
async function withinDeadline<T>(work: Promise<T>, ms: number, onLate: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onLate()), ms);
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer!);
  }
}

// R15 keeps video out of a render, so a <video> prints as its poster or as an empty player. One with
// no poster of its own whose source is a Folio asset gets the poster stored for that asset.
export async function showVideoPosters(page: Page, db: Database, cfg: Config): Promise<void> {
  const sources = await page.evaluate(() =>
    Array.from(document.querySelectorAll("video:not([poster])"), (v) => {
      const video = v as HTMLVideoElement;
      return video.currentSrc || video.src || video.querySelector("source")?.src || "";
    }));
  const posters = sources.map((source) => (source === "" ? null : storedPosterUrl(db, cfg, source)));
  if (posters.every((p) => p === null)) return;
  await page.evaluate(async (urls) => {
    const videos = Array.from(document.querySelectorAll("video:not([poster])")) as HTMLVideoElement[];
    await Promise.all(videos.map((video, i) => new Promise<void>((resolve) => {
      const url = urls[i];
      if (!url) return resolve();
      const image = new Image();
      image.onload = image.onerror = () => resolve();
      image.src = url;
      video.poster = url;
    })));
  }, posters);
}

// Loads the page in its own context, waits for it to settle, and hands it to `fn`; the context is
// closed afterwards whatever happens. A window the page opens is closed at once and a dialog is
// dismissed at once: the render is of the one page, and nobody is there to answer it. The page is laid
// out in a 1280 x 800 screen unless `viewport` names another window. With a `live` scope the page's
// runtime reads its data through the binding; without one, a page's capabilities are unavailable and
// it is served as no one: no saved storage, and a link whose user was disabled still loads.
export async function renderPage<T>(
  db: Database, cfg: Config, source: RenderSource, fn: (page: Page) => Promise<T>, live?: LiveScope, viewport: Viewport = SCREEN,
): Promise<T> {
  rendering++;
  cancelIdleClose(); // before any wait, so the browser this render is about to use cannot be retired
  try {
    return await renderInContext(db, cfg, source, fn, live, viewport);
  } finally {
    rendering--;
    closeWhenIdle(cfg.exportBrowserIdleMs);
  }
}

async function renderInContext<T>(
  db: Database, cfg: Config, source: RenderSource, fn: (page: Page) => Promise<T>, live: LiveScope | undefined, viewport: Viewport,
): Promise<T> {
  const src = typeof source === "function" ? source() : source;
  const context = await (await sharedBrowser(cfg)).createBrowserContext();
  try {
    const page = await context.newPage();
    context.on("targetcreated", (target) => {
      void target.page().then((opened) => (opened && opened !== page ? opened.close() : undefined)).catch(() => undefined);
    });
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
    await page.setViewport(viewport);
    // Without a live scope the render is for everyone (a thumbnail), so the page also gets no storage.
    await guardRequests(page, cfg, contentHandler(db, cfg, { anonymous: live === undefined }));
    if (live) {
      await page.exposeFunction(EXPORT_BINDING, (cap: unknown, method: unknown, args: unknown) =>
        answerExportCall(db, cfg, live.viewer, live.artifactId, live.version, { cap, method, args }));
    }
    await page.evaluateOnNewDocument(READY_HOOK);
    await page.evaluateOnNewDocument(TIMER_HOOK);
    await settle(page, src);
    return await withinDeadline(fn(page), CAPTURE_CAP_MS, () => new RenderFailedError(`the page did not finish rendering within ${CAPTURE_CAP_MS / 1000} s`));
  } finally {
    await withinDeadline(context.close(), CLOSE_CAP_MS, () => new Error("close timed out")).catch(() => undefined);
  }
}

// Closes the shared Chrome, and waits for any already on its way out; the next export launches a new one.
export async function closeRenderer(): Promise<void> {
  cancelIdleClose();
  retireBrowser();
  await Promise.all(stopping);
}
