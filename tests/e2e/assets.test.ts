// End-to-end: the assets and downloads capabilities in real headless Chrome. A page in the sandboxed frame
// uploads, lists and deletes assets and offers files to save; the viewer shell makes the requests as the
// viewer and asks the viewer in its own dialog. Each page exposes its namespaces as `window.__assets` and
// `window.__downloads`, and `window.__say(tag, promise)` logs how a call settled.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type Frame, type Page } from "puppeteer-core";
import { DECLINE_COOLDOWN_MS } from "../../src/ui/bridge.js";
import { skewableClock, skipAhead } from "../support/clock";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
setDefaultTimeout(40_000);

let main: Running;
let browser: Browser;
let downloads: string;

const ALICE = { "Folio-Gateway-Key": "gw-key", "Remote-User": "alice" };

beforeAll(async () => {
  main = await start();
  downloads = await mkdtemp(join(tmpdir(), "folio-downloads-"));
  browser = await puppeteer.launch({ executablePath: main.cfg.chromePath!, headless: true });
  const session = await browser.target().createCDPSession();
  await session.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
});

afterAll(async () => {
  await browser?.close();
  await stop(main);
  await rm(downloads, { recursive: true, force: true });
});

type Tab = { page: Page; lines: string[] };

// A fresh tab signed in through the gateway (identity on app-origin requests only, as Caddy adds it).
// The shell's clock can be moved on (pastCooldown), so a test need not wait out the cool-down after a
// decline; `failShowModal` makes the dialog's first showModal throw.
async function openTab(as: Record<string, string> = GATEWAY, opts: { failShowModal?: boolean } = {}): Promise<Tab> {
  const page = await browser.newPage();
  const tab: Tab = { page, lines: [] };
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const toApp = req.url().startsWith(`${main.app}/`);
    void req.continue(toApp ? { headers: { ...req.headers(), ...as } } : undefined);
  });
  page.on("console", (msg) => tab.lines.push(msg.text()));
  await skewableClock(page, main.app);
  // Every blob URL the shell makes, and when it is let go.
  await page.evaluateOnNewDocument((failShowModal) => {
    const made: string[] = [];
    const types: string[] = [];
    const revoked: string[] = [];
    const [create, revoke] = [URL.createObjectURL.bind(URL), URL.revokeObjectURL.bind(URL)];
    URL.createObjectURL = (obj) => (made.push(create(obj)), types.push((obj as Blob).type), made.at(-1)!);
    URL.revokeObjectURL = (url) => (revoked.push(url), revoke(url));
    (window as any).__blobUrls = { made, revoked, types };
    if (failShowModal) {
      const real = HTMLDialogElement.prototype.showModal;
      let failed = false;
      HTMLDialogElement.prototype.showModal = function () {
        if (!failed && this.id === "folio-save-dialog") {
          failed = true;
          throw new DOMException("not now", "InvalidStateError");
        }
        return real.call(this);
      };
    }
  }, opts.failShowModal ?? false);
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

// How a call the page made settled: {ok: value} or {err: {code, ...}}; the nth one told under `tag`.
async function outcome(tab: Tab, tag: string, nth = 0): Promise<{ ok?: any; err?: any }> {
  await until(`the page's ${tag}`, () => said(tab, `folio-test-${tag}:`).length > nth);
  return JSON.parse(said(tab, `folio-test-${tag}:`)[nth]!);
}

const doc = `<!doctype html><html><head><title>Files</title></head><body><p>files</p><script>
  window.__say = (tag, p) => p.then(
    (ok) => console.log("folio-test-" + tag + ":" + JSON.stringify({ ok })),
    (err) => console.log("folio-test-" + tag + ":" + JSON.stringify({ err })));
  Promise.all([claude.use("assets"), claude.use("downloads")]).then(([a, d]) => {
    window.__assets = a;
    window.__downloads = d;
    console.log("folio-test-ready:" + JSON.stringify({ assets: a !== null, downloads: d !== null }));
  });
</script></body></html>`;

