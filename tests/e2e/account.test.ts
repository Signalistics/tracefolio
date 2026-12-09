// End-to-end: the account and people pages in real headless Chrome. An admin signs in, sees Account,
// People and Sign out in the gallery's header, adds a person on the People page and gets their link,
// and makes an agent token on the Account page, shown once. A member's gallery has no People link.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { checkToken } from "../../src/domain/tokens";
import { createAccount, getAccount, setPassword } from "../../src/domain/accounts";
import { start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(30_000);

let r: Running;
let browser: Browser;

beforeAll(async () => {
  r = await start({ FOLIO_AUTH: "builtin" });
  createAccount(r.srv.db, { name: "alice", role: "admin" });
  await setPassword(r.srv.db, "alice", PASSWORD);
  createAccount(r.srv.db, { name: "bob", role: "member" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
});

// Opens `path` signed out, signs in on the page it is sent to, and lands back on `path`.
async function signedInAt(name: string, path: string): Promise<Page> {
  const context = await browser.createBrowserContext(); // a cookie jar of its own
  const page = await context.newPage();
  await page.goto(`${r.app}${path}`);
  expect(new URL(page.url()).pathname).toBe("/signin");
  await page.type("#folio-name", name);
  await page.type("#folio-password", PASSWORD);
  await Promise.all([page.waitForNavigation({ timeout: WAIT_MS }), page.click("#folio-signin button[type=submit]")]);
  expect(new URL(page.url()).pathname).toBe(path);
  return page;
}

const visible = (page: Page, selector: string) => page.waitForSelector(`${selector}:not([hidden])`, { timeout: WAIT_MS });
const textOf = (page: Page, selector: string) => page.$eval(selector, (e) => e.textContent ?? "");
const isHidden = (page: Page, selector: string) => page.$eval(selector, (e) => (e as HTMLElement).hidden);

describe("people page", () => {
  test("an admin adds a person and their link appears", async () => {
    const page = await signedInAt("alice", "/people");
    try {
      expect(await page.title()).toBe("People · TraceFolio");
      await page.waitForFunction(() => document.querySelector("#folio-people-list")?.textContent?.includes("alice"), { timeout: WAIT_MS });
      await page.click("#folio-people-toggle");
      await visible(page, "#folio-people-drawer");
      await page.type("#folio-people-name", "carol");
      await page.type("#folio-people-display", "Carol C.");
      await page.select("#folio-people-role", "member");
      await page.click("#folio-people-add button[type=submit]");
      await visible(page, "#folio-people-link");
      const link = await page.$eval("#folio-people-link-url", (e) => (e as HTMLInputElement).value);
      expect(link).toStartWith(`${r.app}/welcome#`);
      expect(getAccount(r.srv.db, "carol")).toMatchObject({ displayName: "Carol C.", role: "member" });
      await page.waitForFunction(() => document.querySelector("#folio-people-list")?.textContent?.includes("Carol C."), { timeout: WAIT_MS });

      // A name already taken shows the server's message.
      await page.click("#folio-people-toggle");
      await visible(page, "#folio-people-drawer");
      await page.$eval("#folio-people-name", (e) => ((e as HTMLInputElement).value = ""));
      await page.type("#folio-people-name", "carol");
      await page.click("#folio-people-add button[type=submit]");
      await visible(page, "#folio-people-error");
      expect(await textOf(page, "#folio-people-error")).toContain("already exists");
    } finally {
      await page.browserContext().close();
    }
  });

  test("the Settings gear shows an admin Account, Theme, System, Models, People and Sign out; a member has no System, Models or People", async () => {
    const page = await signedInAt("alice", "/");
    try {
      await visible(page, "#folio-nav-people");
      expect(await isHidden(page, "#folio-nav-account")).toBe(false);
      expect(await isHidden(page, "#folio-nav-theme")).toBe(false);
      expect(await isHidden(page, "#folio-nav-system")).toBe(false);
      expect(await isHidden(page, "#folio-nav-models")).toBe(false);
      expect(await isHidden(page, "#folio-signout")).toBe(false);
      await page.click("#folio-settings-toggle");
      await Promise.all([page.waitForNavigation({ timeout: WAIT_MS }), page.click("#folio-signout")]);
      expect(new URL(page.url()).pathname).toBe("/signin");
    } finally {
      await page.browserContext().close();
    }
    const member = await signedInAt("bob", "/");
    try {
      await visible(member, "#folio-signout");
      expect(await isHidden(member, "#folio-nav-account")).toBe(false);
      expect(await isHidden(member, "#folio-nav-theme")).toBe(false);
      expect(await isHidden(member, "#folio-nav-system")).toBe(true);
      expect(await isHidden(member, "#folio-nav-models")).toBe(true);
      expect(await isHidden(member, "#folio-nav-people")).toBe(true);
    } finally {
      await member.browserContext().close();
    }
  });
});

describe("account page", () => {
  test("a person makes an agent token, shown once, that acts for them", async () => {
    const page = await signedInAt("bob", "/account");
    try {
      expect(await page.title()).toBe("Account · TraceFolio");
      await page.waitForFunction(() => document.querySelector("#folio-account-name")?.textContent === "bob", { timeout: WAIT_MS });
      expect(await isHidden(page, "#folio-password-section")).toBe(false);
      await page.waitForFunction(() => document.querySelector("#folio-sessions")?.textContent?.includes("(this browser)"), { timeout: WAIT_MS });

      await page.type("#folio-token-name", "bobs-cli");
      await page.click("#folio-token-add button[type=submit]");
      await visible(page, "#folio-token-new");
      const token = await page.$eval("#folio-token-value", (e) => (e as HTMLInputElement).value);
      expect(checkToken(r.srv.db, token)).toMatchObject({ name: "bobs-cli", actsFor: "bob" });
      await page.waitForFunction(() => document.querySelector("#folio-tokens")?.textContent?.includes("bobs-cli"), { timeout: WAIT_MS });

      // The same name again says it is taken.
      await page.type("#folio-token-name", "bobs-cli");
      await page.click("#folio-token-add button[type=submit]");
      await visible(page, "#folio-token-error");
      expect(await textOf(page, "#folio-token-error")).toContain("taken");
    } finally {
      await page.browserContext().close();
    }
  });
});
