// End-to-end: built-in sign-in in real headless Chrome. A signed-out viewer opening an artifact is sent
// to the sign-in page, signs in there, and lands back on the artifact with its page showing. A fresh server's
// printed setup link opens the welcome page, which makes the first admin and lands on the gallery.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser } from "puppeteer-core";
import { createAccount, issueLink, setPassword } from "../../src/domain/accounts";
import { createAgentToken } from "../../src/domain/tokens";
import { publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(30_000);

let r: Running;
let browser: Browser;

beforeAll(async () => {
  r = await start({ FOLIO_AUTH: "builtin" });
  createAccount(r.srv.db, { name: "alice", role: "admin" });
  await setPassword(r.srv.db, "alice", PASSWORD);
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
});

async function frameText(page: import("puppeteer-core").Page, want: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  let seen = "";
  while (Date.now() < deadline) {
    try {
      const handle = await page.$("#folio-frame");
      const frame = handle ? await handle.contentFrame() : null;
      seen = frame ? await frame.evaluate(() => document.body?.innerText ?? "") : "";
      if (seen.includes(want)) return;
    } catch {
      // the frame is navigating; try again
    }
    await Bun.sleep(100);
  }
  throw new Error(`frame never showed ${JSON.stringify(want)}; last saw ${JSON.stringify(seen)}`);
}

describe("sign-in page", () => {
  test("a signed-out viewer signs in and lands back on the artifact", async () => {
    const token = createAgentToken(r.srv.db, "alices-bot", "alice");
    const id = await publish(r, "<title>Signed in</title><p>the page itself</p>", {}, {}, { Authorization: `Bearer ${token}` });
    const page = await browser.newPage();
    try {
      await page.goto(`${r.app}/a/${id}`);
      expect(new URL(page.url()).pathname).toBe("/signin");
      expect(new URL(page.url()).searchParams.get("next")).toBe(`/a/${id}`);
      expect(await page.title()).toBe("Sign in · TraceFolio");

      // A wrong password shows the server's message and stays put.
      await page.type("#folio-name", "alice");
      await page.type("#folio-password", "not the password");
      await page.click("#folio-signin button[type=submit]");
      await page.waitForSelector("#folio-signin-error:not([hidden])", { timeout: WAIT_MS });
      expect(await page.$eval("#folio-signin-error", (e) => e.textContent)).toBe("wrong name or password");
      expect(new URL(page.url()).pathname).toBe("/signin");

      await page.$eval("#folio-password", (e) => ((e as HTMLInputElement).value = ""));
      await page.type("#folio-password", PASSWORD);
      await Promise.all([page.waitForNavigation({ timeout: WAIT_MS }), page.click("#folio-signin button[type=submit]")]);
      expect(new URL(page.url()).pathname).toBe(`/a/${id}`);
      await frameText(page, "the page itself");
    } finally {
      await page.close();
    }
  });
});

describe("welcome page", () => {
  let fresh: Running;
  beforeAll(async () => {
    fresh = await start({ FOLIO_AUTH: "builtin" });
  });
  afterAll(async () => {
    await stop(fresh);
  });

  test("the printed setup link makes the first admin, who lands on the gallery", async () => {
    const link = fresh.srv.setupLink;
    expect(link).toBe(`${fresh.app}/welcome#${link!.split("#")[1]}`);
    const page = await browser.newPage();
    try {
      await page.goto(link!);
      expect(await page.title()).toBe("Welcome · TraceFolio");
      await page.waitForSelector("#folio-welcome:not([hidden])", { timeout: WAIT_MS });
      expect(await page.$eval("#folio-welcome-lede", (e) => e.textContent)).toContain("first account");

      // Two passwords that differ are stopped on the page.
      await page.type("#folio-welcome-name", "alice");
      await page.type("#folio-welcome-display", "Alice A.");
      await page.type("#folio-welcome-password", "short");
      await page.type("#folio-welcome-confirm", "shorter");
      await page.click("#folio-welcome button[type=submit]");
      await page.waitForSelector("#folio-welcome-error:not([hidden])", { timeout: WAIT_MS });
      expect(await page.$eval("#folio-welcome-error", (e) => e.textContent)).toBe("The two passwords are not the same.");

      // A weak password shows the server's message and keeps the link.
      await page.$eval("#folio-welcome-confirm", (e) => ((e as HTMLInputElement).value = "short"));
      await page.click("#folio-welcome button[type=submit]");
      await page.waitForFunction(() => document.querySelector("#folio-welcome-error")?.textContent?.includes("10 to 1024 characters"), { timeout: WAIT_MS });
      expect(new URL(page.url()).pathname).toBe("/welcome");

      for (const field of ["#folio-welcome-password", "#folio-welcome-confirm"]) {
        await page.$eval(field, (e) => ((e as HTMLInputElement).value = ""));
        await page.type(field, PASSWORD);
      }
      await Promise.all([page.waitForNavigation({ timeout: WAIT_MS }), page.click("#folio-welcome button[type=submit]")]);
      expect(new URL(page.url()).pathname).toBe("/");
      await page.waitForSelector("#folio-search", { timeout: WAIT_MS });
      expect(await page.evaluate(async () => (await fetch("/api/artifacts")).status)).toBe(200);

      // The link is used up: opening it again says so, with no form.
      await page.goto(link!);
      await page.waitForSelector("#folio-welcome-lede.error", { timeout: WAIT_MS });
      expect(await page.$eval("#folio-welcome-lede", (e) => e.textContent)).toBe("this link is not valid any more; ask for a new one");
      expect(await page.$eval("#folio-welcome", (e) => (e as HTMLElement).hidden)).toBe(true);
    } finally {
      await page.close();
    }
  });

  test("an invite link asks for a password only, for the account it names", async () => {
    createAccount(fresh.srv.db, { name: "bob", role: "member" });
    const token = issueLink(fresh.srv.db, "invite", "bob", new Date());
    const page = await browser.newPage();
    try {
      await page.goto(`${fresh.app}/welcome#${token}`);
      await page.waitForSelector("#folio-welcome:not([hidden])", { timeout: WAIT_MS });
      expect(await page.$eval("#folio-welcome-lede", (e) => e.textContent)).toBe("Choose a password for bob.");
      expect(await page.$eval("#folio-welcome-name", (e) => (e as HTMLElement).hidden)).toBe(true);
      await page.type("#folio-welcome-password", PASSWORD);
      await page.type("#folio-welcome-confirm", PASSWORD);
      await Promise.all([page.waitForNavigation({ timeout: WAIT_MS }), page.click("#folio-welcome button[type=submit]")]);
      expect(new URL(page.url()).pathname).toBe("/");
      await page.waitForSelector("#folio-search", { timeout: WAIT_MS });
    } finally {
      await page.close();
    }
  });

  test("a page with no link in its address says what it needs", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${fresh.app}/welcome`);
      await page.waitForSelector("#folio-welcome-lede.error", { timeout: WAIT_MS });
      expect(await page.$eval("#folio-welcome", (e) => (e as HTMLElement).hidden)).toBe(true);
    } finally {
      await page.close();
    }
  });
});