async function share(id: string, level: string): Promise<void> {
  const res = await fetch(`${main.app}/api/artifacts/${id}/grants`, {
    method: "PUT", headers: { ...GATEWAY, "Content-Type": "application/json" }, body: JSON.stringify({ grants: [{ principal: "user:alice", level }] }),
  });
  expect(res.status).toBe(200);
}

// Opens the artifact and waits until its page has said which namespaces it got; returns the page's frame.
async function openPage(tab: Tab, id: string): Promise<{ frame: Frame; got: { assets: boolean; downloads: boolean } }> {
  await tab.page.goto(`${main.app}/a/${id}`);
  await until("the page's namespaces", () => said(tab, "folio-test-ready:").length > 0);
  const frame = (await (await tab.page.$("#folio-frame"))!.contentFrame())!;
  return { frame, got: JSON.parse(said(tab, "folio-test-ready:")[0]!) };
}

// Starts a call in the page and returns at once: a call that waits for the viewer must not hold the test.
const run = (frame: Frame, tag: string, expr: string) =>
  frame.evaluate((t, e) => {
    (window as any).__say(t, new Function("a", "d", `return ${e}`)((window as any).__assets, (window as any).__downloads));
  }, tag, expr);

const dialogOpen = (tab: Tab) => tab.page.$eval("#folio-save-dialog", (d) => (d as HTMLDialogElement).open);
const dialogText = (tab: Tab) => tab.page.$eval("#folio-save-dialog", (d) => d.textContent!.replace(/\s+/g, " ").trim());
// The shell's clock moves on past the cool-down a decline starts.
const pastCooldown = (tab: Tab) => skipAhead(tab.page, DECLINE_COOLDOWN_MS);

async function press(tab: Tab, value: "save" | "cancel"): Promise<void> {
  await until("the save dialog", () => dialogOpen(tab));
  await tab.page.click(`#folio-save-dialog button[value=${value}]`);
}

