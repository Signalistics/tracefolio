// End-to-end: the bridge between a page and the viewer shell in real headless Chrome. The page runs
// in the opaque-origin sandboxed frame; the shell is the only code that acts as the viewer. These
// check that `claude.use()` answers through it, and that no other window, and no later document in
// the frame, can borrow a page's channel.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { SANDBOX_TOKENS } from "../../src/http/sandbox";
import { HELLO_WAIT_MS, shortenTimer } from "../support/clock";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const SHORT_HELLO_MS = 200; // the runtime's 10 s wait for the shell, shortened for the tests that wait it out
setDefaultTimeout(40_000);

let main: Running;
let browser: Browser;

beforeAll(async () => {
  main = await start();
  browser = await puppeteer.launch({ executablePath: main.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(main);
});

type Tab = { page: Page; lines: string[]; requests: string[]; held: HTTPRequest[] };

// A fresh tab signed in through the gateway (identity on app-origin requests only, as Caddy adds it).
// With `hold`, the shell's relayed calls (POST .../runtime) wait in `held` until the test continues them;
// with `holdInit`, so does the shell's request for the frame's Init (GET .../runtime?v=).
async function openTab(opts: { hold?: boolean; holdInit?: boolean; shortHello?: boolean; as?: Record<string, string> } = {}): Promise<Tab> {
  const page = await browser.newPage();
  const tab: Tab = { page, lines: [], requests: [], held: [] };
  if (opts.shortHello) await shortenTimer(page, main.content, HELLO_WAIT_MS, SHORT_HELLO_MS);
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    const toApp = req.url().startsWith(`${main.app}/`);
    if (toApp) tab.requests.push(`${req.method()} ${new URL(req.url()).pathname}${new URL(req.url()).search}`);
    if (opts.hold && toApp && req.method() === "POST" && req.url().endsWith("/runtime")) {
      tab.held.push(req);
      return;
    }
    if (opts.holdInit && toApp && req.method() === "GET" && /\/runtime\?v=\d+$/.test(req.url())) {
      tab.held.push(req);
      return;
    }
    void req.continue(toApp ? { headers: { ...req.headers(), ...(opts.as ?? GATEWAY) } } : undefined);
  });
  page.on("console", (msg) => tab.lines.push(msg.text()));
  return tab;
}

const release = (req: HTTPRequest) => req.continue({ headers: { ...req.headers(), ...GATEWAY } });

async function lineStarting(lines: string[], prefix: string): Promise<string> {
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const hit = lines.find((l) => l.startsWith(prefix));
    if (hit !== undefined) return hit.slice(prefix.length);
    await Bun.sleep(25);
  }
  throw new Error(`no console line starting ${prefix}; saw ${JSON.stringify(lines)}`);
}

async function until(what: string, ok: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

async function viewLink(id: string, v?: number): Promise<string> {
  const res = await fetch(`${main.app}/api/artifacts/${id}/view-token${v === undefined ? "" : `?v=${v}`}`, { method: "POST", headers: GATEWAY });
  expect(res.status).toBe(200);
  return ((await res.json()) as { src: string }).src;
}

const runtimeGets = (tab: Tab) => tab.requests.filter((r) => /^GET \/api\/artifacts\/[^/]+\/runtime\?v=\d+$/.test(r));

describe("claude.use", () => {
  test("use resolves null for an unknown name", async () => {
    const id = await publish(main, `<title>Null</title><script>
      (async () => {
        const out = {};
        for (const name of ["nope", "db", "runtime", "storage", "__proto__", "toString"]) out[name] = await claude.use(name);
        out.permissions = (await claude.use("permissions")) === null ? "null" : "served";
        console.log("folio-test-null:" + JSON.stringify(out));
      })();
    </script>`);
    const tab = await openTab();
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      expect(JSON.parse(await lineStarting(tab.lines, "folio-test-null:"))).toEqual({
        nope: null, db: null, runtime: null, storage: null, __proto__: null, toString: null, permissions: "served",
      });
    } finally {
      await tab.page.close();
    }
  });

  test("use is memoized and frozen", async () => {
    const id = await publish(main, `<title>Memo</title><script>"use strict";
      (async () => {
        const first = claude.use("permissions");
        const second = claude.use("permissions");
        const a = await first;
        const b = await claude.use("permissions");
        let assign, define;
        try { a.state = () => "mine"; assign = "no throw"; } catch (e) { assign = e.name; }
        try { Object.defineProperty(a, "extra", { value: 1 }); define = "no throw"; } catch (e) { define = e.name; }
        console.log("folio-test-memo:" + JSON.stringify({
          samePromise: first === second && first === claude.use("permissions"), sameObject: a === b,
          frozen: Object.isFrozen(a), assign, define, keys: Object.keys(a).sort(), claudeFrozen: Object.isFrozen(claude),
        }));
      })();
    </script>`);
    const tab = await openTab();
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      expect(JSON.parse(await lineStarting(tab.lines, "folio-test-memo:"))).toEqual({
        samePromise: true, sameObject: true, frozen: true, assign: "TypeError", define: "TypeError",
        keys: ["manage", "request", "state"], claudeFrozen: true,
      });
    } finally {
      await tab.page.close();
    }
  });

  test("permissions state", async () => {
    const id = await publish(main, `<title>Perms</title><script>
      (async () => {
        const p = await claude.use("permissions");
        const out = { db: await p.state("db"), downloads: await p.state("downloads"), all: await p.state() };
        out.manage = await p.manage().then(() => "resolved", (e) => e.code);
        console.log("folio-test-perms:" + JSON.stringify(out));
      })();
    </script>`, { capabilities: JSON.stringify({ db: {} }) });
    const tab = await openTab();
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      expect(JSON.parse(await lineStarting(tab.lines, "folio-test-perms:"))).toEqual({
        db: "granted", downloads: "unavailable", all: { permissions: "granted", user: "granted", artifact: "granted", self: "granted", db: "granted" }, manage: "unavailable",
      });
    } finally {
      await tab.page.close();
    }
  });
});

