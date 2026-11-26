// End-to-end: the artifact capability in real headless Chrome. A page in the sandboxed frame publishes
// new versions of itself through the runtime's `artifact` namespace; the viewer shell makes the publish
// as the viewer and moves every open view to the result. Each page here exposes its namespace as
// `window.__artifact`, and `window.__say(tag, promise)` logs how a call settled, so a test can drive the
// page from inside the frame and read the outcome even when the frame reloads right after.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Frame, type HTTPRequest, type Page } from "puppeteer-core";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const RELOAD_MS = 3_000; // how soon an open view must show a new version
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

type Tab = { page: Page; lines: string[]; versionPosts: number };

// A fresh tab signed in through the gateway (identity on app-origin requests only, as Caddy adds it).
// `onRequest` sees each request first and returns true for one it answered or held itself.
async function openTab(
  opts: { as?: Record<string, string>; context?: BrowserContext; onRequest?: (req: HTTPRequest) => boolean } = {},
): Promise<Tab> {
  const page = await (opts.context ?? browser).newPage();
  const tab: Tab = { page, lines: [], versionPosts: 0 };
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    if (req.method() === "POST" && new URL(req.url()).pathname.endsWith("/versions")) tab.versionPosts++;
    if (opts.onRequest?.(req)) return;
    const toApp = req.url().startsWith(`${main.app}/`);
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
const loads = (tab: Tab) => said(tab, "folio-test-page:");

// How a call the page made settled: {ok: value} or {err: {code, ...}}.
async function outcome(tab: Tab, tag: string): Promise<{ ok?: any; err?: any }> {
  await until(`the page's ${tag}`, () => said(tab, `folio-test-${tag}:`).length > 0);
  return JSON.parse(said(tab, `folio-test-${tag}:`)[0]!);
}

// A whole document that says which version it is as it loads.
const doc = (label: string) => `<!doctype html><html><head><title>Self ${label}</title></head><body><p>${label}</p><script>
  console.log("folio-test-page:${label}");
  window.__say = (tag, p) => p.then(
    (ok) => console.log("folio-test-" + tag + ":" + JSON.stringify({ ok })),
    (err) => console.log("folio-test-" + tag + ":" + JSON.stringify({ err })));
  claude.use("artifact").then((a) => { window.__artifact = a; console.log("folio-test-ready:" + (a === null ? "null" : "artifact")); });
</script></body></html>`;
const PUBLISHES = { capabilities: JSON.stringify({ artifact: {} }) };

async function share(id: string, grants: { principal: string; level: string }[]): Promise<void> {
  const res = await fetch(`${main.app}/api/artifacts/${id}/grants`, {
    method: "PUT", headers: { ...GATEWAY, "Content-Type": "application/json" }, body: JSON.stringify({ grants }),
  });
  expect(res.status).toBe(200);
}

const frameOf = async (tab: Tab): Promise<Frame> => (await (await tab.page.$("#folio-frame"))!.contentFrame())!;

// Opens the artifact and waits until its page has its artifact namespace; returns the page's frame.
async function openPage(tab: Tab, id: string): Promise<Frame> {
  await tab.page.goto(`${main.app}/a/${id}`);
  await until("the page's artifact namespace", () => said(tab, "folio-test-ready:").length > 0);
  expect(said(tab, "folio-test-ready:")).toEqual(["artifact"]);
  return frameOf(tab);
}

async function currentVersion(id: string): Promise<number> {
  const res = await fetch(`${main.app}/api/artifacts/${id}`, { headers: GATEWAY });
  return ((await res.json()) as { artifact: { currentVersion: number } }).artifact.currentVersion;
}

async function fileText(id: string, path: string): Promise<string> {
  return (await fetch(`${main.app}/api/artifacts/${id}/files/${path}`, { headers: GATEWAY })).text();
}

describe("the html form", () => {
  test("html publish reloads every view", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const other = await browser.createBrowserContext();
    const [a, b] = [await openTab(), await openTab({ context: other })];
    try {
      const frame = await openPage(a, id);
      await openPage(b, id);
      await frame.evaluate((html) => (window as any).__say("pub", (window as any).__artifact.publish(html)), doc("v2"));
      expect(await outcome(a, "pub")).toEqual({ ok: { version: "2" } });
      await until("v2 in both views", () => loads(a).includes("v2") && loads(b).includes("v2"), RELOAD_MS);
      await Bun.sleep(500);
      expect(loads(a)).toEqual(["v1", "v2"]);
      expect(loads(b)).toEqual(["v1", "v2"]);
      expect(await currentVersion(id)).toBe(2);
    } finally {
      await a.page.close();
      await other.close();
    }
  });

  // A string in a multipart form has its line breaks rewritten to CRLF by the browser; the page's
  // bytes must arrive as the page gave them.
  test("html publish keeps the page's line endings", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const a = await openTab();
    try {
      const frame = await openPage(a, id);
      const page = doc("lf").replace("<body>", "<body>\n<p>one</p>\n<p>two</p>\n");
      await frame.evaluate((html) => (window as any).__say("pub", (window as any).__artifact.publish(html)), page);
      expect(await outcome(a, "pub")).toEqual({ ok: { version: "2" } });
      expect(await fileText(id, "index.html")).toBe(page);
    } finally {
      await a.page.close();
    }
  });

  test("racing publishes", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const other = await browser.createBrowserContext();
    const [a, b] = [await openTab(), await openTab({ context: other })];
    try {
      const [fa, fb] = [await openPage(a, id), await openPage(b, id)];
      const fire = (frame: Frame, label: string) =>
        frame.evaluate((html) => (window as any).__say("pub", (window as any).__artifact.publish(html)), doc(label));
      await Promise.all([fire(fa, "from-a"), fire(fb, "from-b")]);
      const [ra, rb] = [await outcome(a, "pub"), await outcome(b, "pub")];
      const won = ra.ok ? "from-a" : "from-b";
      const [winner, loser] = ra.ok ? [ra, rb] : [rb, ra];
      expect(winner).toEqual({ ok: { version: "2" } });
      expect(loser.err).toMatchObject({ code: "conflict", live: "2" });
      await until("the winner in both views", () => loads(a).at(-1) === won && loads(b).at(-1) === won, RELOAD_MS);
      await Bun.sleep(500);
      expect(loads(a).at(-1)).toBe(won);
      expect(loads(b).at(-1)).toBe(won);
      expect(await currentVersion(id)).toBe(2);
    } finally {
      await a.page.close();
      await other.close();
    }
  });

  test("not a doctype is invalid_content", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => (window as any).__say("pub", (window as any).__artifact.publish("<p>just a fragment</p>")));
      expect((await outcome(tab, "pub")).err).toMatchObject({ code: "invalid_content" });
      expect(await currentVersion(id)).toBe(1);
    } finally {
      await tab.page.close();
    }
  });
});

