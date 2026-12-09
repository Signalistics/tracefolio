// End-to-end: updates in real headless Chrome, against a fake release server (FOLIO_UPDATE_URL). An
// admin sees the gallery's notice (What's new, Update, Dismiss), and the account page's Updates
// section: versions, last check, Check now, the weekly switch, the release notes as text, and Update
// with a second confirm in the page. A member sees neither. The install itself is never driven: this
// checkout is a real git clone, so the browser's POST /api/updates/apply is answered by the test.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { checkNow, clearInstalledVersion, currentVersion, parseVersion, recordUpdate, updateStatus } from "../../src/domain/updates";
import { start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(30_000);

// Versions relative to the one this checkout runs, so the tests hold whatever package.json says.
const CURRENT = currentVersion();
const [major] = parseVersion(CURRENT);
const LATEST = `${major + 1}.0.0`;
const LATER = `${major + 1}.0.1`;
const LATEST_YET = `${major + 1}.0.2`;
const NOTES = "Faster pages.\n<script>window.__notesRan = true</script>";

let tag = `v${LATEST}`;
const releaseServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => Response.json({
    tag_name: tag, html_url: `http://127.0.0.1:9/releases/${tag}`, published_at: "2026-11-20T00:00:00Z", body: NOTES,
  }),
});

let r: Running;
let browser: Browser;

