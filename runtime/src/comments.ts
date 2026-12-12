// Comments in the page: comment mode and the pins. The viewer shell (src/ui/comments.js) holds every
// thread; the page is told only each open thread's id, number and anchor (less its label), and whether
// it was made on the version shown, whether comment mode is on, and which spot to show. It tells the
// shell which spot was picked, which pin was clicked, which threads' spots it cannot find, and that the
// person left comment mode. No comment's text or author ever comes here. Anchors are described and
// found by ./anchor; nothing here decides what an anchor is.
//
//   shell → page (pushes)  comments.mode {on}, comments.threads {threads: [{id, n, anchor, made}], active}, comments.reveal {id}
//   page → shell (calls)   comments.ui: ready [], picked [anchor], pin [id], placed [{missing}], left []
//
// The runtime adds one element to the page, the pins' host, on the root element (so a page that rebuilds
// its body keeps it, and it is put back if the page removes it), drawn inside a closed shadow root.
import { formatTimecode, type Anchor } from "../../src/domain/comments/anchor";
import { describe, fileOf, finder } from "./anchor";
import { call, onPush } from "./bridge";

// Timecode tolerance (seconds): a pin anchored to a video frame shows while the playhead is within this window.
const TIMECODE_PIN_WINDOW_SEC = 0.5;

// `anchor`: the thread's anchor less its label, which the page is never told. `made`: the thread was
// made on the version of the page shown (see FindOptions in ./anchor).
type Thread = { id: string; n: number; anchor: Omit<Anchor, "label">; made: boolean };
// A thread of this file and where its spot is: the element found (null: not found), since when it has
// gone unfound, whether it is to be looked for at the next pass (new, or its anchor changed), and its pin.
type Spot = { thread: Thread; element: Element | null; unfoundSince: number | null; stale: boolean; pin: HTMLButtonElement };

// Spots not found, or whose element left the document, are looked for again at most this often while
// the page changes its DOM.
const RELOCATE_MS = 250;
// A spot unfound for this long is reported missing; found again, it is taken off the list at once.
const MISSING_AFTER_MS = 1000;
const PIN_SIZE = 24;

// The pin's look, from the viewer's tokens (src/ui/tokens.css: --pin, --pin-text, --accent, --font);
// the page's frame cannot load the shell's stylesheet, so they are written here (tests/hygiene.test.ts
// holds them equal). The page's Content-Security-Policy allows inline styles.
const STYLE = `
.pin { position: absolute; box-sizing: border-box; width: ${PIN_SIZE}px; height: ${PIN_SIZE}px; margin: 0; padding: 0;
  display: grid; place-items: center; border: 2px solid #ffffff; border-radius: 50% 50% 50% 2px; background: #ea580c;
  color: #ffffff; font: 700 12px/1 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.25), 0 2px 8px rgb(0 0 0 / 0.2); cursor: pointer; pointer-events: auto; }
.pin[aria-current="true"] { outline: 3px solid #0284c7; }
.pin:focus-visible { outline: 3px solid #0284c7; outline-offset: 1px; }
.outline { position: absolute; box-sizing: border-box; border: 2px solid #0284c7; border-radius: 4px; background: rgb(2 132 199 / 0.10); pointer-events: none; }
[hidden] { display: none !important; }
`;

// The host's own box: over the whole viewport, letting every click through but the pins', whatever the page's CSS says.
const HOST_STYLE = "all: initial !important; display: block !important; position: fixed !important; inset: 0 !important; " +
  "z-index: 2147483647 !important; pointer-events: none !important; overflow: hidden !important; contain: strict !important;";

// The events comment mode keeps from the page while it is on: the click that picks a spot, and the
// pointer, mouse and touch events around it.
const HELD = [
  "pointerdown", "pointerup", "pointermove", "pointerover", "pointerout", "pointerenter", "pointerleave", "pointercancel",
  "mousedown", "mouseup", "mousemove", "mouseover", "mouseout", "mouseenter", "mouseleave",
  "click", "dblclick", "auxclick", "contextmenu", "touchstart", "touchmove", "touchend", "touchcancel",
];
// Held too, but listened to only while the mode is on: a listener for it makes the browser hand every raw
// pointer move to the page's main thread.
const RAW_MOVES = "pointerrawupdate";

const isThread = (t: unknown): t is Thread => {
  const v = t as Thread | null;
  return typeof v === "object" && v !== null && typeof v.id === "string" && typeof v.n === "number" && typeof v.made === "boolean" &&
    typeof v.anchor === "object" && v.anchor !== null && typeof v.anchor.file === "string";
};

const tell = (method: string, args: unknown[]): void => {
  call("comments.ui", method, args).catch(() => {}); // a page with no viewer, or one revoked, has no one to tell
};