describe("user", () => {
  const BOB = { ...GATEWAY, "Remote-Name": "Bob", "Remote-Email": "bob@example.test" };
  const ALICE = { "Folio-Gateway-Key": "gw-key", "Remote-User": "alice", "Remote-Name": "Alice", "Remote-Email": "alice@example.test" };
  const SHOW = `<title>User</title><script>
    (async () => {
      const user = await claude.use("user");
      const me = await user.me();
      const kids = (await user.search("")).map((p) => p.id);
      const ps = await user.profiles(kids.concat(["no-such-person"]));
      console.log("folio-test-user:" + JSON.stringify({
        me, id: await user.id(), name: await user.name(), email: await user.email(), avatar: await user.avatarUrl(),
        isOwner: await user.isOwner(), canEdit: await user.canEdit(), canWrite: await user.can("data.write"),
        search: (await user.search("ali")).map((p) => p.name), profiles: ps,
        frozen: Object.isFrozen(user), keys: Object.keys(user).sort(),
        bad: [await user.can(5), await user.search(5), Object.keys(await user.profiles(7)), (await user.profiles("solo"))["solo"].name],
      }));
    })();
  </script>`;

  async function open(id: string, as: Record<string, string>): Promise<Record<string, any>> {
    const tab = await openTab({ as });
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      return JSON.parse(await lineStarting(tab.lines, "folio-test-user:"));
    } finally {
      await tab.page.close();
    }
  }

  test("a page sees its viewer through the gateway identity, scoped by the declaration", async () => {
    const id = await publish(main, SHOW, { capabilities: JSON.stringify({ user: { scopes: ["profile", "email"] } }) }, {}, BOB);
    const grant = await fetch(`${main.app}/api/artifacts/${id}/grants`, {
      method: "PUT", headers: { ...BOB, "Content-Type": "application/json" }, body: JSON.stringify({ grants: [{ principal: "user:alice", level: "view" }] }),
    });
    expect(grant.status).toBe(200);

    const asAlice = await open(id, ALICE); // the gateway shows Folio who she is
    const asBob = await open(id, BOB);
    expect(asBob.me.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(asBob).toMatchObject({
      id: asBob.me.id, name: "Bob", email: "bob@example.test", avatar: null, isOwner: true, canEdit: true, canWrite: false, // this page declares no db (R16: nothing to write)
      search: ["Alice"], frozen: true, bad: [null, [], [], ""],
      keys: ["avatarUrl", "canEdit", "can", "email", "id", "isOwner", "me", "name", "profiles", "search"].sort(),
    });
    expect(asBob.me).toMatchObject({ name: "Bob", avatarUrl: "", email: "bob@example.test", isOwner: true, canEdit: true });
    const self = asBob.profiles[asBob.id];
    expect(self).toMatchObject({ id: asBob.id, name: "Bob", isMe: true, guest: false, roles: null, email: "bob@example.test" });
    expect(asBob.profiles["no-such-person"]).toMatchObject({ name: "", isMe: false, email: null });

    expect(asAlice).toMatchObject({ name: "Alice", isOwner: false, canEdit: false, canWrite: false, search: ["Alice"] });
    expect(asAlice.id).not.toBe(asBob.id); // each person has their own id
    expect(asAlice.profiles[asBob.id]).toMatchObject({ name: "Bob", isMe: false }); // and sees the owner by it
    expect(asAlice.profiles[asAlice.id].isMe).toBe(true);
  });

  test("a page that declares nothing sees no identity, yet isOwner and canEdit are real", async () => {
    const id = await publish(main, SHOW, {}, {}, BOB);
    const out = await open(id, BOB);
    expect(out).toMatchObject({ id: null, name: "", email: null, avatar: null, isOwner: true, canEdit: true, search: [] });
    expect(out.me).toMatchObject({ id: null, name: "", email: null });
    expect(out.me.avatarUrl).toBe("");
    expect(out.me.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  test("me().id === await id(), and a profile's isMe matches it", async () => {
    const id = await publish(main, `<title>Same</title><script>
      (async () => {
        const user = await claude.use("user");
        const [me, id] = [await user.me(), await user.id()];
        const ps = await user.profiles([id]);
        console.log("folio-test-user:" + JSON.stringify({ same: me.id === id && id !== null, isMe: ps[id].isMe, color: ps[id].color === me.color }));
      })();
    </script>`, { capabilities: JSON.stringify({ user: {} }) }, {}, BOB);
    expect(await open(id, BOB)).toEqual({ same: true, isMe: true, color: true });
  });
});

describe("null after 10 s with no shell", () => {
  const TIMED = `<title>Timed</title><script>
    const t0 = performance.now();
    claude.use("permissions").then((r) => console.log("folio-test-timed:" + JSON.stringify({ r, ms: Math.round(performance.now() - t0) })));
  </script>`;

  test("a page opened top-level resolves null at once", async () => {
    const id = await publish(main, TIMED);
    const tab = await openTab();
    try {
      await tab.page.goto(await viewLink(id));
      const out = JSON.parse(await lineStarting(tab.lines, "folio-test-timed:"));
      expect(out.r).toBeNull();
      expect(out.ms).toBeLessThan(100);
    } finally {
      await tab.page.close();
    }
  });

  test("a frame whose parent never answers resolves null when the wait runs out", async () => {
    const id = await publish(main, TIMED);
    const src = await viewLink(id);
    const tab = await openTab({ shortHello: true });
    try {
      await tab.page.goto(`${main.app}/`); // the gallery: an app page that may frame content, with no bridge
      await tab.page.evaluate((s, sandbox) => {
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", sandbox);
        frame.src = s;
        document.body.append(frame);
      }, src, SANDBOX_TOKENS);
      const out = JSON.parse(await lineStarting(tab.lines, "folio-test-timed:"));
      expect(out.r).toBeNull();
      expect(out.ms).toBeGreaterThanOrEqual(SHORT_HELLO_MS - 20);
      expect(out.ms).toBeLessThan(5_000);
    } finally {
      await tab.page.close();
    }
  });
});

describe("the channel", () => {
  test("hello from another window is ignored", async () => {
    // A second frame in the shell shows the very same view link, so its hello names the right address
    // from an opaque origin; and the shell's own window says hello too. Neither is the frame's window.
    const id = await publish(main, `<title>Other</title><script>
      claude.use("permissions").then((p) => console.log("folio-test-other:" + (p === null ? "null" : "served")));
    </script>`);
    const tab = await openTab({ shortHello: true });
    const said = () => tab.lines.filter((l) => l.startsWith("folio-test-other:"));
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      expect(await lineStarting(tab.lines, "folio-test-other:")).toBe("served");
      await tab.page.evaluate((sandbox) => {
        const src = document.querySelector("#folio-frame")!.getAttribute("src")!;
        const twin = document.createElement("iframe");
        twin.setAttribute("sandbox", sandbox);
        twin.src = src;
        document.body.append(twin);
        window.postMessage({ type: "folio:hello", nonce: "n0nce", href: src }, "*");
      }, SANDBOX_TOKENS);
      await until("the second frame's answer", () => said().length === 2);
      await Bun.sleep(500);
      expect(said()).toEqual(["folio-test-other:served", "folio-test-other:null"]);
      expect(runtimeGets(tab)).toHaveLength(1); // the frame's own handshake, and nothing for the others
    } finally {
      await tab.page.close();
    }
  });

  test("an init that is not this document's answer reaches no page code", async () => {
    // The page listens for messages itself, after the runtime: a port it caught from a folio:init would be
    // a live channel to whatever session sent it. The shell window sends one stale init while the frame
    // waits for its own, and one after the handshake; the runtime also closes the ports they carry (Chrome
    // has no close event to see that by). Another message with a port shows the page's listener works.
    const id = await publish(main, `<title>Stale</title><script>
      window.addEventListener("message", (e) => {
        if (e.data && typeof e.data.type === "string") console.log("folio-test-heard:" + e.data.type + ":" + e.ports.length);
      }, true);
      claude.use("permissions").then(async (p) => console.log("folio-test-ready:" + (p === null ? "null" : await p.state("db"))));
    </script>`, { capabilities: JSON.stringify({ db: {} }) });
    const tab = await openTab({ holdInit: true });
    const send = (type: string) => tab.page.evaluate((t) => {
      const init = { artifactId: "x", version: 1, serve: ["permissions", "db"], publish: true };
      const frame = document.querySelector<HTMLIFrameElement>("#folio-frame")!;
      frame.contentWindow!.postMessage({ type: t, nonce: "stale", init }, "*", [new MessageChannel().port2]);
    }, type);
    const heard = () => tab.lines.filter((l) => l.startsWith("folio-test-heard:"));
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("the shell's request for the Init", () => tab.held.length === 1);
      await send("folio:init");
      await release(tab.held[0]!);
      expect(await lineStarting(tab.lines, "folio-test-ready:")).toBe("granted"); // the real channel, not the stale one
      await send("folio:init");
      await send("folio:other");
      await until("the other message", () => heard().length > 0);
      await Bun.sleep(200);
      expect(heard()).toEqual(["folio-test-heard:folio:other:1"]);
    } finally {
      await tab.page.close();
    }
  });

  test("reply to a reloaded frame is dropped", async () => {
    // Both documents' first calls get id 1. The first document's call is answered while the second
    // document's is still held: if the shell sent it down the second document's channel, the second
    // document would read "granted" (db) instead of its own "unavailable" (downloads).
    const id = await publish(main, `<title>Reload</title><script>
      (async () => {
        const p = await claude.use("permissions");
        if (location.hash !== "#second") {
          p.state("db").then((s) => console.log("folio-test-first:" + s));
        } else {
          console.log("folio-test-second:" + await p.state("downloads"));
        }
      })();
    </script>`, { capabilities: JSON.stringify({ db: {} }) });
    const tab = await openTab({ hold: true });
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("the first document's call", () => tab.held.length === 1);
      expect(JSON.parse(tab.held[0]!.postData()!).args).toEqual(["db"]);
      const frame = (await (await tab.page.$("#folio-frame"))!.contentFrame())!;
      await frame.evaluate(() => {
        location.hash = "second";
        location.reload();
      });
      await until("the second document's call", () => tab.held.length === 2);
      expect(JSON.parse(tab.held[1]!.postData()!).args).toEqual(["downloads"]);

      const firstAnswered = tab.page.waitForResponse((res) => res.request() === tab.held[0]);
      await release(tab.held[0]!);
      const first = await firstAnswered;
      expect(await first.json()).toEqual({ value: "granted" }); // the shell had a reply to pass on
      await Bun.sleep(300);
      await release(tab.held[1]!);
      expect(await lineStarting(tab.lines, "folio-test-second:")).toBe("unavailable");
      await Bun.sleep(300);
      expect(tab.lines.filter((l) => l.startsWith("folio-test-first:") || l.startsWith("folio-test-second:"))).toEqual(["folio-test-second:unavailable"]);
      expect(runtimeGets(tab)).toHaveLength(2); // a fresh handshake for the new document
    } finally {
      await tab.page.close();
    }
  });

  test("a document under another view link gets no bridge", async () => {
    // The frame leaves the link the shell gave it for another valid link (v1 of the same artifact).
    const id = await publish(main, `<title>One</title><script>
      claude.use("permissions").then((p) => console.log("folio-test-v1:" + (p === null ? "null" : "served")));
    </script>`);
    const form = new FormData();
    form.set("page", `<title>Two</title><script>
      claude.use("permissions").then((p) => console.log("folio-test-v2:" + (p === null ? "null" : "served")));
    </script>`);
    form.set("base_version", "1");
    expect((await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form })).status).toBe(200);
    const v1 = await viewLink(id, 1);
    const tab = await openTab({ shortHello: true });
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      expect(await lineStarting(tab.lines, "folio-test-v2:")).toBe("served");
      const frame = (await (await tab.page.$("#folio-frame"))!.contentFrame())!;
      await frame.evaluate((href) => {
        location.href = href;
      }, v1);
      expect(await lineStarting(tab.lines, "folio-test-v1:")).toBe("null");
      expect(runtimeGets(tab)).toEqual([`GET /api/artifacts/${id}/runtime?v=2`]);
    } finally {
      await tab.page.close();
    }
  });
});
