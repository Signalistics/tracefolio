// `window.localStorage` and `window.sessionStorage` for a page whose opaque origin makes the browser's
// own throw. The server hands the page its stored areas in `window.__folioStorage` (src/http/content.ts),
// the runtime keeps them in memory behind Storage-like objects, and the changes since the last save go
// back over the bridge (`storage.write`) as key-level ops, debounced, so the next load starts from them
// and a view working from an old copy never erases what another view wrote. The shell asks the page to
// save before it reloads the frame (a `flush` push, answered with `storage.flushed`).
//
// Where this differs from a browser's Storage: no `storage` events, so a view sees another's changes only
// when it reloads; `Storage.prototype` methods applied
// to these objects throw (they are not real Storage objects, though `instanceof Storage` holds); and a
// session area exists only while the frame's address carries the shell's `?tab=`, so a page that
// navigates to another of its files starts that file with an empty, unsaved session area.
import { MAX_STORAGE_OPS, STORAGE_QUOTA_BYTES, areaBytes, entryBytes, isTabId, type StorageArea, type StorageOp } from "../../src/domain/storage";
import { call, init, onPush, type CallError } from "./bridge";

const WRITE_DELAY_MS = 300;

type Impl = {
  items: Map<string, string>;
  set: (key: string, value: string) => void;
  remove: (key: string) => void;
  clear: () => void;
  flush: () => Promise<void>;
};

const impls = new WeakMap<object, Impl>();
const flushers: (() => Promise<void>)[] = [];

// Each problem is told once per page: a page that cannot save would otherwise say so on every setItem.
const told = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (told.has(key)) return;
  told.add(key);
  console.warn(message);
}

// A save must never throw into the page: Storage has no network failure to report. What goes wrong is
// logged, once, so a page that is not being saved leaves a trace.
async function save(area: StorageArea, tab: string | null, ops: StorageOp[]): Promise<void> {
  const name = `${area}Storage`;
  try {
    for (let i = 0; i < ops.length; i += MAX_STORAGE_OPS) await call("storage", "write", [area, tab, ops.slice(i, i + MAX_STORAGE_OPS)]);
  } catch (err) {
    const code = (err as CallError | undefined)?.code ?? String(err);
    // `unavailable` is also what a passing failure (the server, the gateway, the network) reaches the page
    // as; only a view whose handshake found no viewer will never be saved.
    if (code === "unavailable" && (await init()) === null) warnOnce(`${area}:no-viewer`, `folio: ${name} will not be saved: this view has no viewer to save it for`);
    else if (code === "not_granted") warnOnce(`${area}:read-only`, `folio: ${name} is not saved: this is a read-only copy of the page (an export)`);
    else if (code === "quota_exceeded") warnOnce(`${area}:quota`, `folio: a change to ${name} was refused: the saved copy would pass 5 MiB (another view of this page may hold the rest)`);
    else warnOnce(`${area}:${code}`, `folio: ${name} was not saved (${code})`);
  }
}

function newImpl(area: StorageArea, tab: string | null, initial: Map<string, string>): Impl {
  const items = new Map(initial);
  const persists = area === "local" || tab !== null; // a session area with no tab lives only as long as the page
  let bytes = areaBytes(items);
  // What changed since the last save: whether the area was cleared, then each key's last value (null: removed).
  let cleared = false;
  const touched = new Map<string, string | null>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> = Promise.resolve();

  // Sends the area as it is now, after any save on its way, so the last change is the last one stored.
  const flush = (): Promise<void> => {
    clearTimeout(timer);
    if (cleared || touched.size > 0) {
      const ops: StorageOp[] = [...(cleared ? [["clear"] as StorageOp] : []), ...[...touched].map(([k, v]): StorageOp => (v === null ? ["remove", k] : ["set", k, v]))];
      cleared = false;
      touched.clear();
      saving = saving.then(() => save(area, tab, ops));
    }
    return saving;
  };
  const changed = () => {
    if (!persists) return;
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), WRITE_DELAY_MS);
  };

  return {
    items,
    set(key, value) {
      const old = items.get(key);
      if (old === value) return;
      const next = bytes - (old === undefined ? 0 : entryBytes(key, old)) + entryBytes(key, value);
      if (next > STORAGE_QUOTA_BYTES) {
        throw new DOMException(`Failed to execute 'setItem' on 'Storage': Setting the value of '${key}' exceeded the quota.`, "QuotaExceededError");
      }
      items.set(key, value);
      bytes = next;
      if (persists) touched.set(key, value);
      changed();
    },
    remove(key) {
      const old = items.get(key);
      if (old === undefined) return;
      items.delete(key);
      bytes -= entryBytes(key, old);
      if (persists) touched.set(key, null);
      changed();
    },
    clear() {
      if (items.size === 0) return;
      items.clear();
      bytes = 0;
      if (persists) {
        cleared = true;
        touched.clear();
      }
      changed();
    },
    flush,
  };
}

const implOf = (self: unknown): Impl => {
  const impl = typeof self === "object" && self !== null ? impls.get(self) : undefined;
  if (!impl) throw new TypeError("Illegal invocation");
  return impl;
};
const need = (given: number, wanted: number, method: string) => {
  if (given < wanted) {
    throw new TypeError(`Failed to execute '${method}' on 'Storage': ${wanted} argument${wanted > 1 ? "s" : ""} required, but only ${given} present.`);
  }
};