describe("the files form", () => {
  test("files form keeps the publishing view running", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES, { "data.json": '{"n":0}' });
    const other = await browser.createBrowserContext();
    const [a, b] = [await openTab(), await openTab({ context: other })];
    try {
      const frame = await openPage(a, id);
      await openPage(b, id);
      await frame.evaluate(() => {
        (window as any).__state = "kept";
        (window as any).__say("first", (window as any).__artifact.publish({ "data.json": '{"n":1}', "new.txt": { content: "made", ifMatch: null } }));
      });
      const first = await outcome(a, "first");
      expect(first.ok.version).toBe("2");
      expect(Object.keys(first.ok.shas).sort()).toEqual(["data.json", "new.txt"]);
      await until("the other view to reload", () => loads(b).length === 2, RELOAD_MS);
      // The next save builds on the version this view made: no conflict with itself.
      await frame.evaluate(() => (window as any).__say("second", (window as any).__artifact.publish({ "data.json": '{"n":2}', "new.txt": null })));
      expect(await outcome(a, "second")).toEqual({ ok: { version: "3" } });
      await until("the other view to reload again", () => loads(b).length === 3, RELOAD_MS);
      await Bun.sleep(500);
      expect(loads(a)).toEqual(["v1"]);
      expect(await frame.evaluate(() => (window as any).__state)).toBe("kept");
      expect(await fileText(id, "data.json")).toBe('{"n":2}');
      expect(await currentVersion(id)).toBe(3);
    } finally {
      await a.page.close();
      await other.close();
    }
  });

  test("a name with no known type needs contentType", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => (window as any).__say("bare", (window as any).__artifact.publish({ notes: "x" })));
      expect((await outcome(tab, "bare")).err).toMatchObject({ code: "invalid_content" });
      await frame.evaluate(() => (window as any).__say("typed", (window as any).__artifact.publish({
        notes: { content: "x", contentType: "text/plain" },
        "raw.bin": new Blob([new Uint8Array([1, 2, 3])], { type: "application/x-thing" }),
        "page.css": new Blob(["p{}"]),
      })));
      expect((await outcome(tab, "typed")).ok.version).toBe("2");
      const manifest = ((await (await fetch(`${main.app}/api/artifacts/${id}`, { headers: GATEWAY })).json()) as any).manifest;
      expect([manifest.notes.type, manifest["raw.bin"].type, manifest["page.css"].type]).toEqual(["text/plain", "application/x-thing", "text/css"]);
      await frame.evaluate(() => (window as any).__say("shape", (window as any).__artifact.publish({ a: 5 })));
      expect((await outcome(tab, "shape")).err).toMatchObject({ code: "invalid_content" });
      // A string is text: it cannot be stored as an image.
      await frame.evaluate(() => (window as any).__say("text", (window as any).__artifact.publish({ "a.png": { content: "x", contentType: "image/png" } })));
      expect((await outcome(tab, "text")).err).toMatchObject({ code: "invalid_content" });
      expect(await currentVersion(id)).toBe(2);
    } finally {
      await tab.page.close();
    }
  });

  test("a path the form cannot carry exactly is refused, never renamed", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => {
        const a = (window as any).__artifact;
        (window as any).__say("quote", a.publish({ 'say "hi".txt': "x" }));
        (window as any).__say("newline", a.publish({ "a\nb.txt": "x" }));
        (window as any).__say("return", a.publish({ "a\rb.txt": { content: "x", ifMatch: null } }));
      });
      for (const tag of ["quote", "newline", "return"]) expect([tag, (await outcome(tab, tag)).err?.code]).toEqual([tag, "invalid_content"]);
      expect(tab.versionPosts).toBe(0);
      expect(await currentVersion(id)).toBe(1);
    } finally {
      await tab.page.close();
    }
  });

  test("publishes fired back to back both land, in order, without a reload", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES, { "a.json": "0" });
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => {
        const a = (window as any).__artifact;
        (window as any).__state = "kept";
        (window as any).__say("first", a.publish({ "a.json": "1" }));
        (window as any).__say("second", a.publish({ "b.json": { content: "1", ifMatch: null } }));
      });
      expect(await outcome(tab, "first")).toEqual({ ok: { version: "2" } });
      const second = await outcome(tab, "second");
      expect(second.ok).toMatchObject({ version: "3", changed: [] }); // the first save is this view's own
      await frame.evaluate(() => (window as any).__say("third", (window as any).__artifact.publish({ "a.json": "3" })));
      expect(await outcome(tab, "third")).toEqual({ ok: { version: "4" } });
      await Bun.sleep(500);
      expect(loads(tab)).toEqual(["v1"]);
      expect(await frame.evaluate(() => (window as any).__state)).toBe("kept");
      expect([await fileText(id, "a.json"), await fileText(id, "b.json")]).toEqual(["3", "1"]);
    } finally {
      await tab.page.close();
    }
  });

  test("too many files is invalid_content with the limit", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    const tab = await openTab();
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => {
        const files: Record<string, string> = {};
        for (let i = 0; i < 511; i++) files[`f${i}.txt`] = String(i); // with index.html, one too many
        (window as any).__say("pub", (window as any).__artifact.publish(files));
      });
      expect((await outcome(tab, "pub")).err).toMatchObject({ code: "invalid_content", limit: { kind: "files", max: 511 } });
      expect(await currentVersion(id)).toBe(1);
    } finally {
      await tab.page.close();
    }
  });

  test("a publish still queued when its document goes is never sent", async () => {
    // Two files publishes go one at a time. The first is held while the frame reloads; once it lands,
    // the second, queued behind it by a document that is gone, must not reach the server.
    const id = await publish(main, doc("v1"), PUBLISHES, { "a.json": "0" });
    const held: HTTPRequest[] = [];
    let holding = true;
    const tab = await openTab({
      onRequest: (req) => {
        if (!holding || req.method() !== "POST" || !new URL(req.url()).pathname.endsWith("/versions")) return false;
        held.push(req);
        return true;
      },
    });
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => {
        const a = (window as any).__artifact;
        a.publish({ "a.json": "1" });
        a.publish({ "a.json": "2" });
      });
      await until("the first publish", () => held.length === 1);
      await frame.evaluate(() => location.reload());
      await until("the new document", () => loads(tab).length === 2);
      holding = false;
      const landed = tab.page.waitForResponse((res) => res.request() === held[0]);
      await held[0]!.continue({ headers: { ...held[0]!.headers(), ...GATEWAY } });
      expect((await landed).status()).toBe(200);
      await Bun.sleep(1_000);
      expect(tab.versionPosts).toBe(1);
      expect(await currentVersion(id)).toBe(2);
      expect(await fileText(id, "a.json")).toBe("1");
    } finally {
      await tab.page.close();
    }
  });

  test("a publish answered after the page reloaded is dropped", async () => {
    // The old document's publish is held while the frame reloads and the new document makes a call of
    // its own (id 1, as the old one's was): the publish's reply must not reach the new document. The
    // publish is one the server refuses, so no new version reloads the frame a third time.
    const id = await publish(main, doc("v1"), PUBLISHES);
    const held: HTTPRequest[] = [];
    let holding = true;
    const tab = await openTab({
      onRequest: (req) => {
        const path = new URL(req.url()).pathname;
        if (!holding || req.method() !== "POST" || !(path.endsWith("/versions") || path.endsWith("/runtime"))) return false;
        held.push(req);
        return true;
      },
    });
    const release = (req: HTTPRequest) => req.continue({ headers: { ...req.headers(), ...GATEWAY } });
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate(() => {
        (window as any).__say("pub", (window as any).__artifact.publish({ "../escape.txt": "x" })); // held: not awaited here
      });
      await until("the publish", () => held.length === 1);
      await frame.evaluate(() => location.reload());
      await until("the new document", () => loads(tab).length === 2);
      const fresh = await frameOf(tab);
      await fresh.evaluate(() => {
        (window as any).__say("state", (window as any).claude.use("permissions").then((p: any) => p.state("artifact")));
      });
      await until("the new document's call", () => held.length === 2);
      holding = false;
      const published = tab.page.waitForResponse((res) => res.request() === held[0]);
      await release(held[0]!);
      expect((await published).status()).toBe(400);
      await Bun.sleep(300);
      await release(held[1]!);
      expect(await outcome(tab, "state")).toEqual({ ok: "granted" });
      await Bun.sleep(300);
      expect(said(tab, "folio-test-pub:")).toEqual([]);
    } finally {
      await tab.page.close();
    }
  });
});

