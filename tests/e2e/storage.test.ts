// End-to-end: a page's localStorage and sessionStorage in real headless Chrome. The page runs in the
// sandboxed frame, where the browser's own Storage throws; the runtime gives it one that the server keeps
// per viewer (local) and per viewer and browser tab (session).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Frame, type HTTPRequest, type Page } from "puppeteer-core";
import { readStorage } from "../../src/domain/storage";
import { HELLO_WAIT_MS, shortenTimer } from "../support/clock";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
setDefaultTimeout(40_000);

let main: Running;
let browser: Browser;
let probe: string; // the runtime plus a window hook on the bridge's onRevoked (tests/fixtures/runtime)

const ALICE = { "Folio-Gateway-Key": "gw-key", "Remote-User": "alice" };

beforeAll(async () => {
  main = await start();
  browser = await puppeteer.launch({ executablePath: main.cfg.chromePath!, headless: true });
  const out = await Bun.build({
    entrypoints: [join(import.meta.dir, "..", "fixtures", "runtime", "revoked-probe.ts")], target: "browser", format: "iife",
  });
  if (!out.success || out.outputs.length !== 1) throw new Error(`probe build failed: ${out.logs.join("; ")}`);
  probe = await out.outputs[0]!.text();
});

afterAll(async () => {
  await browser?.close();
  await stop(main);
});

type Tab = { page: Page; lines: string[] };

// A tab signed in through the gateway (identity on app-origin requests only, as Caddy adds it). With
// `probe`, the frame's runtime is the probe bundle. `onApp` sees each app-origin request first and
// returns true for one it answered itself.
async function openTab(
  opts: { as?: Record<string, string>; context?: BrowserContext; probe?: boolean; onApp?: (req: HTTPRequest) => boolean } = {},
): Promise<Tab> {
  const page = await (opts.context ?? browser).newPage();
  const tab: Tab = { page, lines: [] };
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    if (opts.probe && req.url().startsWith(`${main.content}/`) && new URL(req.url()).pathname.startsWith("/_runtime/")) {
      void req.respond({ status: 200, contentType: "text/javascript; charset=utf-8", body: probe });
      return;
    }
    const toApp = req.url().startsWith(`${main.app}/`);
    if (toApp && opts.onApp?.(req)) return;
    void req.continue(toApp ? { headers: { ...req.headers(), ...(opts.as ?? GATEWAY) } } : undefined);
  });
  page.on("console", (msg) => tab.lines.push(msg.text()));
  return tab;
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const said = (tab: Tab, prefix: string) => tab.lines.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length));
type Dump = { local: Record<string, string>; session: Record<string, string> };
// The page reports each area as [key, value] pairs (an object would swallow an item named "__proto__").
const loads = (tab: Tab): Dump[] =>
  said(tab, "folio-test-loaded:").map((t) => {
    const { local, session } = JSON.parse(t) as { local: [string, string][]; session: [string, string][] };
    return { local: Object.fromEntries(local), session: Object.fromEntries(session) };
  });

// Says what the page's storage held as it loaded, and offers its namespace for publishing.
const SCRIPT = `<script>
  const dump = (s) => { const o = []; for (let i = 0; i < s.length; i++) o.push([s.key(i), s.getItem(s.key(i))]); return o; };
  window.__dump = () => ({ local: dump(localStorage), session: dump(sessionStorage) });
  console.log("folio-test-loaded:" + JSON.stringify(window.__dump()));
  claude.use("artifact").then((a) => { window.__artifact = a; });
</script>`;
const doc = (label: string) => `<!doctype html><html><head><title>Store ${label}</title></head><body><p>${label}</p>${SCRIPT}</body></html>`;
const PUBLISHES = { capabilities: JSON.stringify({ artifact: {} }) };

async function share(id: string): Promise<void> {
  const res = await fetch(`${main.app}/api/artifacts/${id}/grants`, {
    method: "PUT", headers: { ...GATEWAY, "Content-Type": "application/json" }, body: JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }),
  });
  expect(res.status).toBe(200);
}

async function republish(id: string, base: number, label: string): Promise<void> {
  const form = new FormData();
  form.set("page", doc(label));
  form.set("base_version", String(base));
  expect((await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form })).status).toBe(200);
}

// Opens the artifact and waits for the page to load; returns its frame.
async function openPage(tab: Tab, id: string, loaded = 1): Promise<Frame> {
  await tab.page.goto(`${main.app}/a/${id}`);
  await until("the page to load", () => loads(tab).length >= loaded);
  return frameOf(tab);
}
const frameOf = async (tab: Tab): Promise<Frame> => (await (await tab.page.$("#folio-frame"))!.contentFrame())!;
const tabIdOf = (tab: Tab) => tab.page.evaluate(() => sessionStorage.getItem("folio-tab"));
const stored = (viewer: string, id: string, tab: string | null) => readStorage(main.srv.db, viewer, id, tab);

