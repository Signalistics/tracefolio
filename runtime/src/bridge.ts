// The page's half of the bridge to the viewer shell (src/ui/bridge.js). At load the runtime says
// hello to its parent; the shell answers with this view's Init and a MessagePort, and every call
// after that goes over the port. The page never holds a credential: the shell makes the request.
//
//   page → parent   {type: "folio:hello", nonce, href}
//   parent → page   {type: "folio:init", nonce, init} + port
//   page → port     {id, cap, method, args}
//   port → page     {id, ok: true, value} | {id, ok: false, error: {code, message, ...}} | {push, data}
//
// An exported copy of a page has no shell: the export gives its window a binding, `__folioExportCall`,
// that answers a call as `{ok: true, value}` or `{ok: false, error}`, read-only, for the one view that
// was exported (src/export/render.ts). The runtime asks it in place of the port, `init` included
// (`cap: "runtime", method: "init"`). Nothing is ever pushed: the shell's pushes (a db change, a revoke,
// a save request) do not exist, so a page sees the data as it was when each read was made.
//
// The push `revoked` (the viewer lost access while the page was open) is terminal for the page load:
// every live listener hears `{code: "revoked"}` once, calls in flight and every later call reject
// with it.

import type { ExportAnswer } from "../../src/bridge/dispatch";
import { randomHex } from "../../src/domain/ids";

// `publish`: whether this version lets its page publish itself (the artifact capability).
export type Init = { artifactId: string; version: number; serve: string[]; publish: boolean };
export type CallError = FolioCallError; // runtime/types/claude.d.ts
export type Bridge = { call: typeof call; onPush: typeof onPush; onRevoked: typeof onRevoked; init: typeof init };

// How long a framed page waits for the shell before every `use()` resolves null (10 s, as on claude.ai).
const HELLO_TIMEOUT_MS = 10_000;

// The address the document was served at, read before the page's own scripts can change it with
// history.pushState. The shell answers only a document under the view link it put in the frame.
const servedAt = window.location.href;

type ExportBinding = (cap: string, method: string, args: unknown[]) => Promise<ExportAnswer>;
// Read before any page script runs, so the page cannot swap it. Only a top-level window has one: a framed
// page is shown by the viewer shell.
const exportCall: ExportBinding | null = (() => {
  const binding = (window as { __folioExportCall?: unknown }).__folioExportCall;
  return window.parent === window && typeof binding === "function" ? (binding as ExportBinding) : null;
})();

type Pending = { resolve: (value: unknown) => void; reject: (error: CallError) => void };
const pending = new Map<number, Pending>();
const pushHandlers = new Map<string, Set<(data: unknown) => void>>();
const revokedListeners = new Set<(error: CallError) => void>();
let port: MessagePort | null = null;
let lastId = 0;
let ready: Promise<Init | null> | undefined;
let revoked = false;

const revokedError = (): CallError => ({ code: "revoked", message: "this view's access was withdrawn" });

// Random enough to tell this document's answer from one meant for an earlier document in the frame.
// (crypto.randomUUID needs a secure context, which an opaque-origin page may not be.)
const nonce = (): string => randomHex(16);

function onPortMessage(event: MessageEvent): void {
  const msg = event.data as { id?: unknown; ok?: unknown; value?: unknown; error?: CallError; push?: unknown; data?: unknown } | null;
  if (msg === null || typeof msg !== "object") return;
  if (msg.push === "revoked") {
    revoke();
    return;
  }
  if (typeof msg.push === "string") {
    for (const fn of pushHandlers.get(msg.push) ?? []) fn(msg.data);
    return;
  }
  const entry = typeof msg.id === "number" ? pending.get(msg.id) : undefined;
  if (!entry) return;
  pending.delete(msg.id as number);
  if (msg.ok === true) entry.resolve(msg.value);
  else entry.reject(msg.error ?? { code: "upstream_error", message: "the viewer sent no error" });
}

// Once only: a second `revoked` finds no listener left and nothing pending.
function revoke(): void {
  revoked = true;
  for (const entry of pending.values()) entry.reject(revokedError());
  pending.clear();
  const listeners = [...revokedListeners];
  revokedListeners.clear();
  for (const fn of listeners) {
    try {
      fn(revokedError());
    } catch (err) {
      reportError(err); // one broken listener must not keep the news from the others
    }
  }
}