describe("who may publish", () => {
  test("viewer below admin gets not_writer", async () => {
    const id = await publish(main, doc("v1"), PUBLISHES);
    await share(id, [{ principal: "user:alice", level: "interact" }]);
    const tab = await openTab({ as: ALICE });
    try {
      const frame = await openPage(tab, id);
      await frame.evaluate((html) => {
        const a = (window as any).__artifact;
        (window as any).__say("pub", a.publish(html));
        (window as any).__say("files", a.publish({ "x.txt": "x" }));
        (window as any).__say("edit", a.edit([]));
      }, doc("v2"));
      expect((await outcome(tab, "pub")).err).toMatchObject({ code: "not_writer" });
      expect((await outcome(tab, "files")).err).toMatchObject({ code: "not_writer" });
      expect((await outcome(tab, "edit")).err).toMatchObject({ code: "not_writer" });
      expect(await currentVersion(id)).toBe(1);
    } finally {
      await tab.page.close();
    }
  });

  test("publish:false gets not_granted", async () => {
    const declarations: Record<string, string>[] = [{ capabilities: JSON.stringify({ artifact: { publish: false } }) }, {}];
    for (const fields of declarations) {
      const id = await publish(main, doc("v1"), fields);
      const tab = await openTab();
      try {
        const frame = await openPage(tab, id);
        await frame.evaluate((html) => {
          const a = (window as any).__artifact;
          (window as any).__say("pub", a.publish(html));
          (window as any).__say("files", a.publish({ "x.txt": "x" }));
          (window as any).__say("edit", a.edit([]));
          (window as any).__say("sync", a.sync(() => { (window as any).__synced = true; }));
          (window as any).__say("self", (window as any).claude.use("self").then((s: unknown) => s === a));
        }, doc("v2"));
        for (const tag of ["pub", "files", "edit", "sync"]) expect([tag, (await outcome(tab, tag)).err?.code]).toEqual([tag, "not_granted"]);
        expect(await outcome(tab, "self")).toEqual({ ok: true });
        expect(await frame.evaluate(() => (window as any).__synced)).toBe(true);
        expect(tab.versionPosts).toBe(0);
        expect(await currentVersion(id)).toBe(1);
      } finally {
        await tab.page.close();
      }
    }
  });
});

