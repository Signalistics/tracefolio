// End-to-end: `window.claude.use("tts")` and consent/Permissions dialogs in real headless Chrome.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Frame, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { addInstanceProvider } from "../../src/domain/models/providers";
import { createAgentToken } from "../../src/domain/tokens";
import { setDefaultTtsChoice } from "../../src/domain/tts";
import { publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(45_000);

// Valid 44-byte silent PCM WAV (8 kHz, mono, 8-bit, 8 samples) so Audio.play() succeeds in headless Chrome.
function makeTinyWav(): Uint8Array {
  const samples = 80;
  const buf = new ArrayBuffer(44 + samples);
  const view = new DataView(buf);
  const str = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  str(36, "data");
  view.setUint32(40, samples, true);
  new Uint8Array(buf, 44).fill(128);
  return new Uint8Array(buf);
}

const TINY_WAV = makeTinyWav();

let r: Running;
let browser: Browser;
let ownerToken: string;
let bobCookie: string;
let mockSpeech: ReturnType<typeof Bun.serve>;
let slowMode = false;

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
    await Bun.sleep(25);
  }
}

const TTS_PAGE = `<!doctype html><title>TTS E2E</title><script>
  window.__ready = false;
  window.__tts = null;
  window.__perms = null;
  Promise.all([claude.use("tts"), claude.use("permissions")]).then(([tts, perms]) => {
    window.__tts = tts;
    window.__perms = perms;
    window.__ready = true;
  });
</script>`;

async function openFrame(ctx: BrowserContext, id: string): Promise<{ page: Page; frame: Frame }> {
  const page = await ctx.newPage();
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
  return { page, frame: frame! };
}

beforeAll(async () => {
  mockSpeech = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      await req.json();
      if (slowMode) {
        const startAt = Date.now();
        while (Date.now() - startAt < 600) {
          if (req.signal.aborted) return new Response(null, { status: 499 });
          await Bun.sleep(20);
        }
      }
      return new Response(new Uint8Array(TINY_WAV), {
        status: 200,
        headers: { "Content-Type": "audio/wav" },
      });
    },
  });

  r = await start({ FOLIO_AUTH: "builtin", FOLIO_MODEL_SECRET: "m".repeat(32) });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  ownerToken = createAgentToken(r.srv.db, "pub", "bob");
  bobCookie = await signInCookie("bob");

  const prov = addInstanceProvider(r.srv.db, r.cfg, {
    name: "kokoro-box",
    baseUrl: `http://127.0.0.1:${mockSpeech.port}/v1`,
    api: "openai-chat",
  });
  setDefaultTtsChoice(r.srv.db, { providerId: prov.id, model: "kokoro-v1", voices: { bright: "af_sky" } });

  browser = await puppeteer.launch({
    executablePath: r.cfg.chromePath!,
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
  mockSpeech?.stop(true);
});

describe("tts + permissions E2E", () => {
  test("consent prompt -> synthesize Blob -> speak -> abort -> deny via Permissions dialog", async () => {
    const auth = { Authorization: `Bearer ${ownerToken}` };
    const id = await publish(r, TTS_PAGE, { capabilities: JSON.stringify({ tts: {} }) }, {}, auth);
    const plainId = await publish(r, TTS_PAGE, {}, {}, auth);

    const ctx = await contextFor(bobCookie);
    try {
      const plain = await openFrame(ctx, plainId);
      expect(await plain.page.$eval("#folio-permissions", (el) => (el as HTMLButtonElement).hidden)).toBe(true);
      expect(await plain.frame.evaluate(() => (window as any).__tts === null)).toBe(true);
      await plain.page.close();

      const { page, frame } = await openFrame(ctx, id);
      await until("Permissions button visible", () =>
        page.$eval("#folio-permissions", (el) => !(el as HTMLButtonElement).hidden));
      expect(await frame.evaluate(() => (window as any).__perms.state("tts"))).toBe("prompt");
      expect(await frame.evaluate(() => (window as any).__tts.voices())).toEqual(["warm", "clear", "bright", "deep"]);

      // First synthesize triggers the consent dialog; clicking Allow completes and returns a Blob.
      const synthPromise = frame.evaluate(async () => {
        const res = await (window as any).__tts.synthesize("Hello", { voice: "bright", format: "wav" });
        return { isBlob: res.blob instanceof Blob, size: res.blob.size, contentType: res.contentType, voice: res.voice };
      });
      await until("consent dialog open", () =>
        page.$eval("#folio-consent-dialog", (el) => (el as HTMLDialogElement).open));
      const heading = await page.$eval("#folio-consent-heading", (el) => el.textContent ?? "");
      const detail = await page.$eval("#folio-consent-detail", (el) => el.textContent ?? "");
      expect(heading).toContain("speech");
      expect(detail).toContain("kokoro-v1");
      expect(detail).toContain("kokoro-box");
      await page.click('#folio-consent-dialog button[value="granted"]');

      const synth = await synthPromise;
      expect(synth).toEqual({ isBlob: true, size: TINY_WAV.length, contentType: "audio/wav", voice: "af_sky" });
      expect(await frame.evaluate(() => (window as any).__perms.state("tts"))).toBe("granted");

      // speak() plays and resolves done cleanly without a second prompt.
      slowMode = false;
      const spoke = await frame.evaluate(async () => {
        const handle = await (window as any).__tts.speak("Short clip", { format: "wav" });
        await handle.done;
        return "played";
      });
      expect(spoke).toBe("played");

      // AbortSignal cancels a slow synthesis cleanly with code "aborted".
      slowMode = true;
      const aborted = await frame.evaluate(async () => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 80);
        try {
          await (window as any).__tts.synthesize("Slow speech", { signal: ac.signal });
          return { ok: true };
        } catch (err: any) {
          return { ok: false, code: err.code };
        }
      });
      expect(aborted).toEqual({ ok: false, code: "aborted" });

      // Deny via Permissions dialog blocks future synthesis immediately.
      const managePromise = frame.evaluate(() => (window as any).__perms.manage());
      await until("permissions dialog open", () =>
        page.$eval("#folio-permissions-dialog", (el) => (el as HTMLDialogElement).open));
      await page.evaluate(() => {
        const btns = [...document.querySelectorAll("#folio-permissions-list button")];
        const deny = btns.find((b) => b.textContent === "Deny") as HTMLButtonElement | undefined;
        deny?.click();
      });
      await until("saved status", () =>
        page.$eval("#folio-permissions-status", (el) => el.textContent === "Saved"));
      await page.click("#folio-permissions-close");
      await managePromise;

      const denied = await frame.evaluate(async () => {
        try {
          await (window as any).__tts.synthesize("Blocked");
          return { ok: true };
        } catch (err: any) {
          return { ok: false, code: err.code };
        }
      });
      expect(denied).toEqual({ ok: false, code: "not_granted" });
    } finally {
      await ctx.close();
    }
  });
});