// The methods, shared; they find their area by `this`. Enumerable like a browser's, and never reached
// through the Proxy's own keys (only the stored items are).
const proto = Object.create(typeof Storage === "function" ? Storage.prototype : Object.prototype) as object;
function method(name: string, fn: (this: unknown, ...args: unknown[]) => unknown): void {
  Object.defineProperty(proto, name, { value: fn, writable: true, enumerable: true, configurable: true });
}
method("getItem", function (...args) {
  need(args.length, 1, "getItem");
  return implOf(this).items.get(String(args[0])) ?? null;
});
method("setItem", function (...args) {
  need(args.length, 2, "setItem");
  implOf(this).set(String(args[0]), String(args[1]));
});
method("removeItem", function (...args) {
  need(args.length, 1, "removeItem");
  implOf(this).remove(String(args[0]));
});
method("clear", function () {
  implOf(this).clear();
});
method("key", function (...args) {
  need(args.length, 1, "key");
  const keys = [...implOf(this).items.keys()];
  return keys[Number(args[0]) >>> 0] ?? null;
});
Object.defineProperty(proto, "length", {
  get() {
    return implOf(this).items.size;
  },
  enumerable: true,
  configurable: true,
});

// Named properties as a browser's Storage has them (WebIDL's legacy platform object): `s.foo` reads the
// item, `s.foo = x` sets it, `delete s.foo`, `"foo" in s`, Object.keys/entries and JSON.stringify act on
// items. An item named like something on the prototype chain (a method, `length`, `toString`) is
// shadowed: a read finds the prototype's, it is not an own property (so not in keys, entries or JSON,
// and `delete` leaves it), but it still counts in `length` and `key()` and is read by `getItem`. An
// assignment to such a name still stores an item (`s.setItem = "x"` stores "x" under "setItem" and
// leaves the method alone).
function makeStorage(impl: Impl): Storage {
  const target = Object.create(proto) as object;
  const visible = (prop: string | symbol): prop is string => typeof prop === "string" && impl.items.has(prop) && !(prop in target);
  const storage = new Proxy(target, {
    get: (t, prop, receiver) => (typeof prop === "string" && !(prop in t) ? impl.items.get(prop) : Reflect.get(t, prop, receiver)),
    set(t, prop, value) {
      if (typeof prop !== "string") return Reflect.set(t, prop, value);
      impl.set(prop, String(value));
      return true;
    },
    has: (t, prop) => visible(prop) || Reflect.has(t, prop),
    deleteProperty(t, prop) {
      if (!visible(prop)) return Reflect.deleteProperty(t, prop);
      impl.remove(prop);
      return true;
    },
    ownKeys: () => [...impl.items.keys()].filter(visible),
    getOwnPropertyDescriptor: (_t, prop) => {
      return visible(prop) ? { value: impl.items.get(prop), writable: true, enumerable: true, configurable: true } : undefined;
    },
    defineProperty(t, prop, desc) {
      if (typeof prop !== "string") return Reflect.defineProperty(t, prop, desc);
      if (!("value" in desc)) return false;
      impl.set(prop, String(desc.value));
      return true;
    },
  }) as Storage;
  impls.set(storage, impl);
  return storage;
}

// A snapshot the server did not make well (or no snapshot at all: a copy opened on its own) is empty.
function itemsOf(pairs: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (Array.isArray(pairs)) for (const pair of pairs) if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") out.set(pair[0], pair[1]);
  return out;
}

export function installStorage(): void {
  const injected = (window as { __folioStorage?: { local?: unknown; session?: unknown; tab?: unknown } }).__folioStorage;
  delete (window as { __folioStorage?: unknown }).__folioStorage;
  const tab = isTabId(injected?.tab) ? injected.tab : null;
  const areas: [StorageArea, "localStorage" | "sessionStorage", unknown][] = [
    ["local", "localStorage", injected?.local], ["session", "sessionStorage", injected?.session],
  ];
  for (const [area, name, data] of areas) {
    const impl = newImpl(area, tab, itemsOf(data));
    flushers.push(impl.flush);
    const storage = makeStorage(impl);
    try {
      Object.defineProperty(window, name, { get: () => storage, enumerable: true, configurable: true });
    } catch {
      // a window that will not let it go keeps the browser's own, which throws in the sandbox
      warnOnce(`define:${name}`, `folio: could not replace window.${name}; the page keeps the browser's own`);
    }
  }
  // What the debounce still holds goes out as the page goes; the bridge's message is posted before the port closes.
  window.addEventListener("beforeunload", () => void flushStorage());
  window.addEventListener("pagehide", () => void flushStorage());
  // The shell is about to reload the frame: save, then say so. The shell goes on after a second anyway.
  onPush("flush", (data) => {
    const id = (data as { id?: unknown } | null)?.id;
    void flushStorage().then(() => call("storage", "flushed", [id])).catch((err: CallError | undefined) => {
      warnOnce("flushed", `folio: the viewer could not be told the storage was saved (${err?.code ?? String(err)}); it moves on after a second`);
    });
  });
}

// Resolves once every change so far is stored (or has failed, quietly). Before a publish, so the view
// that reloads onto it starts from what the page just wrote.
export async function flushStorage(): Promise<void> {
  await Promise.all(flushers.map((flush) => flush()));
}
