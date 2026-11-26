// End-to-end: the db capability in real headless Chrome. A page in the sandboxed frame reaches the
// store through the runtime's `db` namespace and the viewer shell; other viewers' writes reach its
// listeners live over the shell's event stream. Each page here exposes its namespace as `window.__db`
// so a test can drive it from inside the frame.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Frame, type HTTPRequest, type Page } from "puppeteer-core";
import { deleteDoc, setDoc } from "../../src/domain/db/store";
import { viewerId } from "../../src/domain/people";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const LIVE_MS = 2_000; // how soon another viewer's write must reach an open listener
setDefaultTimeout(40_000);

let main: Running;
let browser: Browser;

const ALICE = { "Folio-Gateway-Key": "gw-key", "Remote-User": "alice" };

beforeAll(async () => {
  main = await start();
  browser = await puppeteer.launch({ executablePath: main.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(main);
});

type Line = { text: string; at: number };
type Tab = { page: Page; lines: Line[]; streams: string[] };

// A fresh tab signed in through the gateway (identity on app-origin requests only, as Caddy adds it).
// `onRequest` sees each request first and returns true for one it answered or held itself.
async function openTab(
  opts: { as?: Record<string, string>; context?: BrowserContext; onRequest?: (req: HTTPRequest) => boolean } = {},
): Promise<Tab> {
  const page = await (opts.context ?? browser).newPage();
  const tab: Tab = { page, lines: [], streams: [] };
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    if (opts.onRequest?.(req)) return;
    const toApp = req.url().startsWith(`${main.app}/`);
    void req.continue(toApp ? { headers: { ...req.headers(), ...(opts.as ?? GATEWAY) } } : undefined);
  });
  page.on("console", (msg) => tab.lines.push({ text: msg.text(), at: Date.now() }));
  page.on("response", (res) => {
    const url = new URL(res.url());
    if (url.pathname.endsWith("/events")) tab.streams.push(`${res.status()} ${url.search}`);
  });
  return tab;
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const said = (tab: Tab, prefix: string) => tab.lines.filter((l) => l.text.startsWith(prefix)).map((l) => l.text.slice(prefix.length));
const saidJson = (tab: Tab, prefix: string) => said(tab, prefix).map((t) => JSON.parse(t));

// The page every test drives: its db namespace on window, and a line when it is ready.
const READY = `<script>
  claude.use("db").then((db) => { window.__db = db; console.log("folio-test-ready:" + (db === null ? "null" : "db")); });
</script>`;
const DB_PAGE = `<title>Db</title>${READY}`;
const WITH_DB = { capabilities: JSON.stringify({ db: {} }) };

async function share(id: string, grants: { principal: string; level: string }[]): Promise<void> {
  const res = await fetch(`${main.app}/api/artifacts/${id}/grants`, {
    method: "PUT", headers: { ...GATEWAY, "Content-Type": "application/json" }, body: JSON.stringify({ grants }),
  });
  expect(res.status).toBe(200);
}

// Opens the artifact and waits until its page has its db namespace; returns the page's frame.
async function openPage(tab: Tab, id: string, query = ""): Promise<Frame> {
  await tab.page.goto(`${main.app}/a/${id}${query}`);
  await until("the page's db namespace", () => said(tab, "folio-test-ready:").length > 0);
  expect(said(tab, "folio-test-ready:")).toEqual(["db"]);
  return (await (await tab.page.$("#folio-frame"))!.contentFrame())!;
}

describe("the namespace", () => {
  test("undeclared db resolves null", async () => {
    const id = await publish(main, DB_PAGE);
    const tab = await openTab();
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("the page's answer", () => said(tab, "folio-test-ready:").length > 0);
      expect(said(tab, "folio-test-ready:")).toEqual(["null"]);
    } finally {
      await tab.page.close();
    }
  });

  test("builder throws TypeError synchronously", async () => {
    const id = await publish(main, DB_PAGE, WITH_DB);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      const out = await frame.evaluate(() => {
        const db = (window as any).__db;
        const thrown = (fn: () => unknown) => {
          try {
            fn();
            return "no throw";
          } catch (e) {
            return `${(e as Error).constructor.name}: ${(e as Error).message}`;
          }
        };
        const tasks = db.collection("tasks");
        const minted = tasks.doc();
        return {
          docOnCollection: thrown(() => db.doc("tasks")),
          collectionOnDoc: thrown(() => db.collection("tasks/t1")),
          doubled: thrown(() => db.doc("a//b")),
          promise: thrown(() => tasks.doc(Promise.resolve("x"))),
          subOnDoc: thrown(() => db.doc("tasks/t1").collection("a/b")),
          noValue: thrown(() => tasks.where("a", "==")),
          undefinedValue: thrown(() => tasks.orderBy("a").where("a", "==", undefined)),
          nullValue: thrown(() => tasks.where("a", "==", null)),
          sub: db.doc("tasks/t1").collection("notes").doc("n1").path,
          ids: [db.doc("tasks/t1").id, tasks.path, tasks.doc("t2").path],
          minted: minted.id,
          mintedPath: minted.path === `tasks/${minted.id}`,
          frozen: [Object.isFrozen(db), Object.isFrozen(tasks), Object.isFrozen(minted), Object.isFrozen(tasks.where("a", "==", 1))],
          keys: [Object.keys(db).sort(), Object.keys(tasks).sort(), Object.keys(minted).sort()],
        };
      });
      expect(out.docOnCollection).toBe('TypeError: a document path needs an even number of segments; "tasks" has 1');
      expect(out.collectionOnDoc).toBe('TypeError: a collection path needs an odd number of segments; "tasks/t1" has 2');
      expect(out.doubled).toStartWith("TypeError: path has an empty segment");
      expect(out.promise).toStartWith("TypeError: ");
      expect(out.subOnDoc).toStartWith("TypeError: a collection path needs an odd number of segments");
      expect(out.noValue).toBe("TypeError: where needs a value; undefined is not one (use null to match null)");
      expect(out.undefinedValue).toBe(out.noValue);
      expect(out.nullValue).toBe("no throw");
      expect(out.sub).toBe("tasks/t1/notes/n1");
      expect(out.ids).toEqual(["t1", "tasks", "tasks/t2"]);
      expect(out.minted).toMatch(/^[A-Za-z0-9]{20}$/);
      expect(out.mintedPath).toBe(true);
      expect(out.frozen).toEqual([true, true, true, true]);
      expect(out.keys).toEqual([
        ["collection", "doc"],
        ["add", "doc", "get", "limit", "onSnapshot", "orderBy", "path", "where"],
        ["acquire", "collection", "delete", "get", "id", "onSnapshot", "path", "set", "update"],
      ]);
    } finally {
      await tab.page.close();
    }
  });

  test("the verbs round-trip, and refusals are {code, message}", async () => {
    const id = await publish(main, DB_PAGE, WITH_DB);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      const out = await frame.evaluate(async () => {
        const db = (window as any).__db;
        const err = (e: any) => ({ code: e.code, message: typeof e.message, plain: Object.getPrototypeOf(e) === Object.prototype });
        const ref = await db.collection("tasks").add({ title: "a", tags: ["x"], nested: { a: 1, b: 2 } });
        const first = await ref.get();
        await ref.update({ nested: { b: 3 }, tags: ["y"] });
        const updated = await ref.get();
        const query = await db.collection("tasks").where("title", "==", "a").orderBy("title").limit(5).get();
        const lease = await db.doc("locks/l1").acquire({ holder: "tab", ttlMs: 5000 });
        const busy = await db.doc("locks/l1").acquire({ holder: "other" });
        await ref.delete();
        const gone = await ref.get();
        const missingUpdate = await db.doc("tasks/none").update({ a: 1 }).then(() => "resolved", err);
        const badQuery = await db.collection("tasks").orderBy("a").orderBy("b").get().then(() => "resolved", err);
        const badBody = await db.doc("tasks/t9").set([1]).then(() => "resolved", err);
        return {
          added: ref.id.length, first: { id: first.id, exists: first.exists, data: first.data(), metadata: first.metadata, frozen: Object.isFrozen(first) && Object.isFrozen(first.data()) && Object.isFrozen(first.data().nested) },
          updated: updated.data(),
          query: { size: query.size, empty: query.empty, ids: query.docs.map((d: any) => d.id), changes: query.docChanges().map((c: any) => [c.type, c.oldIndex, c.newIndex]) },
          lease: { acquired: lease.acquired, holder: lease.holder, version: lease.version, at: typeof lease.expiresAt },
          busy: { acquired: busy.acquired, holder: busy.holder, same: busy.expiresAt === lease.expiresAt },
          gone: { exists: gone.exists, data: gone.data() === undefined },
          missingUpdate, badQuery, badBody,
        };
      });
      expect(out).toEqual({
        added: 20,
        first: { id: expect.any(String), exists: true, data: { title: "a", tags: ["x"], nested: { a: 1, b: 2 } }, metadata: { fromCache: false, hasPendingWrites: false }, frozen: true },
        updated: { title: "a", tags: ["y"], nested: { a: 1, b: 3 } },
        query: { size: 1, empty: false, ids: [expect.any(String)], changes: [["added", -1, 0]] },
        lease: { acquired: true, holder: "tab", version: 1, at: "string" },
        busy: { acquired: false, holder: undefined, same: true },
        gone: { exists: false, data: true },
        missingUpdate: { code: "invalid_argument", message: "string", plain: true },
        badQuery: { code: "invalid_argument", message: "string", plain: true },
        badBody: { code: "invalid_argument", message: "string", plain: true },
      });
    } finally {
      await tab.page.close();
    }
  });
});