describe("metadata", () => {
  test("metadata titles only what the viewer can open", async () => {
    const titled = (title: string) => `<title>${title}</title><p>${title}</p>`;
    const here = await publish(main, doc("v1")); // declares nothing: metadata needs no declaration
    const secret = await publish(main, titled("Secret"));
    const trashed = await publish(main, titled("Binned"));
    const hers = await publish(main, titled("Hers"), {}, {}, ALICE);
    await share(here, [{ principal: "user:alice", level: "view" }]);
    expect((await fetch(`${main.app}/api/artifacts/${trashed}`, { method: "DELETE", headers: GATEWAY })).status).toBe(200);
    const tab = await openTab({ as: ALICE });
    try {
      const frame = await openPage(tab, here);
      const refs = [here, secret, trashed, hers, `https://anywhere.example/a/${hers}`, "not an id", `${main.app}/a/${secret}`];
      await frame.evaluate((r) => (window as any).__say("meta", (window as any).__artifact.metadata(r)), refs);
      const none = { id: "", title: "", type: null };
      expect((await outcome(tab, "meta")).ok).toEqual({
        [here]: { id: here, title: "Self v1", type: null },
        [secret]: none,
        [trashed]: none,
        [hers]: { id: hers, title: "Hers", type: null },
        [`https://anywhere.example/a/${hers}`]: { id: hers, title: "Hers", type: null },
        "not an id": none,
        [`${main.app}/a/${secret}`]: none,
      });
    } finally {
      await tab.page.close();
    }
  });
});