// The shell's answer, or null: at once when the page is not framed and not exported (a top-level
// copy), or when the wait runs out.
function connect(): Promise<Init | null> {
  if (exportCall !== null) return connectExport(exportCall);
  // Top level there is no shell to ask.
  if (window.parent === window) return Promise.resolve(null);
  return new Promise((resolve) => {
    const mine = nonce();
    let waiting = true;
    const done = (init: Init | null) => {
      waiting = false;
      clearTimeout(timer);
      resolve(init);
    };
    const timer = setTimeout(() => done(null), HELLO_TIMEOUT_MS);
    // Registered before any page script, in the capture phase, and kept for the document's life, so page
    // code never sees a folio:init from the parent (frame-ancestors makes the parent the app). The answer
    // to this document's hello, while it waits, gives the port; any other (a stale nonce, a second
    // answer, one after the wait ran out) has every port it carries closed, so no page code can hold a
    // channel to another session.
    window.addEventListener("message", (event: MessageEvent) => {
      const data = event.data as { type?: unknown; nonce?: unknown; init?: Init } | null;
      if (event.source !== window.parent || data?.type !== "folio:init") return;
      event.stopImmediatePropagation();
      const [first, ...extra] = event.ports;
      if (waiting && data.nonce === mine && first !== undefined) {
        for (const other of extra) other.close();
        port = first;
        port.onmessage = onPortMessage;
        done(data.init ?? null);
        return;
      }
      for (const other of event.ports) other.close();
    }, true);
    window.parent.postMessage({ type: "folio:hello", nonce: mine, href: servedAt }, "*");
  });
}

// The export's answer to `init`, or null ("nothing served") when it gives none within the same
// wait a framed page gives the shell. Why it gave none is said once, so a broken binding is not mistaken for a
// page that was granted nothing.
function connectExport(binding: ExportBinding): Promise<Init | null> {
  return new Promise((resolve) => {
    const fail = (why: string) => {
      console.warn(`folio: this export could not start the page's capabilities (${why})`);
      resolve(null);
    };
    const timer = setTimeout(() => fail(`no answer within ${HELLO_TIMEOUT_MS} ms`), HELLO_TIMEOUT_MS);
    binding("runtime", "init", []).then(
      (answer) => (answer.ok === true && typeof answer.value === "object" && answer.value !== null ? resolve(answer.value as Init) : fail(answer.ok === true ? "an empty answer" : answer.error?.code ?? "refused")),
      (err: unknown) => fail((err as Error)?.message ?? String(err)),
    ).finally(() => clearTimeout(timer));
  });
}

export function init(): Promise<Init | null> {
  ready ??= connect();
  return ready;
}

// Rejects with a plain {code, message, ...} object, as every capability does (runtime/types/claude.d.ts). Arguments go as
// JSON, except with `blobs`: then they are sent as the browser clones them, so a Blob arrives whole
// (the artifact capability's files publish), and anything the browser cannot clone is refused.
export async function call(cap: string, method: string, args: unknown[], opts: { blobs?: boolean } = {}): Promise<unknown> {
  if (revoked) throw revokedError();
  const noViewer = { code: "unavailable", message: "this view has no viewer to ask" } satisfies CallError;
  if ((await init()) === null) throw noViewer;
  let plain: unknown[];
  try {
    plain = opts.blobs && exportCall === null ? args : (JSON.parse(JSON.stringify(args)) as unknown[]);
  } catch (err) {
    throw { code: "invalid_argument", message: `arguments must be JSON: ${(err as Error).message}` } satisfies CallError;
  }
  if (revoked) throw revokedError(); // it may have come while the handshake was awaited
  if (exportCall !== null) return callExport(exportCall, cap, method, plain);
  const open = port;
  if (open === null) throw noViewer;
  const id = ++lastId;
  return new Promise((resolve, reject) => {
    try {
      open.postMessage({ id, cap, method, args: plain });
    } catch (err) {
      reject({ code: "invalid_argument", message: `arguments cannot be sent: ${(err as Error).message}` } satisfies CallError);
      return;
    }
    pending.set(id, { resolve, reject });
  });
}

async function callExport(binding: ExportBinding, cap: string, method: string, args: unknown[]): Promise<unknown> {
  let answer: ExportAnswer;
  try {
    answer = await binding(cap, method, args);
  } catch (err) {
    throw { code: "upstream_error", message: `the export could not answer: ${(err as Error)?.message ?? String(err)}` } satisfies CallError;
  }
  if (answer.ok === true) return answer.value;
  throw answer.error;
}

export function onPush(kind: string, fn: (data: unknown) => void): void {
  let set = pushHandlers.get(kind);
  if (!set) pushHandlers.set(kind, (set = new Set()));
  set.add(fn);
}

// A live listener (a db subscription, say) hears the revoke once; the returned function stops it
// listening. One added after the revoke hears nothing: its calls reject with `revoked` instead.
export function onRevoked(fn: (error: CallError) => void): () => void {
  if (!revoked) revokedListeners.add(fn);
  return () => {
    revokedListeners.delete(fn);
  };
}