describe("listeners", () => {
  test("onSnapshot sees another viewer's write live", async () => {
    const id = await publish(main, `<title>Live</title>${READY}<script>
      claude.use("db").then((db) => {
        db.collection("tasks").onSnapshot((s) => console.log("folio-test-snap:" + JSON.stringify(s.docs.map((d) => [d.id, d.data()]))));
        db.doc("tasks/t1").onSnapshot((d) => console.log("folio-test-doc:" + JSON.stringify([d.exists, d.data() ?? null])));
      });
    </script>`, WITH_DB);
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    const [bobContext, kContext] = [await browser.createBrowserContext(), await browser.createBrowserContext()];
    const bob = await openTab({ context: bobContext });
    const alice = await openTab({ as: ALICE, context: kContext });
    try {
      await openPage(bob, id);
      await until("Bob's first snapshots", () => said(bob, "folio-test-snap:").length === 1 && said(bob, "folio-test-doc:").length === 1);
      await until("Bob's stream", () => bob.streams.length === 1);
      expect(saidJson(bob, "folio-test-snap:")).toEqual([[]]);
      expect(saidJson(bob, "folio-test-doc:")).toEqual([[false, null]]);
      const frame = await openPage(alice, id);
      const loads = bob.lines.filter((l) => l.text.startsWith("folio-test-ready:")).length;
      const before = Date.now();
      await frame.evaluate(() => (window as any).__db.doc("tasks/t1").set({ by: "alice" }));
      await until("Bob's listeners to hear it", () => said(bob, "folio-test-snap:").length === 2 && said(bob, "folio-test-doc:").length === 2, LIVE_MS);
      const heard = bob.lines.filter((l) => l.text.startsWith("folio-test-snap:"))[1]!.at;
      expect(heard - before).toBeLessThan(LIVE_MS);
      expect(saidJson(bob, "folio-test-snap:")[1]).toEqual([["t1", { by: "alice" }]]);
      expect(saidJson(bob, "folio-test-doc:")[1]).toEqual([true, { by: "alice" }]);
      expect(bob.lines.filter((l) => l.text.startsWith("folio-test-ready:")).length).toBe(loads); // no reload
    } finally {
      await bobContext.close();
      await kContext.close();
    }
  });

  test("unchanged docs keep identity", async () => {
    const id = await publish(main, `<title>Same</title>${READY}<script>
      const snaps = [];
      claude.use("db").then((db) => db.collection("tasks").onSnapshot((s) => {
        snaps.push(s);
        if (snaps.length < 2) return console.log("folio-test-first:" + s.size);
        const [a, b] = snaps;
        console.log("folio-test-same:" + JSON.stringify({
          t1: a.docs[0] === b.docs[0], t2: a.docs[1] === b.docs[1], data: a.docs[0].data() === b.docs[0].data(),
          frozen: [Object.isFrozen(b), Object.isFrozen(b.docs), Object.isFrozen(b.docs[1]), Object.isFrozen(b.docs[1].data())],
          t2now: b.docs[1].data(),
        }));
      }));
    </script>`, WITH_DB);
    setDoc(main.srv.db, id, "tasks/t1", { n: 1 }, "bob");
    setDoc(main.srv.db, id, "tasks/t2", { n: 2 }, "bob");
    const tab = await openTab();
    try {
      await openPage(tab, id);
      await until("the first snapshot", () => said(tab, "folio-test-first:").length === 1);
      await until("the stream", () => tab.streams.length === 1);
      expect(said(tab, "folio-test-first:")).toEqual(["2"]);
      setDoc(main.srv.db, id, "tasks/t2", { n: 20 }, "bob");
      await until("the second snapshot", () => said(tab, "folio-test-same:").length === 1);
      expect(saidJson(tab, "folio-test-same:")).toEqual([{ t1: true, t2: false, data: true, frozen: [true, true, true, true], t2now: { n: 20 } }]);
    } finally {
      await tab.page.close();
    }
  });

  test("docChanges added/modified/removed with indexes", async () => {
    const id = await publish(main, `<title>Changes</title>${READY}<script>
      claude.use("db").then((db) => db.collection("tasks").orderBy("n").onSnapshot((s) => console.log("folio-test-changes:" + JSON.stringify({
        ids: s.docs.map((d) => d.id),
        changes: s.docChanges().map((c) => [c.type, c.doc.id, c.oldIndex, c.newIndex, c.doc.exists, c.doc.data()]),
      }))));
    </script>`, WITH_DB);
    for (const [doc, n] of [["a", 1], ["b", 2], ["c", 3]] as const) setDoc(main.srv.db, id, `tasks/${doc}`, { n }, "bob");
    const tab = await openTab();
    const step = async (count: number, write: () => void) => {
      write();
      await until(`snapshot ${count}`, () => said(tab, "folio-test-changes:").length === count);
    };
    try {
      await openPage(tab, id);
      await until("the first snapshot", () => said(tab, "folio-test-changes:").length === 1);
      await until("the stream", () => tab.streams.length === 1);
      await step(2, () => setDoc(main.srv.db, id, "tasks/b", { n: 0 }, "bob"));
      await step(3, () => deleteDoc(main.srv.db, id, "tasks/a"));
      await step(4, () => setDoc(main.srv.db, id, "tasks/d", { n: 5 }, "bob"));
      expect(saidJson(tab, "folio-test-changes:")).toEqual([
        { ids: ["a", "b", "c"], changes: [["added", "a", -1, 0, true, { n: 1 }], ["added", "b", -1, 1, true, { n: 2 }], ["added", "c", -1, 2, true, { n: 3 }]] },
        { ids: ["b", "a", "c"], changes: [["modified", "b", 1, 0, true, { n: 0 }]] },
        { ids: ["b", "c"], changes: [["removed", "a", 1, -1, true, { n: 1 }]] },
        { ids: ["b", "c", "d"], changes: [["added", "d", -1, 2, true, { n: 5 }]] },
      ]);
    } finally {
      await tab.page.close();
    }
  });

  test("the 65th live subscription gets resource_exhausted", async () => {
    const id = await publish(main, `<title>Cap</title>${READY}<script>
      claude.use("db").then(async (db) => {
        const errors = [];
        const firsts = new Set();
        const subs = [];
        for (let i = 0; i < 64; i++) subs.push(db.doc("tasks/t" + i).onSnapshot(() => firsts.add(i), (e) => errors.push([i, e.code])));
        const over = await new Promise((resolve) => db.doc("tasks/over").onSnapshot(() => resolve("snapshot"), (e) => resolve(e.code)));
        const late = [];
        db.doc("tasks/late").onSnapshot(() => late.push("snapshot"), (e) => late.push(e.code))(); // unsubscribed at once
        await new Promise((resolve) => setTimeout(resolve, 200));
        subs[0]();
        subs[0](); // idempotent
        const again = await new Promise((resolve) => db.doc("tasks/again").onSnapshot(() => resolve("snapshot"), (e) => resolve(e.code)));
        console.log("folio-test-cap:" + JSON.stringify({ over, late, again, errors }));
      });
    </script>`, WITH_DB);
    const tab = await openTab();
    try {
      await openPage(tab, id);
      await until("the answer", () => said(tab, "folio-test-cap:").length === 1);
      expect(saidJson(tab, "folio-test-cap:")).toEqual([{ over: "resource_exhausted", late: [], again: "snapshot", errors: [] }]);
    } finally {
      await tab.page.close();
    }
  });
});

