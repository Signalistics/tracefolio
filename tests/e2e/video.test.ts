// End-to-end: Video Review in real headless Chrome.
// Tests the full browser journey: Gallery "Upload video" modal -> chunked resumable upload ->
// Video Review player -> frame stepping (-1f / +1f) -> Comment mode click on <video> ->
// timecode-pinned comment (@ 00:01.00) -> timeline marker (.tc-pin) -> seek-on-reveal ->
// comments security boundary (iframe never receives comment text or author).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type BrowserContext, type Frame, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { ffmpegPath } from "../../src/domain/video";
import { start, stop, type Running } from "../support/servers";

const WAIT_MS = 15_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(45_000);

let r: Running;
let browser: Browser;
let bobCookie: string;
let tmpDir: string;
let mp4Path: string;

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
  tmpDir = mkdtempSync(join(tmpdir(), "folio-video-e2e-"));
  const ffmpeg = ffmpegPath();
  if (!ffmpeg) throw new Error("ffmpeg is required for video E2E test");
  mp4Path = join(tmpDir, "review-clip.mp4");
  const proc = Bun.spawnSync([
    ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=24",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    mp4Path,
  ]);
  if (proc.exitCode !== 0) {
    throw new Error(`ffmpeg failed: ${new TextDecoder().decode(proc.stderr)}`);
  }

  r = await start({ FOLIO_AUTH: "builtin" });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  bobCookie = await signInCookie("bob");

  browser = await puppeteer.launch({
    executablePath: r.cfg.chromePath!,
    headless: true,
  });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("video review E2E", () => {
  test("upload via Gallery modal, frame step, pin timecode comment, and seek on reveal", async () => {
    const ctx = await contextFor(bobCookie);
    try {
      const page: Page = await ctx.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(String(e)));
      page.on("console", (msg) => {
        if (msg.type() === "error") pageErrors.push(`console.error: ${msg.text()}`);
      });
      await page.setViewport({ width: 1280, height: 800 });
      await page.goto(`${r.app}/`);

      // Open Upload video modal
      await page.waitForSelector("#folio-upload-video");
      await page.click("#folio-upload-video");
      await page.waitForSelector("#folio-video-dialog[open]");

      const fileInput = await page.$("input#folio-video-file");
      expect(fileInput).not.toBeNull();
      await fileInput!.uploadFile(mp4Path);
      await page.type("#folio-video-title", "E2E Video Cut");
      await page.type("#folio-video-description", "Check frame 24");

      // Submit upload and wait for navigation to /a/<id>
      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: WAIT_MS }),
        page.click("#folio-video-submit"),
      ]);
      expect(page.url()).toContain("/a/");

      // Wait for Video Review iframe & <video> metadata to load
      let frame: Frame | null = null;
      await until("video loaded in review frame", async () => {
        const el = await page.$("#folio-frame");
        frame = el ? await el.contentFrame() : null;
        if (!frame) return false;
        try {
          return await frame.evaluate(() => {
            const v = document.getElementById("folio-video") as HTMLVideoElement | null;
            return v !== null && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration >= 1.5;
          });
        } catch {
          return false;
        }
      });
      const vFrame = frame!;

      // Spy on folio:timecode-pins inside the iframe to verify zero comment text/author leak
      await vFrame.evaluate(() => {
        (window as any).__seenPins = [];
        window.addEventListener("folio:timecode-pins", (ev: Event) => {
          (window as any).__seenPins.push((ev as CustomEvent).detail);
        });
      });

      // Step forward 5 frames (+1f) and back 1 frame (-1f) at 24fps
      for (let i = 0; i < 5; i++) await vFrame.click("#btn-nextf");
      const after5 = await vFrame.evaluate(() => (document.getElementById("folio-video") as HTMLVideoElement).currentTime);
      expect(after5).toBeGreaterThan(0.18);
      expect(after5).toBeLessThan(0.25);

      await vFrame.click("#btn-prevf");
      const afterBack = await vFrame.evaluate(() => (document.getElementById("folio-video") as HTMLVideoElement).currentTime);
      expect(afterBack).toBeLessThan(after5);

      // Seek to 1.00s cleanly before pinning a comment
      await vFrame.evaluate(async () => {
        const v = document.getElementById("folio-video") as HTMLVideoElement;
        await new Promise<void>((resolve) => {
          v.addEventListener("seeked", () => resolve(), { once: true });
          v.currentTime = 1.0;
        });
      });

      // Enter Comment mode in the viewer shell bar
      await page.waitForSelector("#folio-comment:not([hidden])");
      await page.click("#folio-comment");
      await until("comment mode active", () =>
        page.$eval("#folio-comment", (el) => el.getAttribute("aria-pressed") === "true"),
      );

      // Click directly on the <video> inside the iframe to pin at 00:01.00
      await Bun.sleep(100);
      const videoBox = await (await vFrame.$("#folio-video"))!.boundingBox();
      expect(videoBox).not.toBeNull();
      await page.mouse.click(videoBox!.x + videoBox!.width * 0.5, videoBox!.y + videoBox!.height * 0.5);

      // Composer opens in the viewer shell Comments panel with timecode spot
      try {
        await page.waitForSelector("#folio-comments:not([hidden]) textarea", { timeout: WAIT_MS });
      } catch (err) {
        const diag = await page.evaluate(() => ({
          hintHidden: document.getElementById("folio-comment-hint")?.hidden,
          panelHidden: document.getElementById("folio-comments")?.hidden,
          panelHtml: document.getElementById("folio-comments")?.innerHTML.slice(0, 400),
          btnPressed: document.getElementById("folio-comment")?.getAttribute("aria-pressed"),
        }));
        throw new Error(`composer did not open; diag=${JSON.stringify(diag)} errors=${JSON.stringify(pageErrors)}`, { cause: err });
      }
      const spotText = await page.$eval("#folio-comments", (el) => el.textContent ?? "");
      expect(spotText).toContain("00:01.00");

      await page.type("#folio-comments textarea", "Check frame 24 color");
      await page.evaluate(() => {
        const btn = [...document.querySelectorAll<HTMLButtonElement>("#folio-comments button")]
          .find((b) => b.textContent?.trim() === "Comment");
        btn?.click();
      });

      // Wait for thread card in Comments panel AND orange marker (.tc-pin) on the video timeline
      await until("thread card shown", async () => {
        const txt = await page.$eval("#folio-comments-list", (el) => el.textContent ?? "");
        return txt.includes("Check frame 24 color") && txt.includes("@ 00:01.00");
      });
      await until("timeline marker drawn", async () => {
        const count = await vFrame.$$eval(".tc-pin", (els) => els.length);
        return count === 1;
      });

      // Verify security boundary: iframe never saw comment text or author name
      const leaked = await vFrame.evaluate(() => {
        const raw = JSON.stringify((window as any).__seenPins);
        return raw.includes("Check frame 24 color") || raw.includes("Bob");
      });
      expect(leaked).toBe(false);

      // Seek away to 0.0s, then click the thread in the Comments panel -> video seeks back to ~1.0s!
      await vFrame.evaluate(async () => {
        const v = document.getElementById("folio-video") as HTMLVideoElement;
        await new Promise<void>((resolve) => {
          v.addEventListener("seeked", () => resolve(), { once: true });
          v.currentTime = 0;
        });
      });
      const atZero = await vFrame.evaluate(() => (document.getElementById("folio-video") as HTMLVideoElement).currentTime);
      expect(atZero).toBeLessThan(0.05);

      // Click the thread header in the panel to trigger comments.reveal -> video seeks back to ~1.0s
      await page.waitForSelector('#folio-comments-list article[data-n="1"] .thread-head');
      await page.click('#folio-comments-list article[data-n="1"] .where');

      await until("video seeks back to 1.0s on thread reveal", async () => {
        const t = await vFrame.evaluate(() => (document.getElementById("folio-video") as HTMLVideoElement).currentTime);
        return Math.abs(t - 1.0) < 0.05;
      });

      // Seek away again, then click the orange timeline marker (.tc-pin) -> seeks back to ~1.0s
      await vFrame.evaluate(async () => {
        const v = document.getElementById("folio-video") as HTMLVideoElement;
        await new Promise<void>((resolve) => {
          v.addEventListener("seeked", () => resolve(), { once: true });
          v.currentTime = 0.2;
        });
      });
      await vFrame.click(".tc-pin");
      await until("video seeks back to 1.0s on timeline pin click", async () => {
        const t = await vFrame.evaluate(() => (document.getElementById("folio-video") as HTMLVideoElement).currentTime);
        return Math.abs(t - 1.0) < 0.05;
      });
    } finally {
      await ctx.close();
    }
  });
});