// Does nothing with no shell: a page opened on its own, or an exported copy (both top level).
export function installComments(): void {
  if (window.parent === window) return;
  const file = fileOf(window.location.pathname); // read before the page's scripts can change the address
  const spots = new Map<string, Spot>();
  let active: string | null = null;
  let mode = false;
  let hovered: Element | null = null;
  let host: HTMLElement | null = null;
  let shadow: ShadowRoot | null = null;
  let outline: HTMLElement | null = null;
  let missingSent = new Set<string>();
  let lastLocate = 0;
  let locateTimer = 0;
  let missingTimer = 0;
  let placeQueued = false;

  // ---- the host ----

  function ensureHost(): ShadowRoot {
    if (host === null) {
      host = document.createElement("folio-comments");
      host.setAttribute("style", HOST_STYLE);
      shadow = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = STYLE;
      outline = document.createElement("div");
      outline.className = "outline";
      outline.hidden = true;
      shadow.append(style, outline);
    }
    if (host.parentNode !== document.documentElement && document.documentElement !== null) document.documentElement.append(host);
    return shadow!;
  }

  // ---- placing ----

  function requestPlace(): void {
    if (placeQueued) return;
    placeQueued = true;
    requestAnimationFrame(place);
  }

  // Reads the found elements' boxes again (never finds them again, unless one left the document). Boxes
  // are read in the window's terms and placed in the host's: they differ when a transform on the root
  // element makes it the box the host is fixed in.
  function place(): void {
    placeQueued = false;
    const origin = host?.getBoundingClientRect() ?? { left: 0, top: 0 };
    let left = false;
    for (const spot of spots.values()) {
      const { element, pin } = spot;
      if (element !== null && !element.isConnected) left = true;
      const box = element?.isConnected ? element.getBoundingClientRect() : null;
      // A spot whose element has no box (hidden) gets no pin, and is not missing either.
      if (box === null || (box.width === 0 && box.height === 0 && element!.getClientRects().length === 0)) {
        pin.hidden = true;
        continue;
      }
      // Timecode-anchored pins on a <video> show only when the playhead is near the pinned frame (or active).
      if (typeof spot.thread.anchor.timeSec === "number" && element instanceof HTMLVideoElement) {
        const near = Math.abs(element.currentTime - spot.thread.anchor.timeSec) <= TIMECODE_PIN_WINDOW_SEC;
        if (!near && spot.thread.id !== active) {
          pin.hidden = true;
          continue;
        }
      }
      pin.hidden = false;
      // The pin's tip, its bottom left corner, stands on the anchor's point in the element's box.
      pin.style.left = `${box.left - origin.left + box.width * (spot.thread.anchor.x ?? 0)}px`;
      pin.style.top = `${box.top - origin.top + box.height * (spot.thread.anchor.y ?? 0) - PIN_SIZE}px`;
    }
    if (outline !== null) {
      const box = mode && hovered?.isConnected ? hovered.getBoundingClientRect() : null;
      outline.hidden = box === null;
      if (box !== null) {
        Object.assign(outline.style, { left: `${box.left - origin.left}px`, top: `${box.top - origin.top}px`, width: `${box.width}px`, height: `${box.height}px` });
      }
    }
    if (left) scheduleLocate();
  }

  // ---- finding ----

  function scheduleLocate(): void {
    if (locateTimer !== 0 || spots.size === 0) return;
    locateTimer = window.setTimeout(relocate, Math.max(0, lastLocate + RELOCATE_MS - Date.now()));
  }

  // Looks for the spots that are new or whose anchor changed, that were not found, or whose element left
  // the document: a found element still in the document keeps its pin even when the page changes its
  // words. One reading of the document's text serves every spot looked for in a pass.
  function relocate(): void {
    clearTimeout(locateTimer);
    locateTimer = 0;
    lastLocate = Date.now();
    const now = Date.now();
    const find = finder(document);
    for (const spot of spots.values()) {
      if (!spot.stale && spot.element?.isConnected) continue;
      spot.stale = false;
      let found: Element | null = null;
      try {
        found = find(spot.thread.anchor, { made: spot.thread.made })?.element ?? null;
      } catch {
        // an anchor that cannot be read finds nothing
      }
      if (found === null && typeof spot.thread.anchor.timeSec === "number") {
        found = document.querySelector("video");
      }
      spot.element = found;
      spot.unfoundSince = found !== null ? null : spot.unfoundSince ?? now;
    }
    reportMissing();
    requestPlace();
  }

  // Tells the shell when the set of threads missing for a second or more changes.
  function reportMissing(): void {
    clearTimeout(missingTimer);
    const now = Date.now();
    const missing = new Set<string>();
    let nextDue = Infinity;
    for (const [id, spot] of spots) {
      if (spot.unfoundSince === null) continue;
      const due = spot.unfoundSince + MISSING_AFTER_MS;
      if (due <= now) missing.add(id);
      else nextDue = Math.min(nextDue, due);
    }
    if (nextDue !== Infinity) missingTimer = window.setTimeout(reportMissing, nextDue - now);
    if (missing.size === missingSent.size && [...missing].every((id) => missingSent.has(id))) return;
    missingSent = missing;
    tell("placed", [{ missing: [...missing] }]);
  }

  function showThreads(data: unknown): void {
    const given = (data as { threads?: unknown; active?: unknown } | null) ?? {};
    const threads = Array.isArray(given.threads) ? given.threads.filter(isThread).filter((t) => t.anchor.file === file) : [];
    active = typeof given.active === "string" ? given.active : null;
    const root = threads.length > 0 ? ensureHost() : shadow;
    const kept = new Set(threads.map((t) => t.id));
    for (const [id, spot] of spots) {
      if (kept.has(id)) continue;
      spot.pin.remove();
      spots.delete(id);
    }
    for (const thread of threads) {
      let spot = spots.get(thread.id);
      if (spot === undefined) {
        const pin = document.createElement("button");
        pin.type = "button";
        pin.className = "pin";
        pin.hidden = true;
        pin.addEventListener("click", () => tell("pin", [thread.id]));
        root!.append(pin);
        spot = { thread, element: null, unfoundSince: null, stale: true, pin };
        spots.set(thread.id, spot);
      } else if (spot.thread.made !== thread.made || JSON.stringify(spot.thread.anchor) !== JSON.stringify(thread.anchor)) {
        spot.stale = true;
      }
      spot.thread = thread;
      spot.pin.textContent = String(thread.n);
      spot.pin.setAttribute("aria-label", `Comment ${thread.n}`);
      spot.pin.setAttribute("aria-current", String(thread.id === active));
    }
    watch(spots.size > 0 || mode);
    relocate();
    emitTimecodePins();
  }

  // Tells a video-review player only the timecode pins' ids, numbers, timestamps and active flag (never comment text or authors).
  function emitTimecodePins(): void {
    const pins: { id: string; n: number; timeSec: number; active: boolean }[] = [];
    for (const spot of spots.values()) {
      if (typeof spot.thread.anchor.timeSec === "number") {
        pins.push({
          id: spot.thread.id,
          n: spot.thread.n,
          timeSec: spot.thread.anchor.timeSec,
          active: spot.thread.id === active,
        });
      }
    }
    pins.sort((a, b) => a.timeSec - b.timeSec || a.n - b.n);
    window.dispatchEvent(new CustomEvent("folio:timecode-pins", { detail: { pins } }));
  }

  function reveal(data: unknown): void {
    const id = (data as { id?: unknown } | null)?.id;
    const spot = typeof id === "string" ? spots.get(id) : undefined;
    const element = spot?.element ?? null;
    if (typeof spot?.thread.anchor.timeSec === "number") {
      const targetTime = spot.thread.anchor.timeSec;
      const video = element instanceof HTMLVideoElement ? element : document.querySelector("video");
      if (video) {
        const applySeek = () => {
          try {
            video.pause();
            video.currentTime = targetTime;
          } catch {
            // ignore if playback state refuses seeking
          }
          video.dispatchEvent(new CustomEvent("folio:seek", { detail: { timeSec: targetTime } }));
          requestPlace();
        };
        if (video.readyState >= 1) applySeek();
        else video.addEventListener("loadedmetadata", applySeek, { once: true });
        video.scrollIntoView({ block: "center" });
        return;
      }
    }
    if (element?.isConnected) element.scrollIntoView({ block: "center" });
  }

  // ---- comment mode ----

  // Whether raw pointer moves are listened to follows the mode.
  function holdRawMoves(): void {
    if (mode) window.addEventListener(RAW_MOVES, hold, true);
    else window.removeEventListener(RAW_MOVES, hold, true);
  }

  function setMode(on: boolean): void {
    mode = on;
    hovered = null;
    holdRawMoves();
    if (on) {
      ensureHost();
      if (pickSelection()) return;
    }
    watch(spots.size > 0 || mode);
    requestPlace();
  }

  // A selection already made is the spot: picked at once, and let go, so the next comment is not on it too.
  function pickSelection(): boolean {
    const selection = getSelection();
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0 || selection.toString().trim() === "") return false;
    const range = selection.getRangeAt(0);
    const start = range.getClientRects()[0];
    const anchor = describe(range, start ? { clientX: start.left, clientY: start.top } : undefined);
    selection.collapseToEnd();
    picked(anchor);
    return true;
  }

  function picked(anchor: Omit<Anchor, "file">): void {
    mode = false;
    hovered = null;
    holdRawMoves();
    watch(spots.size > 0);
    requestPlace();
    tell("picked", [{ file, ...anchor }]);
  }

  // Registered as the runtime starts, before any of the page's own listeners, in the capture phase on
  // the window: the first to hear every event, so while the mode is on the page hears none of these
  // (raw pointer moves alone are listened to from when the mode goes on). A click on a pin is the pin's own.
  function hold(event: Event): void {
    if (!mode || event.target === host) return;
    event.stopImmediatePropagation();
    if (event.cancelable && !event.type.startsWith("touch")) event.preventDefault(); // a touch still makes its click
    const target = event.target instanceof Element ? event.target : null;
    if (event.type === "pointermove" || event.type === "mousemove") {
      if (target !== hovered) {
        hovered = target;
        requestPlace();
      }
    } else if (event.type === "click" && event.isTrusted && target !== null) {
      const { clientX, clientY } = event as MouseEvent;
      const baseAnchor = describe(target, { clientX, clientY });
      if (target instanceof HTMLVideoElement) {
        try {
          target.pause();
        } catch {
          // ignore
        }
        const timeSec = Number.isFinite(target.currentTime) && target.currentTime >= 0
          ? Math.round(target.currentTime * 1000) / 1000
          : 0;
        picked({ ...baseAnchor, timeSec, label: formatTimecode(timeSec) });
      } else {
        picked(baseAnchor);
      }
    }
  }

  // Touch listeners stay passive, so a page's scrolling never waits for its own scripts; a touch is never
  // held back anyway (its click is), and stopImmediatePropagation works in a passive listener.
  for (const type of HELD) window.addEventListener(type, hold, { capture: true, passive: type.startsWith("touch") });
  window.addEventListener("keydown", (event) => {
    if (!mode || event.key !== "Escape") return;
    event.stopImmediatePropagation();
    event.preventDefault();
    setMode(false);
    tell("left", []);
  }, true);

  // ---- keeping the pins in place ----

  // The DOM changed: boxes are read again, and spots found again (at most every RELOCATE_MS) when text or
  // elements came or went. The host is put back if the page took it away; changes to the host are its own.
  const changes = new MutationObserver((records) => {
    let structure = false;
    for (const record of records) {
      if (record.target === host) continue;
      const ours = record.type === "childList" && [...record.addedNodes, ...record.removedNodes].every((node) => node === host);
      if (ours) continue;
      if (record.type !== "attributes" || record.attributeName === "id") structure = true;
    }
    if (host !== null && host.parentNode !== document.documentElement) ensureHost();
    if (structure) scheduleLocate();
    requestPlace();
  });
  const sized = new ResizeObserver(requestPlace);
  const observeSizes = () => {
    if (document.documentElement) sized.observe(document.documentElement);
    if (document.body) sized.observe(document.body);
  };
  const parsed = () => {
    observeSizes();
    scheduleLocate();
  };
  // What moves a pin without changing the DOM. `load` in the capture phase hears an image's too;
  // `timeupdate` and `seeked` keep timecode-pinned video markers in sync with playback.
  const MOVES = ["scroll", "resize", "load", "transitionend", "animationend", "timeupdate", "seeked"];

  // Video review timeline markers open their comment thread through the same trusted pin path.
  // Restricted to timecode-anchored pins and active user gestures so hostile pages cannot spam the panel.
  window.addEventListener("folio:open-pin", (event) => {
    const id = (event as CustomEvent<{ id?: unknown }>).detail?.id;
    const spot = typeof id === "string" ? spots.get(id) : undefined;
    if (!spot || typeof spot.thread.anchor.timeSec !== "number") return;
    if (navigator.userActivation && !navigator.userActivation.isActive) return;
    tell("pin", [id]);
  });

  // A page with nothing drawn (no pins, comment mode off) pays for none of this.
  let watching = false;
  function watch(on: boolean): void {
    if (on === watching) return;
    watching = on;
    if (on) {
      changes.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
      observeSizes();
      document.addEventListener("DOMContentLoaded", parsed);
      for (const type of MOVES) window.addEventListener(type, requestPlace, { capture: true, passive: true });
    } else {
      changes.disconnect();
      sized.disconnect();
      document.removeEventListener("DOMContentLoaded", parsed);
      for (const type of MOVES) window.removeEventListener(type, requestPlace, { capture: true });
    }
  }

  // ---- the shell ----

  onPush("comments.mode", (data) => setMode((data as { on?: unknown } | null)?.on === true));
  onPush("comments.threads", showThreads);
  onPush("comments.reveal", reveal);
  tell("ready", []);
}