describe("browser storage", () => {
  test("localStorage survives reload", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      expect(loads(tab)[0]).toEqual({ local: {}, session: {} });
      await frame.evaluate(() => {
        localStorage.setItem("a", "1");
        localStorage.b = "2";
      });
      await until("the write to reach the server", () => stored("bob", id, null).local.b === "2");
      await tab.page.click("#folio-reload");
      await until("the frame to reload", () => loads(tab).length === 2);
      expect(loads(tab)[1]).toEqual({ local: { a: "1", b: "2" }, session: {} });
      await tab.page.reload(); // the whole shell, too
      await until("the shell to reload", () => loads(tab).length === 3);
      expect(loads(tab)[2]!.local).toEqual({ a: "1", b: "2" });
    } finally {
      await tab.page.close();
    }
  });

  test("sessionStorage survives a live reload, not a new tab", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => {
        sessionStorage.setItem("s", "tab one");
        localStorage.setItem("l", "kept");
      });
      const mine = (await tabIdOf(tab))!;
      expect(mine).toMatch(/^[A-Za-z0-9_-]{22}$/);
      await until("the write to reach the server", () => stored("bob", id, mine).session.s === "tab one");
      await republish(id, 1, "v2"); // another viewer's publish reloads the view
      await until("the live reload", () => loads(tab).length === 2);
      expect(loads(tab)[1]).toEqual({ local: { l: "kept" }, session: { s: "tab one" } });
      await tab.page.click("#folio-reload");
      await until("a frame reload", () => loads(tab).length === 3);
      expect(loads(tab)[2]!.session).toEqual({ s: "tab one" });
      expect(await tabIdOf(tab)).toBe(mine);

      // A new browser tab has its own sessionStorage, so its own tab id and an empty session area.
      const second = await openTab();
      try {
        await openPage(second, id);
        expect(loads(second)[0]).toEqual({ local: { l: "kept" }, session: {} });
        expect(await tabIdOf(second)).not.toBe(mine);
      } finally {
        await second.page.close();
      }
    } finally {
      await tab.page.close();
    }
  });

  test("per viewer", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    await share(id);
    const other = await browser.createBrowserContext();
    const [bob, alice] = [await openTab(), await openTab({ as: ALICE, context: other })];
    try {
      const frame = await openPage(bob, id);
      await frame.evaluate(() => {
        localStorage.setItem("secret", "bob's");
        sessionStorage.setItem("secret", "bob's");
      });
      const bobsTab = (await tabIdOf(bob))!;
      await until("the write to reach the server", () => stored("bob", id, bobsTab).session.secret === "bob's" && stored("bob", id, null).local.secret === "bob's");

      // Alice's page starts empty, even when she is somehow in Bob's tab (a guessed or copied tab id).
      await openPage(alice, id);
      await alice.page.evaluate((t) => sessionStorage.setItem("folio-tab", t), bobsTab);
      await alice.page.reload();
      await until("her reload", () => loads(alice).length === 2);
      expect(loads(alice)).toEqual([{ local: {}, session: {} }, { local: {}, session: {} }]);
      expect(await tabIdOf(alice)).toBe(bobsTab);

      // What she writes is hers.
      await (await frameOf(alice)).evaluate(() => localStorage.setItem("secret", "alice's"));
      await until("her write", () => stored("alice", id, null).local.secret === "alice's");
      expect(stored("bob", id, bobsTab)).toEqual({ local: { secret: "bob's" }, session: { secret: "bob's" } });
    } finally {
      await bob.page.close();
      await other.close();
    }
  });

  test("quota throws, nothing kept", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => localStorage.setItem("good", "state"));
      await until("the write to reach the server", () => stored("bob", id, null).local.good === "state");
      const out = await frame.evaluate(() => {
        const thrown = (fn: () => unknown) => {
          try {
            fn();
            return null;
          } catch (e) {
            return { name: (e as DOMException).name, code: (e as DOMException).code, dom: e instanceof DOMException };
          }
        };
        const half = 5 * 1024 * 1024 / 2;
        return {
          over: thrown(() => localStorage.setItem("big", "x".repeat(half))), // key and value together pass 5 MiB
          assigned: thrown(() => { localStorage.big = "x".repeat(half); }),
          replacing: thrown(() => localStorage.setItem("good", "y".repeat(half))), // a replacement counts the new value, not both
          has: localStorage.getItem("big"), length: localStorage.length, good: localStorage.getItem("good"),
          fits: thrown(() => localStorage.setItem("k", "x".repeat(half - 1 - "good".length - "state".length - 1))),
        };
      });
      const quota = { name: "QuotaExceededError", code: 22, dom: true };
      expect(out.over).toEqual(quota);
      expect(out.assigned).toEqual(quota);
      expect(out.replacing).toEqual(quota);
      expect(out.has).toBeNull();
      expect(out.good).toBe("state");
      expect(out.fits).toBeNull(); // a hair under 5 MiB is still allowed
      await frame.evaluate(() => localStorage.removeItem("k"));
      await until("the removal to reach the server", () => stored("bob", id, null).local.k === undefined);
      await Bun.sleep(400); // longer than the debounce: nothing else may arrive
      expect(stored("bob", id, null).local).toEqual({ good: "state" });
      await tab.page.click("#folio-reload");
      await until("the frame to reload", () => loads(tab).length === 2);
      expect(loads(tab)[1]!.local).toEqual({ good: "state" });
    } finally {
      await tab.page.close();
    }
  });

  test("named property access works", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      const out = await frame.evaluate(() => {
        const s = localStorage as any;
        s.foo = "1";
        const afterAssign = s.getItem("foo");
        s.setItem("bar", 2 as any);
        s["0"] = "zero";
        s.setItem("10", "ten");
        const seen = {
          afterAssign, read: s.foo, num: s[0], bar: s.bar,
          has: ["foo", "nope", "getItem", "0"].map((k) => k in s),
          keys: Object.keys(s), entries: Object.entries(s), json: JSON.stringify(s), length: s.length, key1: s.key(1), keyPast: s.key(99),
          missing: s.nope, missingItem: s.getItem("nope"),
          instance: [s instanceof Storage, Object.prototype.toString.call(s), localStorage === window.localStorage, typeof s.getItem],
          sessionApart: sessionStorage.length,
        };
        delete s.foo;
        const afterDelete = [s.getItem("foo"), "foo" in s, s.length];
        // A name that is also a method: a read finds the method, the assignment stores an item (as a browser's Storage does).
        s.setItem = "x";
        const shadow = [typeof s.setItem, s.getItem("setItem"), Object.keys(s).includes("setItem")];
        s.removeItem("setItem");
        // A shadowed item is not an own property: not in keys, entries, JSON, descriptors or hasOwn, yet it counts and reads by getItem.
        s.setItem("key", "kv");
        s.setItem("plain", "pv");
        const shadowed = {
          keys: Object.keys(s), entries: Object.entries(s), json: JSON.stringify(s), length: s.length, got: s.getItem("key"),
          method: typeof s.key, own: [Object.hasOwn(s, "key"), Object.hasOwn(s, "plain")], desc: Object.getOwnPropertyDescriptor(s, "key") === undefined,
          has: "key" in s, keyed: s.key(0),
        };
        s.removeItem("key");
        s.removeItem("plain");
        s.length = 7;
        const lengthItem = [typeof s.length, s.getItem("length")];
        s.removeItem("length");
        const errors: string[] = [];
        for (const fn of [() => s.getItem(), () => s.setItem("a"), () => s.key()]) {
          try { fn(); } catch (e) { errors.push((e as Error).constructor.name); }
        }
        s.clear();
        return { seen, afterDelete, shadow, shadowed, lengthItem, errors, cleared: [s.length, Object.keys(s)] };
      });
      expect(out.seen.afterAssign).toBe("1");
      expect(out.seen.read).toBe("1");
      expect(out.seen.num).toBe("zero");
      expect(out.seen.bar).toBe("2");
      expect(out.seen.has).toEqual([true, false, true, true]);
      expect(out.seen.keys).toEqual(["foo", "bar", "0", "10"]);
      expect(out.seen.entries).toEqual([["foo", "1"], ["bar", "2"], ["0", "zero"], ["10", "ten"]]);
      expect(JSON.parse(out.seen.json)).toEqual({ foo: "1", bar: "2", 0: "zero", 10: "ten" });
      expect(out.seen.length).toBe(4);
      expect(out.seen.key1).toBe("bar");
      expect(out.seen.keyPast).toBeNull();
      expect(out.seen.missing).toBeUndefined();
      expect(out.seen.missingItem).toBeNull();
      expect(out.seen.instance).toEqual([true, "[object Storage]", true, "function"]);
      expect(out.seen.sessionApart).toBe(0);
      expect(out.afterDelete).toEqual([null, false, 3]);
      expect(out.shadow).toEqual(["function", "x", false]);
      const { json, ...shadowed } = out.shadowed;
      expect(JSON.parse(json)).toEqual({ bar: "2", 0: "zero", 10: "ten", plain: "pv" });
      expect(shadowed).toEqual({
        keys: ["bar", "0", "10", "plain"], entries: [["bar", "2"], ["0", "zero"], ["10", "ten"], ["plain", "pv"]],
        length: 5, got: "kv", method: "function", own: [false, true], desc: true, has: true, keyed: "bar",
      });
      expect(out.lengthItem).toEqual(["number", "7"]);
      expect(out.errors).toEqual(["TypeError", "TypeError", "TypeError"]);
      expect(out.cleared).toEqual([0, []]);
      await until("the clear to reach the server", () => Object.keys(stored("bob", id, null).local).length === 0);
    } finally {
      await tab.page.close();
    }
  });

  test("an item named __proto__ and unusual text survive a reload", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      const odd = { plain: "1", "</script><!--": "<script>alert(1)</script>   é \u{1F600} \\ \"" };
      await frame.evaluate((items) => {
        localStorage.setItem("__proto__", "p");
        for (const [k, v] of Object.entries(items)) localStorage.setItem(k, v);
      }, odd);
      await until("the write to reach the server", () => stored("bob", id, null).local["</script><!--"] !== undefined);
      await tab.page.click("#folio-reload");
      await until("the frame to reload", () => loads(tab).length === 2);
      expect(loads(tab)[1]!.local).toEqual({ ...Object.fromEntries([["__proto__", "p"]]), ...odd });
    } finally {
      await tab.page.close();
    }
  });

  test("a publish waits for the page's storage", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      // No wait between the write and the publish: the debounce has not fired, and the reload must still show it.
      await frame.evaluate((html) => {
        localStorage.setItem("fresh", "yes");
        sessionStorage.setItem("fresh", "too");
        void (window as any).__artifact.publish(html);
      }, doc("v2"));
      await until("the view to reload onto v2", () => loads(tab).length === 2);
      expect(loads(tab)[1]).toEqual({ local: { fresh: "yes" }, session: { fresh: "too" } });
    } finally {
      await tab.page.close();
    }
  });

  test("a save that fails never reaches the page", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab({
      onApp: (req) => {
        if (req.method() !== "POST" || !new URL(req.url()).pathname.endsWith("/runtime") || !req.postData()?.includes('"storage"')) return false;
        void req.respond({ status: 500, contentType: "text/plain", body: "broken" });
        return true;
      },
    });
    try {
      const frame = await openPage(tab, id);
      const threw = await frame.evaluate(() => {
        try {
          localStorage.setItem("a", "1");
          return false;
        } catch {
          return true;
        }
      });
      expect(threw).toBe(false);
      await until("the page's log", () => tab.lines.some((l) => l.includes("localStorage was not saved")));
      expect(await frame.evaluate(() => localStorage.getItem("a"))).toBe("1"); // the page still has it for now
      expect(stored("bob", id, null).local).toEqual({});
    } finally {
      await tab.page.close();
    }
  });

  test("a write after the access is withdrawn does not throw", async () => {
    const id = await publish(main, `<!doctype html><html><head><title>R</title></head><body><script>
      window.__folioOnRevoked(() => {
        let threw = false;
        try { localStorage.setItem("late", "1"); sessionStorage.setItem("late", "1"); } catch { threw = true; }
        console.log("folio-test-after:" + JSON.stringify({ threw, got: localStorage.getItem("late") }));
      });
      claude.use("permissions").then(() => console.log("folio-test-ready:yes"));
    </script></body></html>`);
    await share(id);
    const tab = await openTab({ as: ALICE, probe: true });
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("the handshake", () => said(tab, "folio-test-ready:").length === 1);
      await Bun.sleep(300); // the stream opens
      const res = await fetch(`${main.app}/api/artifacts/${id}/grants`, {
        method: "PUT", headers: { ...GATEWAY, "Content-Type": "application/json" }, body: JSON.stringify({ grants: [] }),
      });
      expect(res.status).toBe(200);
      await until("the revoke", () => said(tab, "folio-test-after:").length === 1);
      expect(JSON.parse(said(tab, "folio-test-after:")[0]!)).toEqual({ threw: false, got: "1" });
      await until("the quiet log", () => tab.lines.some((l) => l.includes("was not saved (revoked)")));
      expect(stored("alice", id, null).local).toEqual({});
      // The shell asking the page to save before it moves the frame: the page's answer fails too, and says so once.
      await tab.page.$eval("#folio-reload", (button) => (button as HTMLButtonElement).click());
      await until("the quiet log of the answer", () => tab.lines.some((l) => l.includes("could not be told the storage was saved (revoked)")));
      expect(tab.lines.filter((l) => l.includes("could not be told"))).toHaveLength(1);
    } finally {
      await tab.page.close();
    }
  });

  test("a reload right after a change shows it", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      // No wait for the server row, no wait for the debounce: the shell has the page save before it reloads the frame.
      await frame.evaluate(() => {
        localStorage.setItem("quick", "1");
        sessionStorage.setItem("quick", "2");
      });
      await tab.page.click("#folio-reload");
      await until("the frame to reload", () => loads(tab).length === 2);
      expect(loads(tab)[1]).toEqual({ local: { quick: "1" }, session: { quick: "2" } });
      // And a reload the page makes itself, from its own script, in the same breath as the change.
      await (await frameOf(tab)).evaluate(() => {
        localStorage.setItem("own", "3");
        location.reload();
      });
      await until("the page's own reload", () => loads(tab).length === 3);
      await (await frameOf(tab)).evaluate(() => localStorage.setItem("after", "4")); // a write from the reloaded document must not erase it
      await until("the later write", () => stored("bob", id, null).local.after === "4");
      expect(stored("bob", id, null).local).toEqual({ quick: "1", own: "3", after: "4" });
    } finally {
      await tab.page.close();
    }
  });

  test("two views of one artifact by one viewer keep each other's keys", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const [a, b] = [await openTab(), await openTab()]; // two browser tabs, one viewer
    try {
      const [fa, fb] = [await openPage(a, id), await openPage(b, id)]; // both start from the same empty copy
      await fa.evaluate(() => localStorage.setItem("from-a", "a"));
      await fb.evaluate(() => localStorage.setItem("from-b", "b"));
      await until("both writes", () => Object.keys(stored("bob", id, null).local).length === 2);
      await fa.evaluate(() => localStorage.setItem("again-a", "a2")); // a's copy never saw from-b
      await until("a's later write", () => stored("bob", id, null).local["again-a"] === "a2");
      for (const tab of [a, b]) await tab.page.$eval("#folio-reload", (button) => (button as HTMLButtonElement).click()); // clicked in the page: one of the two tabs is in the background
      await until("both reloads", () => loads(a).length === 2 && loads(b).length === 2);
      const all = { "from-a": "a", "from-b": "b", "again-a": "a2" };
      expect(loads(a)[1]!.local).toEqual(all);
      expect(loads(b)[1]!.local).toEqual(all);
    } finally {
      await a.page.close();
      await b.page.close();
    }
  });

  test("a view with no viewer to save to says so once, and never throws", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      await shortenTimer(tab.page, main.content, HELLO_WAIT_MS, 1); // the handshake gives up at once, as when the shell never answers
      const frame = await openPage(tab, id);
      await Bun.sleep(100);
      const threw = await frame.evaluate(async () => {
        try {
          localStorage.setItem("a", "1");
          await new Promise((r) => setTimeout(r, 700)); // past the debounce
          localStorage.setItem("b", "2");
          await new Promise((r) => setTimeout(r, 700));
          return false;
        } catch {
          return true;
        }
      });
      expect(threw).toBe(false);
      expect(tab.lines.filter((l) => l.includes("localStorage will not be saved"))).toHaveLength(1);
      expect(stored("bob", id, null).local).toEqual({});
    } finally {
      await tab.page.close();
    }
  });

  test("a window that keeps the browser's own storage says so once", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      await tab.page.evaluateOnNewDocument(() => {
        if (location.pathname.startsWith("/v/")) Object.defineProperty(window, "localStorage", { value: null, configurable: false });
      });
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("the warning", () => tab.lines.some((l) => l.includes("could not replace window.localStorage")));
      expect(tab.lines.filter((l) => l.includes("could not replace window.localStorage"))).toHaveLength(1);
      expect(tab.lines.some((l) => l.includes("sessionStorage") && l.includes("could not replace"))).toBe(false);
    } finally {
      await tab.page.close();
    }
  });

  test("a tab id the shell kept that is not one is replaced", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      await tab.page.evaluateOnNewDocument(() => {
        if (location.pathname.startsWith("/a/")) sessionStorage.setItem("folio-tab", "not-a-tab-id");
      });
      const frame = await openPage(tab, id);
      const mine = (await tabIdOf(tab))!;
      expect(mine).toMatch(/^[A-Za-z0-9_-]{22}$/);
      await frame.evaluate(() => sessionStorage.setItem("s", "kept"));
      await until("the session write", () => stored("bob", id, mine).session.s === "kept");
    } finally {
      await tab.page.close();
    }
  });
});
