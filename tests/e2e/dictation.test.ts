// End-to-end: `window.claude.use("dictation")` live microphone capture (real Chrome fake audio device +
// MediaRecorder), viewer bar Listening indicator & Stop button, direct Blob transcribe, cancel, and
// live consent revocation in real headless Chrome.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Frame, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { setDefaultDictationChoice } from "../../src/domain/dictation";
import { addInstanceProvider } from "../../src/domain/models/providers";
import { createAgentToken } from "../../src/domain/tokens";
import { publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(45_000);

let r: Running;
let browser: Browser;
let ownerToken: string;
let bobCookie: string;
let mockStt: ReturnType<typeof Bun.serve>;
let sttCalls: { model: string | null; language: string | null; prompt: string | null; filename: string | null; size: number }[] = [];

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

const DICTATION_PAGE = `<!doctype html><title>Dictation E2E</title><script>
  window.__ready = false;
  window.__dict = null;
  window.__perms = null;
  window.__session = null;
  window.__states = [];
  Promise.all([claude.use("dictation"), claude.use("permissions")]).then(([dict, perms]) => {
    window.__dict = dict;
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
  mockStt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const form = await req.formData();
      const file = form.get("file");
      const entry = {
        model: typeof form.get("model") === "string" ? (form.get("model") as string) : null,
        language: typeof form.get("language") === "string" ? (form.get("language") as string) : null,
        prompt: typeof form.get("prompt") === "string" ? (form.get("prompt") as string) : null,
        filename: file instanceof File ? file.name : null,
        size: file instanceof Blob ? file.size : 0,
      };
      sttCalls.push(entry);
      return Response.json({
        text: `transcribed ${entry.size} bytes (${entry.language ?? "auto"})`,
        language: entry.language ?? "en",
        duration: 0.4,
      });
    },
  });

  r = await start({ FOLIO_AUTH: "builtin", FOLIO_MODEL_SECRET: "m".repeat(32) });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  ownerToken = createAgentToken(r.srv.db, "pub", "bob");
  bobCookie = await signInCookie("bob");

  const prov = addInstanceProvider(r.srv.db, r.cfg, {
    name: "whisper-box",
    baseUrl: `http://127.0.0.1:${mockStt.port}/v1`,
    api: "openai-chat",
  });
  setDefaultDictationChoice(r.srv.db, { providerId: prov.id, model: "faster-whisper-v3", language: "en" });

  browser = await puppeteer.launch({
    executablePath: r.cfg.chromePath!,
    headless: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
  mockStt?.stop(true);
});