beforeAll(async () => {
  r = await start({ FOLIO_AUTH: "builtin", FOLIO_UPDATE_URL: `http://127.0.0.1:${releaseServer.port}/releases/latest` });
  createAccount(r.srv.db, { name: "alice", role: "admin" });
  await setPassword(r.srv.db, "alice", PASSWORD);
  createAccount(r.srv.db, { name: "bob", role: "member" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  // The server checks at start; wait for it, so a later check here is never overwritten by it.
  const deadline = Date.now() + WAIT_MS;
  while (updateStatus(r.srv.db, null).lastCheckedAt === null && Date.now() < deadline) await Bun.sleep(20);
  expect(updateStatus(r.srv.db, null).latest?.version).toBe(LATEST);
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
  releaseServer.stop(true);
});

// Every window.alert/confirm/prompt a page opened: the pages ask in the page itself, so it stays empty.
const dialogs: string[] = [];

// Opens `path` signed out, signs in on the page it is sent to, and lands back on `path`.
async function signedInAt(name: string, path: string): Promise<Page> {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  page.on("dialog", (d) => {
    dialogs.push(d.type());
    void d.dismiss();
  });
  await page.goto(`${r.app}${path}`);
  await page.type("#folio-name", name);
  await page.type("#folio-password", PASSWORD);
  await Promise.all([page.waitForNavigation({ timeout: WAIT_MS }), page.click("#folio-signin button[type=submit]")]);
  expect(new URL(page.url()).pathname).toBe(path);
  return page;
}

const visible = (page: Page, selector: string) => page.waitForSelector(`${selector}:not([hidden])`, { timeout: WAIT_MS });
const textOf = (page: Page, selector: string) => page.$eval(selector, (e) => e.textContent ?? "");
const isHidden = (page: Page, selector: string) => page.$eval(selector, (e) => (e as HTMLElement).hidden);
const timeOf = (page: Page, selector: string) => page.$eval(selector, (e) => e.querySelector("time")?.dateTime ?? "");
const accountLoaded = (page: Page) => page.waitForFunction(() => document.getElementById("folio-account-status")?.hidden, { timeout: WAIT_MS });

describe("the gallery notice", () => {
  test("an admin sees it, with What's new and Update; Dismiss hides it until a newer release", async () => {
    const page = await signedInAt("alice", "/");
    try {
      await visible(page, "#folio-update-notice");
      expect(await textOf(page, "#folio-update-text")).toBe(`TraceFolio ${LATEST} is available (this install runs ${CURRENT})`);
      expect(await page.$eval("#folio-update-notes", (e) => (e as HTMLAnchorElement).href)).toBe(`http://127.0.0.1:9/releases/v${LATEST}`);

      await Promise.all([page.waitForNavigation({ timeout: WAIT_MS }), page.click("#folio-update-go")]);
      const url = new URL(page.url());
      expect(url.pathname).toBe("/account");
      expect(url.hash).toBe("#folio-updates");
      await visible(page, "#folio-updates");

      await page.goto(`${r.app}/`);
      await visible(page, "#folio-update-notice");
      const dismissed = page.waitForResponse((res) => res.url().endsWith("/api/updates/dismiss"), { timeout: WAIT_MS });
      await page.click("#folio-update-dismiss");
      expect((await dismissed).status()).toBe(200);
      expect(await isHidden(page, "#folio-update-notice")).toBe(true);

      await page.reload();
      await page.waitForFunction(() => document.getElementById("folio-signout")?.hidden === false, { timeout: WAIT_MS });
      expect(await isHidden(page, "#folio-update-notice")).toBe(true);

      tag = `v${LATER}`;
      await checkNow(r.srv.db, r.cfg);
      await page.reload();
      await visible(page, "#folio-update-notice");
      expect(await textOf(page, "#folio-update-text")).toBe(`TraceFolio ${LATER} is available (this install runs ${CURRENT})`);
    } finally {
      await page.browserContext().close();
    }
  });

  test("a member sees no notice and no Updates section", async () => {
    const page = await signedInAt("bob", "/");
    try {
      await page.waitForFunction(() => document.getElementById("folio-signout")?.hidden === false, { timeout: WAIT_MS });
      expect(await isHidden(page, "#folio-update-notice")).toBe(true);
      await page.goto(`${r.app}/account`);
      await accountLoaded(page);
      expect(await isHidden(page, "#folio-updates")).toBe(true);
    } finally {
      await page.browserContext().close();
    }
  });
});

describe("the account page's Updates section", () => {
  test("shows the versions, the last check, the notes as text; Check now and the weekly switch work", async () => {
    const page = await signedInAt("alice", "/account");
    try {
      await page.waitForSelector("#folio-tab-system:not([hidden])", { timeout: WAIT_MS });
      expect(await isHidden(page, "#folio-system-panes")).toBe(true);
      await page.click("#folio-tab-system");
      await visible(page, "#folio-system-panes");
      await visible(page, "#folio-updates");
      const latest = updateStatus(r.srv.db, null).latest!.version;
      expect(await textOf(page, "#folio-updates-current")).toBe(CURRENT);
      expect(await textOf(page, "#folio-updates-latest")).toContain(latest);
      expect(await textOf(page, "#folio-updates-notes")).toBe(NOTES);
      expect(await page.evaluate(() => (window as { __notesRan?: boolean }).__notesRan)).toBeUndefined();

      const before = await timeOf(page, "#folio-updates-checked");
      expect(before).not.toBe("");
      await Bun.sleep(5); // a later millisecond
      const checked = page.waitForResponse((res) => res.url().endsWith("/api/updates/check"), { timeout: WAIT_MS });
      await page.click("#folio-updates-check");
      expect((await checked).status()).toBe(200);
      await page.waitForFunction(
        (was) => document.querySelector("#folio-updates-checked time")?.getAttribute("datetime") !== was, { timeout: WAIT_MS }, before,
      );

      expect(await page.$eval("#folio-updates-weekly", (e) => (e as HTMLInputElement).checked)).toBe(true);
      const saved = page.waitForResponse((res) => res.url().endsWith("/api/updates/settings"), { timeout: WAIT_MS });
      await page.click("#folio-updates-weekly");
      expect((await saved).status()).toBe(200);
      await page.reload();
      await visible(page, "#folio-updates");
      expect(await page.$eval("#folio-updates-weekly", (e) => (e as HTMLInputElement).checked)).toBe(false);
      expect(updateStatus(r.srv.db, null).checksEnabled).toBe(false);
    } finally {
      await page.browserContext().close();
    }
  });

  test("Update asks again in the page, then shows the result or the refusal; the real install never runs", async () => {
    const page = await signedInAt("alice", "/account");
    const latest = updateStatus(r.srv.db, null).latest!.version;
    const answers = [
      { status: 200, body: { from: CURRENT, to: latest, backup: "/srv/folio/backups/folio-x.db", restarting: true } },
      { status: 400, body: { error: { code: "local_changes", message: "/srv/folio has changes to tracked files (see git status)" } } },
    ];
    const asked: unknown[] = [];
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/updates/apply") {
        asked.push(JSON.parse(req.postData() ?? "null"));
        const answer = answers.shift()!;
        void req.respond({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
        return;
      }
      void req.continue();
    });
    try {
      await page.goto(`${r.app}/account#system`);
      await visible(page, "#folio-system-panes");
      await visible(page, "#folio-updates-apply");
      expect(await textOf(page, "#folio-updates-apply")).toContain(latest);
      await page.click("#folio-updates-apply");
      await visible(page, "#folio-updates-confirm");
      expect(asked).toEqual([]); // nothing is sent before the second, explicit confirm
      await page.click("#folio-updates-confirm-go");
      await visible(page, "#folio-updates-result");
      expect(asked).toEqual([{ version: latest }]);
      const result = await textOf(page, "#folio-updates-result");
      expect(result).toContain(`Updated from ${CURRENT} to ${latest}`);
      expect(result).toContain("restarting");

      // Cancel sends nothing.
      await page.reload();
      await visible(page, "#folio-updates-apply");
      await page.click("#folio-updates-apply");
      await visible(page, "#folio-updates-confirm");
      await page.click("#folio-updates-confirm-cancel");
      expect(await isHidden(page, "#folio-updates-confirm")).toBe(true);
      expect(asked.length).toBe(1);

      await page.click("#folio-updates-apply");
      await page.click("#folio-updates-confirm-go");
      await visible(page, "#folio-updates-error");
      expect(await textOf(page, "#folio-updates-error")).toContain("has changes to tracked files");
      expect(asked.length).toBe(2);
      expect(answers).toEqual([]);
      expect(dialogs).toEqual([]);
    } finally {
      await page.browserContext().close();
    }
    // The route itself was never reached: no install recorded, no database copy, no lock.
    expect(updateStatus(r.srv.db, null).lastUpdate).toBeNull();
    expect(existsSync(join(r.dir, "backups"))).toBe(false);
    expect(existsSync(join(r.dir, "update.lock"))).toBe(false);
  });

  // Last: these record installs, which the test above checks have not happened.
  test("installed, waiting for a restart: no notice, no Update button, and it says to restart", async () => {
    const latest = updateStatus(r.srv.db, null).latest!.version;
    recordUpdate(r.srv.db, { from: CURRENT, to: latest, at: new Date(), error: null });
    const page = await signedInAt("alice", "/account");
    try {
      await page.waitForSelector("#folio-tab-system:not([hidden])", { timeout: WAIT_MS });
      await page.click("#folio-tab-system");
      await visible(page, "#folio-updates");
      expect(await textOf(page, "#folio-updates-state")).toBe(`TraceFolio ${latest} is installed. Restart TraceFolio to finish.`);
      expect(await isHidden(page, "#folio-updates-apply")).toBe(true);
      await page.goto(`${r.app}/`);
      await page.waitForFunction(() => document.getElementById("folio-signout")?.hidden === false, { timeout: WAIT_MS });
      expect(await isHidden(page, "#folio-update-notice")).toBe(true);
    } finally {
      await page.browserContext().close();
    }
  });

  test("a later install fails before the restart: the first still waits for it, and the later release is offered", async () => {
    const installed = updateStatus(r.srv.db, null).installedVersion!;
    tag = `v${LATEST_YET}`;
    await checkNow(r.srv.db, r.cfg);
    recordUpdate(r.srv.db, { from: installed, to: LATEST_YET, at: new Date(), error: "bun install --frozen-lockfile failed" });
    const page = await signedInAt("alice", "/account");
    try {
      await page.waitForSelector("#folio-tab-system:not([hidden])", { timeout: WAIT_MS });
      await page.click("#folio-tab-system");
      await visible(page, "#folio-updates");
      expect(await textOf(page, "#folio-updates-state")).toBe(
        `TraceFolio ${installed} is installed. Restart TraceFolio to finish. ` +
        `The update to ${LATEST_YET} failed: bun install --frozen-lockfile failed TraceFolio ${LATEST_YET} is available.`,
      );
      expect(await textOf(page, "#folio-updates-apply")).toBe(`Update to ${LATEST_YET}`);
    } finally {
      await page.browserContext().close();
    }
  });

  test("a failed install no longer shows once the running version has caught up with it", async () => {
    // As after updating by hand to the release whose install failed and restarting: the failure names
    // the version now running.
    clearInstalledVersion(r.srv.db);
    tag = `v${CURRENT}`;
    await checkNow(r.srv.db, r.cfg);
    recordUpdate(r.srv.db, { from: "0.0.1", to: CURRENT, at: new Date(), error: "bun install --frozen-lockfile failed" });
    const page = await signedInAt("alice", "/account");
    try {
      await page.waitForSelector("#folio-tab-system:not([hidden])", { timeout: WAIT_MS });
      await page.click("#folio-tab-system");
      await visible(page, "#folio-updates");
      expect(await textOf(page, "#folio-updates-state")).toBe("Up to date.");
      expect(await isHidden(page, "#folio-updates-apply")).toBe(true);
    } finally {
      await page.browserContext().close();
    }
  });
});
