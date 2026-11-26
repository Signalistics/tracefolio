// End-to-end: the viewer shell follows the artifact's event stream in real headless Chrome. A view on
// the current version reloads when a new one is published, a view pinned to an older one does not,
// and a viewer whose access is withdrawn while the page is open has the page told, once.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { publishVersion } from "../../src/domain/artifacts";
import { setDoc } from "../../src/domain/db/store";
import { startServer } from "../../src/server";
import { openDb } from "../../src/store/db";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const RELOAD_MS = 3_000; // how soon an open view must show a new version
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

type Tab = { page: Page; lines: string[]; streams: string[] };

// A fresh tab signed in through the gateway (identity on app-origin requests only, as Caddy adds it).
// With `probe`, the frame's runtime is the probe bundle. `onApp` sees each app-origin request first
// and returns true for one it answered or held itself.
async function openTab(
  opts: { as?: Record<string, string>; probe?: boolean; onApp?: (req: HTTPRequest) => boolean } = {},
): Promise<Tab> {
  const page = await browser.newPage();
  const tab: Tab = { page, lines: [], streams: [] };
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    const url = new URL(req.url());
    if (opts.probe && req.url().startsWith(`${main.content}/`) && url.pathname.startsWith("/_runtime/")) {
      void req.respond({ status: 200, contentType: "text/javascript; charset=utf-8", body: probe });
      return;
    }
    const toApp = req.url().startsWith(`${main.app}/`);
    if (toApp && opts.onApp?.(req)) return;
    void req.continue(toApp ? { headers: { ...req.headers(), ...(opts.as ?? GATEWAY) } } : undefined);
  });
  page.on("console", (msg) => tab.lines.push(msg.text()));
  // The server subscribes before it answers, so a stream whose headers arrived hears what follows.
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

const said = (tab: Tab, prefix: string) => tab.lines.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length));

// A page that says which version it is as it loads.
const page = (n: number) => `<title>Live</title><p>v${n}</p><script>console.log("folio-test-page:v${n}")</script>`;

async function republish(id: string, n: number): Promise<void> {
  const form = new FormData();
  form.set("page", page(n));
  form.set("base_version", String(n - 1));
  const res = await fetch(`${main.app}/api/artifacts/${id}/versions`, { method: "POST", headers: GATEWAY, body: form });
  expect(res.status).toBe(200);
}

// Stops Folio, makes `change` to its data while it is down (so no event can carry it), and starts it
// again on the same ports.
async function restartWith(change: (db: Database) => unknown): Promise<void> {
  await main.srv.stop();
  const db = openDb(main.cfg.dataDir);
  try {
    await change(db);
  } finally {
    db.close();
  }
  main.srv = startServer(main.cfg);
}

// The browser reopens the stream on its own once Folio is back (it waits a few seconds between tries).
// "At least" two: a view that catches up on a missed version opens its next stream before a poll can see exactly two.
async function reopened(tab: Tab): Promise<void> {
  try {
    await until("the stream to reopen", () => tab.streams.length >= 2, 30_000);
  } catch (err) {
    throw new Error(`${(err as Error).message}; streams ${JSON.stringify(tab.streams)}; lines ${JSON.stringify(tab.lines.slice(-10))}`);
  }
}

const isStream = (req: HTTPRequest) => new URL(req.url()).pathname.endsWith("/events");
const BAD_GATEWAY = { status: 502, contentType: "text/plain", body: "bad gateway" }; // Caddy, while Folio restarts
const message = (tab: Tab) => tab.page.$eval("#folio-message", (m) => ((m as HTMLElement).hidden ? null : m.querySelector("h1")!.textContent));

const pickerOptions = (tab: Tab) =>
  tab.page.$$eval("#folio-version option", (options) => options.map((o) => (o as HTMLOptionElement).value));
const pickerValue = (tab: Tab) => tab.page.$eval("#folio-version", (s) => (s as HTMLSelectElement).value);