describe("dictation + permissions E2E", () => {
  test("consent prompt -> live mic capture -> shell Stop -> cancel -> direct transcribe -> live revoke stops mic", async () => {
    const auth = { Authorization: `Bearer ${ownerToken}` };
    const id = await publish(r, DICTATION_PAGE, { capabilities: JSON.stringify({ dictation: {} }) }, {}, auth);
    const plainId = await publish(r, DICTATION_PAGE, {}, {}, auth);

    const ctx = await contextFor(bobCookie);
    try {
      // Undeclared artifact gets null and no Permissions button.
      const plain = await openFrame(ctx, plainId);
      expect(await plain.page.$eval("#folio-permissions", (el) => (el as HTMLButtonElement).hidden)).toBe(true);
      expect(await plain.frame.evaluate(() => (window as any).__dict === null)).toBe(true);
      await plain.page.close();

      const { page, frame } = await openFrame(ctx, id);
      await until("Permissions button visible", () =>
        page.$eval("#folio-permissions", (el) => !(el as HTMLButtonElement).hidden));
      expect(await frame.evaluate(() => (window as any).__perms.state("dictation"))).toBe("prompt");

      // 1. First dictation.start() prompts for consent before opening the mic; clicking Allow starts recording.
      const startPromise = frame.evaluate(async () => {
        const s = await (window as any).__dict.start({ language: "en", prompt: "TraceFolio" });
        (window as any).__session = s;
        (window as any).__states = [s.state];
        s.onState((st: string) => (window as any).__states.push(st));
        return s.state;
      });
      await until("consent dialog open", () =>
        page.$eval("#folio-consent-dialog", (el) => (el as HTMLDialogElement).open));
      expect(await page.$eval("#folio-consent-heading", (el) => el.textContent ?? "")).toContain("microphone");
      expect(await page.$eval("#folio-consent-detail", (el) => el.textContent ?? "")).toContain("faster-whisper-v3");
      expect(await page.$eval("#folio-consent-detail", (el) => el.textContent ?? "")).toContain("whisper-box");
      // Mic indicator is still hidden while waiting for consent!
      expect(await page.$eval("#folio-dictation-bar", (el) => (el as HTMLElement).hidden)).toBe(true);
      await page.click('#folio-consent-dialog button[value="granted"]');

      expect(await startPromise).toBe("recording");
      await until("dictation bar visible", () =>
        page.$eval("#folio-dictation-bar", (el) => !(el as HTMLElement).hidden));
      expect(await page.$eval("#folio-dictation-label", (el) => el.textContent ?? "")).toContain("Listening");

      // Second concurrent start() is rejected with rate_limited.
      const dup = await frame.evaluate(async () => {
        try {
          await (window as any).__dict.start();
          return { ok: true };
        } catch (err: any) {
          return { ok: false, code: err.code };
        }
      });
      expect(dup).toEqual({ ok: false, code: "rate_limited" });

      // Record for ~400ms so Chrome's fake audio device produces real MediaRecorder chunks, then stop from page.
      await Bun.sleep(400);
      const firstResult = await frame.evaluate(async () => {
        const res = await (window as any).__session.stop();
        return { res, states: (window as any).__states };
      });
      expect(firstResult.res.text).toMatch(/^transcribed \d+ bytes \(en\)$/);
      expect(firstResult.res.language).toBe("en");
      expect(firstResult.states).toEqual(["recording", "transcribing", "done"]);
      expect(await page.$eval("#folio-dictation-bar", (el) => (el as HTMLElement).hidden)).toBe(true);
      expect(sttCalls.length).toBe(1);
      expect(sttCalls[0]!.size).toBeGreaterThan(0);
      expect(sttCalls[0]!.prompt).toBe("TraceFolio");

      // 2. Start a second session and stop it via the viewer shell's Stop button (#folio-dictation-stop).
      const shellStopDone = frame.evaluate(async () => {
        const s = await (window as any).__dict.start({ language: "es" });
        (window as any).__session = s;
        return await s.done;
      });
      await until("dictation bar visible for shell stop", () =>
        page.$eval("#folio-dictation-bar", (el) => !(el as HTMLElement).hidden));
      await Bun.sleep(400);
      await page.click("#folio-dictation-stop");
      const secondResult = await shellStopDone;
      expect(secondResult.text).toMatch(/^transcribed \d+ bytes \(es\)$/);
      expect(await page.$eval("#folio-dictation-bar", (el) => (el as HTMLElement).hidden)).toBe(true);
      expect(sttCalls.length).toBe(2);

      // 3. Cancel stops recording immediately without uploading to Whisper.
      const callsBeforeCancel = sttCalls.length;
      const cancelled = await frame.evaluate(async () => {
        const s = await (window as any).__dict.start();
        const done = s.done.then(
          () => ({ ok: true }),
          (err: any) => ({ ok: false, code: err.code }),
        );
        s.cancel();
        return { state: s.state, outcome: await done };
      });
      expect(cancelled).toEqual({ state: "cancelled", outcome: { ok: false, code: "aborted" } });
      expect(await page.$eval("#folio-dictation-bar", (el) => (el as HTMLElement).hidden)).toBe(true);
      expect(sttCalls.length).toBe(callsBeforeCancel);

      // 4. Direct Blob transcription works without touching the mic; untyped Blob & non-plain opts fail invalid_argument.
      const direct = await frame.evaluate(async () => {
        const wav = new Blob([new Uint8Array(64)], { type: "audio/wav" });
        return await (window as any).__dict.transcribe(wav, { language: "fr", prompt: "Bonjour" });
      });
      expect(direct.text).toBe("transcribed 64 bytes (fr)");

      const badDirect = await frame.evaluate(async () => {
        const untyped = new Blob([new Uint8Array(32)]);
        let e1: any = null;
        try {
          await (window as any).__dict.transcribe(untyped);
        } catch (err) {
          e1 = err;
        }
        let e2: any = null;
        try {
          await (window as any).__dict.start(new Date());
        } catch (err) {
          e2 = err;
        }
        return { untypedCode: e1?.code, nonPlainCode: e2?.code };
      });
      expect(badDirect).toEqual({ untypedCode: "invalid_argument", nonPlainCode: "invalid_argument" });

      // 5. Revoking dictation consent via Permissions dialog WHILE RECORDING stops the mic immediately!
      const revokedDone = frame.evaluate(async () => {
        const s = await (window as any).__dict.start();
        return s.done.then(
          () => ({ ok: true }),
          (err: any) => ({ ok: false, code: err.code }),
        );
      });
      await until("dictation bar visible before revoke", () =>
        page.$eval("#folio-dictation-bar", (el) => !(el as HTMLElement).hidden));
      await page.click("#folio-permissions");
      await until("permissions dialog open", () =>
        page.$eval("#folio-permissions-dialog", (el) => (el as HTMLDialogElement).open));
      await page.evaluate(() => {
        const btns = [...document.querySelectorAll("#folio-permissions-list button")];
        const deny = btns.find((b) => b.textContent === "Deny") as HTMLButtonElement | undefined;
        deny?.click();
      });
      expect(await revokedDone).toEqual({ ok: false, code: "not_granted" });
      await until("dictation bar hidden after revoke", () =>
        page.$eval("#folio-dictation-bar", (el) => Boolean((el as HTMLElement).hidden)));
      await page.click("#folio-permissions-close");

      // Subsequent start() is blocked immediately without opening the mic.
      const blocked = await frame.evaluate(async () => {
        try {
          await (window as any).__dict.start();
          return { ok: true };
        } catch (err: any) {
          return { ok: false, code: err.code };
        }
      });
      expect(blocked).toEqual({ ok: false, code: "not_granted" });
    } finally {
      await ctx.close();
    }
  });
});