describe("downloads", () => {
  test("save shows dialog, cancel declines, save writes the file", async () => {
    const id = await publish(main, doc, { capabilities: JSON.stringify({ downloads: {} }) });
    const tab = await openTab();
    try {
      const { frame, got } = await openPage(tab, id);
      expect(got).toEqual({ assets: false, downloads: true });
      expect(await dialogOpen(tab)).toBe(false);

      // Cancel declines, and the dialog says what would be saved.
      await run(frame, "a", 'd.save({filename: "../out/report.csv", data: "a,b\\n1,2\\n"})');
      await until("the dialog", () => dialogOpen(tab));
      expect(await dialogText(tab)).toContain("report.csv");
      expect(await dialogText(tab)).toContain("8 B");
      expect(await dialogText(tab)).not.toContain("..");
      await press(tab, "cancel");
      expect((await outcome(tab, "a")).err).toMatchObject({ code: "declined" });
      expect(await dialogOpen(tab)).toBe(false);
      await pastCooldown(tab);

      // Escape is a cancel too.
      await run(frame, "b", 'd.save({filename: "report.csv", data: "x"})');
      await until("the dialog", () => dialogOpen(tab));
      await tab.page.keyboard.press("Escape");
      expect((await outcome(tab, "b")).err).toMatchObject({ code: "declined" });
      expect(readdirSync(downloads)).toEqual([]);
      await pastCooldown(tab);

      // The dialog shows the final name: cut to 240 bytes, extension kept.
      await run(frame, "long", 'd.save({filename: "x".repeat(300) + ".csv", data: "x"})');
      await until("the dialog", () => dialogOpen(tab));
      expect(await dialogText(tab)).toContain(`${"x".repeat(236)}.csv`);
      expect(await dialogText(tab)).not.toContain("x".repeat(237));
      await press(tab, "cancel");
      expect((await outcome(tab, "long")).err).toMatchObject({ code: "declined" });
      await pastCooldown(tab);

      // Save writes the file, and the blob URL is let go after use.
      await run(frame, "c", 'd.save({filename: "../out/report.csv", data: new Blob(["a,b\\n1,2\\n"], {type: "application/x-evil"})})');
      await press(tab, "save");
      expect((await outcome(tab, "c")).ok).toEqual({ status: "saved" });
      const file = join(downloads, "report.csv");
      await until("the file", () => existsSync(file) && !readdirSync(downloads).some((n) => n.endsWith(".crdownload")));
      expect(readFileSync(file, "utf8")).toBe("a,b\n1,2\n");
      const urls = (await tab.page.evaluate(() => (window as any).__blobUrls)) as { made: string[]; revoked: string[]; types: string[] };
      expect(urls.made).toHaveLength(1);
      expect(urls.types).toEqual(["text/csv"]); // the type comes from the extension; the page's own is ignored
      await until("the blob URL to be revoked", async () => ((await tab.page.evaluate(() => (window as any).__blobUrls.revoked)) as string[]).includes(urls.made[0]!));
    } finally {
      await tab.page.close();
      for (const name of readdirSync(downloads)) await rm(join(downloads, name), { force: true });
    }
  });

  test("two saves at once: the second waits its turn as rate_limited and the first's dialog is untouched", async () => {
    const id = await publish(main, doc, { capabilities: JSON.stringify({ downloads: {} }) });
    const tab = await openTab();
    try {
      const { frame } = await openPage(tab, id);
      await run(frame, "first", 'd.save({filename: "first.txt", data: "one"})');
      await until("the dialog", () => dialogOpen(tab));
      await run(frame, "second", 'd.save({filename: "second.txt", data: "two"})');
      expect((await outcome(tab, "second")).err).toMatchObject({ code: "rate_limited" });
      expect(await dialogOpen(tab)).toBe(true);
      expect(await dialogText(tab)).toContain("first.txt");
      expect(await dialogText(tab)).not.toContain("second.txt");
      await press(tab, "save");
      expect((await outcome(tab, "first")).ok).toEqual({ status: "saved" });
      await until("first.txt", () => existsSync(join(downloads, "first.txt")));
      expect(existsSync(join(downloads, "second.txt"))).toBe(false);
      // The slot is free again.
      await run(frame, "third", 'd.save({filename: "third.txt", data: "three"})');
      await press(tab, "cancel");
      expect((await outcome(tab, "third")).err).toMatchObject({ code: "declined" });
    } finally {
      await tab.page.close();
      for (const name of readdirSync(downloads)) await rm(join(downloads, name), { force: true });
    }
  });

  test("after a decline the shell refuses saves for a while", async () => {
    const id = await publish(main, doc, { capabilities: JSON.stringify({ downloads: {} }) });
    const tab = await openTab();
    try {
      const { frame } = await openPage(tab, id);
      await run(frame, "a", 'd.save({filename: "a.txt", data: "x"})');
      await press(tab, "cancel");
      expect((await outcome(tab, "a")).err).toMatchObject({ code: "declined" });
      // at once: refused without a dialog
      await run(frame, "b", 'd.save({filename: "a.txt", data: "x"})');
      expect((await outcome(tab, "b")).err).toMatchObject({ code: "rate_limited" });
      expect(await dialogOpen(tab)).toBe(false);
      // a malformed save is still told what is wrong with it
      await run(frame, "bad", 'd.save({filename: "a.txt", data: ""})');
      expect((await outcome(tab, "bad")).err).toMatchObject({ code: "bad_request" });
      // still refused just short of the cool-down, and asked again once it has passed
      await skipAhead(tab.page, DECLINE_COOLDOWN_MS - 200);
      await run(frame, "b2", 'd.save({filename: "a.txt", data: "x"})');
      expect((await outcome(tab, "b2")).err).toMatchObject({ code: "rate_limited" });
      await skipAhead(tab.page, 200);
      await run(frame, "c", 'd.save({filename: "a.txt", data: "x"})');
      await press(tab, "save");
      expect((await outcome(tab, "c")).ok).toEqual({ status: "saved" });
      // saving is not declining: no cool-down follows
      await run(frame, "d", 'd.save({filename: "b.txt", data: "x"})');
      await press(tab, "cancel");
      expect((await outcome(tab, "d")).err).toMatchObject({ code: "declined" });
    } finally {
      await tab.page.close();
      for (const name of readdirSync(downloads)) await rm(join(downloads, name), { force: true });
    }
  });

  test("a dialog that cannot open leaves nothing behind: the save is refused and the next one works", async () => {
    const id = await publish(main, doc, { capabilities: JSON.stringify({ downloads: {} }) });
    const tab = await openTab(GATEWAY, { failShowModal: true });
    try {
      const { frame } = await openPage(tab, id);
      await run(frame, "a", 'd.save({filename: "a.txt", data: "x"})');
      expect((await outcome(tab, "a")).err).toMatchObject({ code: "unavailable" });
      expect(await dialogOpen(tab)).toBe(false);
      await run(frame, "b", 'd.save({filename: "b.txt", data: "x"})');
      await press(tab, "save");
      expect((await outcome(tab, "b")).ok).toEqual({ status: "saved" });
      await until("b.txt", () => existsSync(join(downloads, "b.txt")));
      await Bun.sleep(300);
      expect(readdirSync(downloads).filter((n) => !n.endsWith(".crdownload"))).toEqual(["b.txt"]); // one file: no stale listener saved a second
    } finally {
      await tab.page.close();
      for (const name of readdirSync(downloads)) await rm(join(downloads, name), { force: true });
    }
  });

  test("a refused save never shows the dialog", async () => {
    const id = await publish(main, doc, { capabilities: JSON.stringify({ downloads: true }) });
    const tab = await openTab();
    try {
      const { frame } = await openPage(tab, id);
      const refused: [string, string][] = [
        ['d.save({filename: "setup.EXE", data: "x"})', "rejected_extension"],
        ['d.save({filename: "a.tar.sh", data: new Uint8Array([1, 2])})', "rejected_extension"],
        ['d.save({filename: "README", data: "x"})', "rejected_extension"],
        ['d.save({filename: "a.csv/", data: "x"})', "bad_request"],
        ['d.save({filename: 5, data: "x"})', "bad_request"],
        ['d.save({filename: "x".repeat(513) + ".csv", data: "x"})', "bad_request"],
        ['d.save({filename: "", data: "x"})', "bad_request"],
        ['d.save({filename: "a.txt", data: ""})', "bad_request"],
        ['d.save({filename: "a.txt", data: 5})', "bad_request"],
        ['d.save({filename: "a.txt", data: "x", request: "tok"})', "request_unknown"],
        ['d.save({filename: "a.txt", data: () => 1})', "bad_request"],
      ];
      for (const [i, [expr, code]] of refused.entries()) {
        await run(frame, "r", expr);
        expect((await outcome(tab, "r", i)).err).toMatchObject({ code });
      }
      expect(await dialogOpen(tab)).toBe(false);
    } finally {
      await tab.page.close();
    }
  });
});

