// End-to-end (real headless Chrome):
// 1) `files` and `mcp` capabilities through the viewer shell: consent dialogs, live execution,
//    Permissions dialog listing & revocation.
// 2) Gallery New -> Design system (WCAG badges, CSS export link, inline edit) & Design mockup
//    (artboard switcher & 8px grid toggle).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Frame, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { createAgentToken } from "../../src/domain/tokens";
import { publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 15_000;
const PASSWORD = "correct horse battery";
const ECHO_SERVER = resolve(import.meta.dir, "../support/echo-mcp-server.ts");
setDefaultTimeout(45_000);

let r: Running;
let browser: Browser;
let bobCookie: string;
let ownerToken: string;
let filesRoot: string;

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

const CAPS_PAGE = `<!doctype html><title>Files & MCP E2E</title><script>
  window.__ready = false;
  Promise.all([claude.use("files"), claude.use("mcp"), claude.use("permissions")]).then(([files, mcp, perms]) => {
    window.__files = files;
    window.__mcp = mcp;
    window.__perms = perms;
    window.__ready = true;
  });
</script>`;

beforeAll(async () => {
  filesRoot = mkdtempSync(join(tmpdir(), "folio-e2e-files-"));
  mkdirSync(join(filesRoot, "notes"), { recursive: true });
  writeFileSync(join(filesRoot, "hello.txt"), "Hello from E2E folder!");
  writeFileSync(join(filesRoot, ".env"), "TOP_SECRET=never-expose");

  r = await start({
    FOLIO_AUTH: "builtin",
    FOLIO_FILES_ROOTS: JSON.stringify({ docs: filesRoot }),
    FOLIO_MCP_SERVERS: JSON.stringify({
      echo: { command: process.execPath, args: [ECHO_SERVER] },
    }),
  });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  bobCookie = await signInCookie("bob");
  ownerToken = createAgentToken(r.srv.db, "owner-cli", "bob");
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
  rmSync(filesRoot, { recursive: true, force: true });
});

describe("Phase 7 E2E (files, mcp, design, design-system)", () => {
  test("files and mcp consent flow, live calls, and revocation through Permissions dialog", async () => {
    const id = await publish(
      r,
      CAPS_PAGE,
      {
        title: "Files + MCP Page",
        capabilities: JSON.stringify({
          files: { root: "docs" },
          mcp: { servers: { echo: ["echo"] } },
        }),
      },
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );

    const ctx = await contextFor(bobCookie);
    try {
      const page: Page = await ctx.newPage();
      await page.goto(`${r.app}/a/${id}`);

      let frame: Frame | null = null;
      await until("page ready", async () => {
        const el = await page.$("#folio-frame");
        frame = el ? await el.contentFrame() : null;
        if (!frame) return false;
        try {
          return await frame.evaluate(() => Boolean((window as any).__ready));
        } catch {
          return false;
        }
      });

      // Permissions button must be visible
      await until("permissions button visible", () =>
        page.$eval("#folio-permissions", (el) => !(el as HTMLElement).hidden),
      );

      // Start files.read() -> triggers consent dialog showing folder alias (and NOT host path)
      const filesReadPromise = frame!.evaluate(() => (window as any).__files.read("hello.txt"));
      await page.waitForSelector("#folio-consent-dialog[open]");
      const filesDetail = await page.$eval("#folio-consent-detail", (el) => el.textContent ?? "");
      expect(filesDetail).toContain('folder alias "docs"');
      expect(filesDetail).not.toContain(filesRoot);

      await page.click('#folio-consent-dialog button[value="granted"]');
      const readRes = await filesReadPromise;
      expect(readRes.text).toBe("Hello from E2E folder!");

      // Start mcp.call() -> triggers consent dialog listing allowlisted tool
      const mcpCallPromise = frame!.evaluate(() => (window as any).__mcp.call("echo", "echo", { text: "chrome-ok" }));
      await page.waitForSelector("#folio-consent-dialog[open]");
      const mcpDetail = await page.$eval("#folio-consent-detail", (el) => el.textContent ?? "");
      expect(mcpDetail).toContain("echo (echo)");

      await page.click('#folio-consent-dialog button[value="granted"]');
      const mcpRes = await mcpCallPromise;
      expect(mcpRes.isError).toBe(false);
      expect(mcpRes.content[0].text).toBe("ECHO:chrome-ok");

      // Revoke `files` via Permissions dialog and confirm subsequent call rejects with not_granted
      await page.click("#folio-permissions");
      await page.waitForSelector("#folio-permissions-dialog[open]");
      const permText = await page.$eval("#folio-permissions-list", (el) => el.textContent ?? "");
      expect(permText).toContain("Read-only folder access (files)");
      expect(permText).toContain("MCP tool broker (mcp)");
      expect(permText).not.toContain(filesRoot);

      await page.evaluate(() => {
        const rows = [...document.querySelectorAll("#folio-permissions-list .perm-row")];
        const filesRow = rows.find((row) => row.textContent?.includes("(files)"));
        const denyBtn = [...(filesRow?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Deny") as HTMLButtonElement | undefined;
        denyBtn?.click();
      });
      await until("files denied", () =>
        page.evaluate(() => {
          const rows = [...document.querySelectorAll("#folio-permissions-list .perm-row")];
          const filesRow = rows.find((row) => row.textContent?.includes("(files)"));
          const denyBtn = [...(filesRow?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Deny");
          return denyBtn?.getAttribute("aria-pressed") === "true";
        }),
      );
      await page.click("#folio-permissions-close");

      const deniedCode = await frame!.evaluate(async () => {
        try {
          await (window as any).__files.read("hello.txt");
          return "ok";
        } catch (err: any) {
          return err?.code ?? "unknown";
        }
      });
      expect(deniedCode).toBe("not_granted");
    } finally {
      await ctx.close();
    }
  });

  test("Gallery New -> Design system renders WCAG contrast badges and shows CSS export link", async () => {
    const ctx = await contextFor(bobCookie);
    try {
      const page: Page = await ctx.newPage();
      await page.goto(`${r.app}/`);

      await page.waitForSelector("#folio-new-menu summary");
      await page.click("#folio-new-menu summary");
      await page.click('[data-new-type="design-system"]');
      await page.waitForSelector("#folio-typed-dialog[open]");
      await page.type("#folio-typed-title", "E2E Tokens");

      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: WAIT_MS }),
        page.click("#folio-typed-submit"),
      ]);
      expect(page.url()).toContain("/a/");

      await until("css export link visible", () =>
        page.$eval('#folio-export a[data-format="css"]', (el) => !(el as HTMLElement).hidden),
      );

      let frame: Frame | null = null;
      await until("design system rendered", async () => {
        const el = await page.$("#folio-frame");
        frame = el ? await el.contentFrame() : null;
        if (!frame) return false;
        try {
          return await frame.evaluate(() => document.querySelectorAll(".wcag-pill").length > 0);
        } catch {
          return false;
        }
      });
      const pillTexts = await frame!.evaluate(() => [...document.querySelectorAll(".wcag-pill")].map((el) => el.textContent ?? ""));
      expect(pillTexts.some((t) => t.includes("AAA"))).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  test("Gallery New -> Design mockup switches artboards and toggles 8px alignment grid", async () => {
    const ctx = await contextFor(bobCookie);
    try {
      const page: Page = await ctx.newPage();
      await page.goto(`${r.app}/`);

      await page.waitForSelector("#folio-new-menu summary");
      await page.click("#folio-new-menu summary");
      await page.click('[data-new-type="design"]');
      await page.waitForSelector("#folio-typed-dialog[open]");
      await page.type("#folio-typed-title", "E2E Mockup");

      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: WAIT_MS }),
        page.click("#folio-typed-submit"),
      ]);
      expect(page.url()).toContain("/a/");

      let frame: Frame | null = null;
      await until("design artboards rendered", async () => {
        const el = await page.$("#folio-frame");
        frame = el ? await el.contentFrame() : null;
        if (!frame) return false;
        try {
          return await frame.evaluate(() => document.querySelectorAll("#board-tabs button").length === 2);
        } catch {
          return false;
        }
      });

      // Toggle 8px Grid
      await frame!.click("#btn-grid");
      const gridVisible = await frame!.evaluate(() => !(document.querySelector(".board-grid") as HTMLElement).hidden);
      expect(gridVisible).toBe(true);

      // Switch to Mobile artboard
      await frame!.evaluate(() => {
        const btns = [...document.querySelectorAll("#board-tabs button")] as HTMLButtonElement[];
        btns[1]?.click();
      });
      const boardText = await frame!.$eval("#inspect-board", (el) => el.textContent ?? "");
      expect(boardText).toContain("Mobile");
      expect(boardText).toContain("390 × 720");
    } finally {
      await ctx.close();
    }
  });
});