describe("live reload", () => {
  test("open view reloads on new version", async () => {
    const id = await publish(main, page(1));
    const tab = await openTab();
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("v1 in the frame", () => said(tab, "folio-test-page:").includes("v1"));
      const published = Date.now();
      await republish(id, 2);
      await until("v2 in the frame", () => said(tab, "folio-test-page:").includes("v2"), RELOAD_MS);
      expect(Date.now() - published).toBeLessThan(RELOAD_MS);
      expect(await pickerValue(tab)).toBe("2");
      expect(await pickerOptions(tab)).toEqual(["2", "1"]);
      expect(new URL(tab.page.url()).search).toBe("");
    } finally {
      await tab.page.close();
    }
  });

  test("pinned old version does not reload", async () => {
    const id = await publish(main, page(1));
    await republish(id, 2);
    const tab = await openTab();
    try {
      await tab.page.goto(`${main.app}/a/${id}?v=1`);
      await until("v1 in the frame", () => said(tab, "folio-test-page:").includes("v1"));
      await republish(id, 3);
      await until("v3 in the picker", async () => (await pickerOptions(tab)).includes("3"));
      await Bun.sleep(500);
      expect(said(tab, "folio-test-page:")).toEqual(["v1"]);
      expect(await pickerValue(tab)).toBe("1");
      expect(await pickerOptions(tab)).toEqual(["3", "2", "1"]);
    } finally {
      await tab.page.close();
    }
  });
});

describe("when the stream fails", () => {
  test("a stream the gateway fails is reopened", async () => {
    const id = await publish(main, page(1));
    let failures = 2;
    const tab = await openTab({
      onApp: (req) => {
        if (!isStream(req) || failures === 0) return false;
        failures--;
        void req.respond(BAD_GATEWAY);
        return true;
      },
    });
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("the stream to come back", () => tab.streams.includes("200 ?v=1"));
      expect(tab.streams).toEqual(["502 ?v=1", "502 ?v=1", "200 ?v=1"]);
      await republish(id, 2);
      await until("v2 in the frame", () => said(tab, "folio-test-page:").includes("v2"), RELOAD_MS);
    } finally {
      await tab.page.close();
    }
  });

  test("after a restart, a reopened stream refreshes the page's live data, once, and nothing unchanged", async () => {
    // Folio stops; while it is down a document is written (no event can carry it); it starts again on
    // the same ports, and the browser reopens the stream.
    const id = await publish(main, `<title>Resync</title><script>
      claude.use("db").then((db) => {
        db.collection("tasks").onSnapshot((s) => console.log("folio-test-tasks:" + s.size));
        db.doc("other/one").onSnapshot((s) => console.log("folio-test-other:" + s.exists));
      });
    </script>`, { capabilities: JSON.stringify({ db: {} }) });
    const tab = await openTab();
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("both first snapshots", () => said(tab, "folio-test-tasks:").length === 1 && said(tab, "folio-test-other:").length === 1);
      await until("the stream", () => tab.streams.length === 1);
      await restartWith((db) => setDoc(db, id, "tasks/t1", { done: false }, "bob"));
      await reopened(tab);
      await until("the missed write", () => said(tab, "folio-test-tasks:").length === 2);
      await Bun.sleep(500);
      expect(said(tab, "folio-test-tasks:")).toEqual(["0", "1"]);
      expect(said(tab, "folio-test-other:")).toEqual(["false"]);
    } finally {
      await tab.page.close();
    }
  });

  test("after a restart, a reopened stream re-checks the version: a view on the current one moves to a version it missed", async () => {
    const id = await publish(main, page(1));
    const tab = await openTab();
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("v1 and its stream", () => said(tab, "folio-test-page:").includes("v1") && tab.streams.length === 1);
      await restartWith((db) => publishVersion(db, main.cfg, id, { author: "bob", baseVersion: 1, page: new TextEncoder().encode(page(2)), files: [] }));
      await reopened(tab);
      await until("v2 in the frame", () => said(tab, "folio-test-page:").includes("v2"), RELOAD_MS);
    } finally {
      await tab.page.close();
    }
  });

  test("a failed stream on a view that lost access takes the frame down and stops", async () => {
    const id = await publish(main, page(1));
    const grant = (grants: unknown[]) => fetch(`${main.app}/api/artifacts/${id}/grants`, {
      method: "PUT", headers: { ...GATEWAY, "Content-Type": "application/json" }, body: JSON.stringify({ grants }),
    });
    expect((await grant([{ principal: "user:alice", level: "view" }])).status).toBe(200);
    const held: HTTPRequest[] = [];
    const tab = await openTab({
      as: ALICE,
      onApp: (req) => {
        if (!isStream(req)) return false;
        if (held.length === 0) held.push(req); // the first stream waits, so the revoke never reaches it
        else void req.respond(BAD_GATEWAY);
        return true;
      },
    });
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("v1 in the frame", () => said(tab, "folio-test-page:").includes("v1"));
      await until("the stream request", () => held.length === 1);
      expect((await grant([])).status).toBe(200);
      await held[0]!.respond(BAD_GATEWAY);
      await until("the view to close", async () => (await message(tab)) === "Not found");
      const tries = tab.streams.length;
      await Bun.sleep(2_500); // past the first retry
      expect(tab.streams.length).toBe(tries);
    } finally {
      await tab.page.close();
    }
  });
});