describe("access", () => {
  test("another viewer's private path reads as missing and refuses writes, naming nothing", async () => {
    const id = await publish(main, DB_PAGE, WITH_DB);
    await share(id, [{ principal: "user:alice", level: "admin" }]);
    const bobId = viewerId(main.cfg, id, "bob");
    setDoc(main.srv.db, id, `data/users/${bobId}/x`, { diary: "private" }, "bob");
    const tab = await openTab({ as: ALICE });
    try {
      const frame = await openPage(tab, id);
      const out = await frame.evaluate(async (uid) => {
        const db = (window as any).__db;
        const got = await db.doc(`data/users/${uid}/x`).get();
        const listed = await db.collection(`data/users/${uid}`).get();
        const refused = await db.doc(`data/users/${uid}/x`).set({ diary: "mine" }).then(() => null, (e: any) => ({ code: e.code, message: e.message }));
        return { got: [got.id, got.exists, got.data() ?? null], listed: listed.size, refused };
      }, bobId);
      expect(out.got).toEqual(["x", false, null]);
      expect(out.listed).toBe(0);
      expect(out.refused?.code).toBe("invalid_argument");
      expect(out.refused?.message).not.toContain(bobId);
      expect(out.refused?.message).not.toContain("data/users");
    } finally {
      await tab.page.close();
    }
  });

  test("access withdrawn while open: one revoked per listener, then calls reject", async () => {
    const id = await publish(main, `<title>Revoke</title>${READY}<script>
      claude.use("db").then((db) => {
        for (const name of ["doc", "query"]) {
          const ref = name === "doc" ? db.doc("tasks/t1") : db.collection("tasks");
          ref.onSnapshot(() => console.log("folio-test-snap:" + name), (e) => {
            console.log("folio-test-heard:" + name + ":" + e.code);
            if (name === "query") db.doc("tasks/t1").get().then(() => console.log("folio-test-after:resolved"), (err) => console.log("folio-test-after:" + err.code));
          });
        }
      });
    </script>`, WITH_DB);
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    const tab = await openTab({ as: ALICE });
    try {
      await openPage(tab, id);
      await until("both first snapshots", () => said(tab, "folio-test-snap:").length === 2);
      await until("the stream", () => tab.streams.length === 1);
      await share(id, []);
      await until("the call after the revoke", () => said(tab, "folio-test-after:").length === 1);
      await Bun.sleep(500);
      expect(said(tab, "folio-test-heard:").sort()).toEqual(["doc:revoked", "query:revoked"]);
      expect(said(tab, "folio-test-after:")).toEqual(["revoked"]);
    } finally {
      await tab.page.close();
    }
  });

  test("a revoke the stream never brought: the first refused call is revoked, once, for calls and listeners", async () => {
    // The event stream is held unanswered, so no revoked event reaches the shell; the page learns of the
    // revoke from its next call (the route's 404), never as a code the page API lacks.
    const id = await publish(main, `<title>Missed</title>${READY}<script>
      claude.use("db").then((db) => {
        db.doc("tasks/t1").onSnapshot(() => console.log("folio-test-snap:doc"), (e) => console.log("folio-test-heard:" + e.code));
      });
    </script>`, WITH_DB);
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    const held: HTTPRequest[] = [];
    const tab = await openTab({
      as: ALICE,
      onRequest: (req) => {
        if (!new URL(req.url()).pathname.endsWith("/events")) return false;
        held.push(req);
        return true;
      },
    });
    try {
      const frame = await openPage(tab, id);
      await until("the first snapshot", () => said(tab, "folio-test-snap:").length === 1);
      await until("the held stream", () => held.length === 1);
      await share(id, []);
      const codes = await frame.evaluate(async () => {
        const db = (window as unknown as { __db: any }).__db;
        const code = (p: Promise<unknown>) => p.then(() => "resolved", (e: { code: string }) => e.code);
        return [await code(db.doc("tasks/t1").get()), await code(db.doc("tasks/t2").set({ a: 1 }))];
      });
      expect(codes).toEqual(["revoked", "revoked"]);
      await Bun.sleep(300);
      expect(said(tab, "folio-test-heard:")).toEqual(["revoked"]);
    } finally {
      await tab.page.close();
    }
  });

  test("a call the route refuses for any other reason is unavailable", async () => {
    // A 33 MiB document passes the page's own checks only in size the server sees: the shell's post of it
    // is refused 413, which is the route's refusal, not the db capability's.
    const id = await publish(main, DB_PAGE, WITH_DB);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      const code = await frame.evaluate(async () => {
        const db = (window as unknown as { __db: any }).__db;
        return db.doc("big/one").set({ text: "x".repeat(33 * 2 ** 20) }).then(() => "resolved", (e: { code: string }) => e.code);
      });
      expect(code).toBe("unavailable");
    } finally {
      await tab.page.close();
    }
  });

  test("a db push on another version's stream is dropped by the shell", async () => {
    // The frame shows v1 with a live listener. The viewer picks v2: the shell opens v2's stream at
    // once, while v1's document stays in the frame until v2's page arrives (held here). A write the
    // v2 stream carries meanwhile must not reach v1's listener.
    const LISTENER = `<title>V</title>${READY}<script>
      claude.use("db").then((db) => db.collection("tasks").onSnapshot((s) => console.log("folio-test-snap:" + s.size)));
    </script>`;
    const id = await publish(main, LISTENER, WITH_DB);
    const form = new FormData();
    form.set("page", LISTENER);
    form.set("base_version", "1");
    form.set("capabilities", JSON.stringify({ db: {} }));
    expect((await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form })).status).toBe(200);
    let holdPages = false;
    const held: HTTPRequest[] = [];
    const tab = await openTab({
      onRequest: (req) => {
        if (!holdPages || !req.isNavigationRequest() || !req.url().startsWith(`${main.content}/v/`)) return false;
        held.push(req);
        return true;
      },
    });
    const snaps = () => said(tab, "folio-test-snap:");
    try {
      await openPage(tab, id, "?v=1");
      await until("v1's first snapshot", () => snaps().length === 1);
      await until("v1's stream", () => tab.streams.includes("200 ?v=1"));
      setDoc(main.srv.db, id, "tasks/t1", { n: 1 }, "bob"); // the pipeline works for the version on screen
      await until("v1's listener to hear v1's stream", () => snaps().length === 2);
      holdPages = true;
      await tab.page.select("#folio-version", "2");
      await until("v2's page request", () => held.length === 1);
      await until("v2's stream", () => tab.streams.includes("200 ?v=2"));
      setDoc(main.srv.db, id, "tasks/t2", { n: 2 }, "bob");
      await Bun.sleep(1_000);
      expect(snaps()).toEqual(["0", "1"]); // nothing from v2's stream reached v1's page
      holdPages = false;
      await held[0]!.continue();
      await until("v2's page and its first snapshot", () => snaps().length === 3);
      expect(snaps()[2]).toBe("2");
    } finally {
      await tab.page.close();
    }
  });
});