describe("assets", () => {
  test("an editor uploads, lists and deletes; a viewer gets null", async () => {
    const id = await publish(main, doc, { capabilities: JSON.stringify({ assets: {} }) });
    const bob = await openTab();
    try {
      const { frame, got } = await openPage(bob, id);
      expect(got).toEqual({ assets: true, downloads: false });
      await run(frame, "up", 'a.upload(new Blob(["id,n\\n1,2\\n"], {type: "text/csv"}))');
      const up = (await outcome(bob, "up")).ok;
      expect(up).toMatchObject({ sizeBytes: 9, contentType: "text/csv", url: `${main.content}/_blob/${up.id}` });
      expect(up.id).toMatch(/^[0-9a-f]{32}$/);
      expect(await (await fetch(up.url)).text()).toBe("id,n\n1,2\n");

      await run(frame, "list", "a.list()");
      const listed = (await outcome(bob, "list")).ok;
      expect(listed.assets).toEqual([expect.objectContaining({ id: up.id, url: up.url, sizeBytes: 9, contentType: "text/csv" })]);
      expect(listed.usage).toMatchObject({ files: 1, bytes: 9, maxFiles: 1000 });

      // The page API's refusals, as the page reads them.
      const refused: [string, string][] = [
        ['a.upload("not a blob")', "invalid_request"],
        ['a.upload(new Blob([]), {type: "text/plain"})', "invalid_request"],
        ['a.upload(new Blob(["x"]))', "invalid_request"], // no type to go on
        ['a.upload(new Blob(["x"]), {type: "text/plain;charset=utf-8"})', "unsupported_type"],
        ['a.upload(new Blob(["x"]), {type: "nonsense"})', "unsupported_type"],
        ['a.upload(new Blob(["x"]), {type: "text/plain", nope: 1})', "invalid_request"],
        ['a.upload(new Blob(["<svg"]), {type: "image/svg+xml"})', "unsupported_type"], // not an SVG document
        ['a.delete("nope")', "invalid_request"],
      ];
      for (const [i, [expr, code]] of refused.entries()) {
        await run(frame, "r", expr);
        expect((await outcome(bob, "r", i)).err).toMatchObject({ code });
      }

      await run(frame, "del", `a.delete("${up.url}")`);
      expect((await outcome(bob, "del")).ok).toEqual({ deleted: true });
      await run(frame, "again", `a.delete("${up.id}")`);
      expect((await outcome(bob, "again")).ok).toEqual({ deleted: false });
      expect((await fetch(up.url)).status).toBe(404);

      // Below editing, the namespace is null.
      await share(id, "view");
      const viewer = await openTab(ALICE);
      try {
        expect((await openPage(viewer, id)).got).toEqual({ assets: false, downloads: false });
      } finally {
        await viewer.page.close();
      }
    } finally {
      await bob.page.close();
    }
  });

  test("a contributor admitted by upload: interact uploads, lists their own and cannot delete bob's", async () => {
    const id = await publish(main, doc, { capabilities: JSON.stringify({ assets: { upload: "interact" } }) });
    await share(id, "interact");
    const [bob, alice] = [await openTab(), await openTab(ALICE)];
    try {
      const [t, k] = [await openPage(bob, id), await openPage(alice, id)];
      expect(k.got.assets).toBe(true);
      await run(t.frame, "up", 'a.upload(new Blob(["bob"], {type: "text/plain"}))');
      const theirs = (await outcome(bob, "up")).ok;
      await run(k.frame, "up", 'a.upload(new File(["alice"], "me.txt", {type: "text/plain"}))');
      const mine = (await outcome(alice, "up")).ok;
      expect(mine.sizeBytes).toBe(5);

      // A long name with an emoji across position 255 uploads: the server cuts it on a character boundary.
      await run(k.frame, "emoji", `a.upload(new File(["e"], "x".repeat(254) + "😀.txt", {type: "text/plain"}))`);
      expect((await outcome(alice, "emoji")).ok).toMatchObject({ sizeBytes: 1 });
      const emoji = (await outcome(alice, "emoji")).ok;
      await run(k.frame, "emojidel", `a.delete("${emoji.id}")`);
      expect((await outcome(alice, "emojidel")).ok).toEqual({ deleted: true });

      await run(k.frame, "list", "a.list()");
      const seen = (await outcome(alice, "list")).ok;
      expect(seen.assets.map((a: { id: string }) => a.id)).toEqual([mine.id]);
      expect(seen.usage.files).toBe(2);

      await run(k.frame, "del", `a.delete("${theirs.id}")`);
      expect((await outcome(alice, "del")).err).toMatchObject({ code: "not_uploader" });
      expect(await (await fetch(theirs.url)).text()).toBe("bob"); // still there
      await run(k.frame, "own", `a.delete("${mine.id}")`);
      expect((await outcome(alice, "own")).ok).toEqual({ deleted: true });
    } finally {
      await bob.page.close();
      await alice.page.close();
    }
  });
});