describe("races", () => {
  test("a version picked while a new one lands stays picked", async () => {
    // The pick's view link is held while v3 is published, so the shell hears of v3 mid-pick.
    const id = await publish(main, page(1));
    await republish(id, 2);
    let holding = false;
    const mints: HTTPRequest[] = [];
    const tab = await openTab({
      onApp: (req) => {
        if (!holding || !new URL(req.url()).pathname.endsWith("/view-token")) return false;
        mints.push(req);
        return true;
      },
    });
    const release = (req: HTTPRequest) => req.continue({ headers: { ...req.headers(), ...GATEWAY } });
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("v2 in the frame", () => said(tab, "folio-test-page:").includes("v2"));
      holding = true;
      await tab.page.select("#folio-version", "1");
      await until("the pick's view link", () => mints.length === 1);
      await republish(id, 3);
      await until("v3 in the picker", async () => (await pickerOptions(tab)).includes("3"));
      await Bun.sleep(300);
      holding = false;
      for (const req of mints) await release(req);
      await until("v1 in the frame", () => said(tab, "folio-test-page:").includes("v1"));
      await Bun.sleep(500);
      expect(mints).toHaveLength(1); // no reload to v3 was asked for
      expect(said(tab, "folio-test-page:")).toEqual(["v2", "v1"]);
      expect(await pickerValue(tab)).toBe("1");
    } finally {
      await tab.page.close();
    }
  });
});

describe("revoke", () => {
  test("revoked after grant removed", async () => {
    // Two listeners, each telling what it heard; after the news, a call through the bridge rejects.
    const id = await publish(main, `<title>Revoke</title><script>
      for (const name of ["first", "second"]) {
        window.__folioOnRevoked((e) => {
          console.log("folio-test-heard:" + name + ":" + JSON.stringify(e));
          if (name === "second") {
            claude.use("permissions").then((p) => p.state("db")).then(
              (s) => console.log("folio-test-after:resolved " + s), (err) => console.log("folio-test-after:" + err.code));
          }
        });
      }
      claude.use("permissions").then((p) => console.log("folio-test-ready:" + (p === null ? "null" : "served")));
    </script>`);
    const grant = (grants: unknown[]) => fetch(`${main.app}/api/artifacts/${id}/grants`, {
      method: "PUT", headers: { ...GATEWAY, "Content-Type": "application/json" }, body: JSON.stringify({ grants }),
    });
    expect((await grant([{ principal: "user:alice", level: "view" }])).status).toBe(200);
    const tab = await openTab({ as: ALICE, probe: true });
    try {
      await tab.page.goto(`${main.app}/a/${id}`);
      await until("the page's handshake", () => said(tab, "folio-test-ready:").length === 1);
      expect(said(tab, "folio-test-ready:")).toEqual(["served"]);
      await until("the stream", () => tab.streams.length === 1);
      expect(tab.streams).toEqual(["200 ?v=1"]);
      expect((await grant([])).status).toBe(200);
      await until("the call after the revoke", () => said(tab, "folio-test-after:").length === 1);
      await Bun.sleep(500);
      expect(said(tab, "folio-test-heard:")).toEqual([
        'first:{"code":"revoked","message":"this view\'s access was withdrawn"}',
        'second:{"code":"revoked","message":"this view\'s access was withdrawn"}',
      ]);
      expect(said(tab, "folio-test-after:")).toEqual(["revoked"]);
    } finally {
      await tab.page.close();
    }
  });
});
