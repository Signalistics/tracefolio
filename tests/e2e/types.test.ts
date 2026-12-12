// End-to-end: Structured Artifact Types (Spreadsheet & Slides) in real headless Chrome.
// Tests Gallery New menu -> Spreadsheet live formula edit + Save version -> dynamic Export menu;
// and Gallery New menu -> Slide deck navigation, speaker notes, overview grid, and PPTX export link.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Frame, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { start, stop, type Running } from "../support/servers";

const WAIT_MS = 15_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(45_000);

let r: Running;
let browser: Browser;
let bobCookie: string;

async function signInCookie(name: string): Promise<string> {
  const res = await fetch(`${r.app}/api/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: r.app },
    body: JSON.stringify({ name, password: PASSWORD }),
  });
  expect(res.status).toBe(204);
  const match = (res.headers.get("set-cookie") ?? "").match(/folio_session=([^;]+)/);
  if (!match) throw new Error("no session cookie");
  return match[1]!;
}

async function contextFor(cookieValue: string): Promise<BrowserContext> {
  const ctx = await browser.createBrowserContext();
  const url = new URL(r.app);
  await ctx.setCookie({
    name: "folio_session",
    value: cookieValue,
    domain: url.hostname,
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
  });
  return ctx;
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(30);
  }
}

beforeAll(async () => {
  r = await start({ FOLIO_AUTH: "builtin" });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  bobCookie = await signInCookie("bob");
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
});

describe("structured artifact types E2E", () => {
  test("Gallery New -> Spreadsheet: live formula recalc, Save version, and dynamic Export menu", async () => {
    const ctx = await contextFor(bobCookie);
    try {
      const page: Page = await ctx.newPage();
      await page.goto(`${r.app}/`);

      await page.waitForSelector("#folio-new-menu summary");
      await page.click("#folio-new-menu summary");
      await page.click('[data-new-type="spreadsheet"]');
      await page.waitForSelector("#folio-typed-dialog[open]");
      await page.type("#folio-typed-title", "E2E Budget");

      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: WAIT_MS }),
        page.click("#folio-typed-submit"),
      ]);
      expect(page.url()).toContain("/a/");

      // Verify Export menu shows Excel/CSV/JSON and hides PowerPoint
      await until("export menu populated", () =>
        page.$eval('#folio-export a[data-format="xlsx"]', (el) => !(el as HTMLElement).hidden),
      );
      const pptxHidden = await page.$eval('#folio-export a[data-format="pptx"]', (el) => (el as HTMLElement).hidden);
      expect(pptxHidden).toBe(true);

      // Wait for Spreadsheet frame and Save button (canEdit resolved)
      let frame: Frame | null = null;
      await until("spreadsheet ready for editing", async () => {
        const el = await page.$("#folio-frame");
        frame = el ? await el.contentFrame() : null;
        if (!frame) return false;
        try {
          return await frame.evaluate(() => {
            const btn = document.getElementById("btn-save") as HTMLButtonElement | null;
            return btn !== null && !btn.hidden;
          });
        } catch {
          return false;
        }
      });
      const sFrame = frame!;

      // Initial D5 total should show 9,800 (2*1500 + 5*1200 + 1*800 = 9800)
      const initialGridText = await sFrame.$eval("#grid", (el) => el.textContent ?? "");
      expect(initialGridText).toContain("9,800");

      // Click cell B2 (row 2, col 2 -> tbody tr:nth-child(2) td:nth-of-type(2)), change Qty 2 -> 4
      await sFrame.click("#grid tbody tr:nth-child(2) td:nth-of-type(2)");
      await sFrame.$eval("#formula-input", (el) => {
        (el as HTMLInputElement).value = "4";
        (el as HTMLInputElement).focus();
      });
      await page.keyboard.press("Enter");

      // Live recalc: 4*1500 + 5*1200 + 1*800 = 12,800
      await until("formula recalculated to 12,800", async () => {
        const txt = await sFrame.$eval("#grid", (el) => el.textContent ?? "");
        return txt.includes("12,800");
      });

      // Click Save version and verify version picker advances to v2
      await sFrame.click("#btn-save");
      await until("saved v2", () =>
        page.$eval("#folio-version", (el) => (el as HTMLSelectElement).options.length >= 2),
      );
    } finally {
      await ctx.close();
    }
  });

  test("Gallery New -> Slides: navigate slides, toggle notes & grid, and show PPTX export", async () => {
    const ctx = await contextFor(bobCookie);
    try {
      const page: Page = await ctx.newPage();
      await page.goto(`${r.app}/`);

      await page.waitForSelector("#folio-new-menu summary");
      await page.click("#folio-new-menu summary");
      await page.click('[data-new-type="slides"]');
      await page.waitForSelector("#folio-typed-dialog[open]");
      await page.type("#folio-typed-title", "E2E Deck");

      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: WAIT_MS }),
        page.click("#folio-typed-submit"),
      ]);

      await until("pptx export link shown", () =>
        page.$eval('#folio-export a[data-format="pptx"]', (el) => !(el as HTMLElement).hidden),
      );

      let frame: Frame | null = null;
      await until("slides rendered", async () => {
        const el = await page.$("#folio-frame");
        frame = el ? await el.contentFrame() : null;
        if (!frame) return false;
        try {
          return await frame.evaluate(() => document.getElementById("counter")?.textContent === "1 / 3");
        } catch {
          return false;
        }
      });
      const dFrame = frame!;

      await dFrame.click("#btn-next");
      expect(await dFrame.$eval("#counter", (el) => el.textContent)).toBe("2 / 3");

      await dFrame.click("#btn-notes");
      expect(await dFrame.$eval("#notes-bar", (el) => !(el as HTMLElement).hidden)).toBe(true);

      await dFrame.click("#btn-grid");
      expect(await dFrame.$$eval("#grid-view .thumb", (els) => els.length)).toBe(3);
    } finally {
      await ctx.close();
    }
  });
});
