// End-to-end: `window.claude.use("sample")` and the viewer consent + Permissions dialogs in real
// headless Chrome. Covers: top-bar Permissions button visibility, automatic consent prompt on first
// `sample.complete()`, persistent Allow, live SSE token streaming via `sample.stream()`, client-side
// AbortSignal cancellation, and revoking permission via `permissions.manage()`.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Frame, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { addInstanceProvider } from "../../src/domain/models/providers";
import { setDefaultChoice } from "../../src/domain/models/roles";
import { createAgentToken } from "../../src/domain/tokens";
import { publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(45_000);

let r: Running;
let browser: Browser;
let ownerToken: string;
let bobCookie: string;
let mockProvider: ReturnType<typeof Bun.serve>;
let slowMode = false;

async function signInCookie(name: string): Promise<string> {
  const res = await fetch(`${r.app}/api/signin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: r.app },
    body: JSON.stringify({ name, password: PASSWORD }),
  });
  expect(res.status).toBe(204);
  const match = (res.headers.get("set-cookie") ?? "").match(/folio_session=([^;]+)/);
  if (!match) throw new Error(`no session cookie for ${name}`);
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

const SAMPLE_PAGE = `<!doctype html><title>Sample E2E</title><script>
  window.__ready = false;
  window.__sample = null;
  window.__perms = null;
  Promise.all([claude.use("sample"), claude.use("permissions")]).then(([sample, perms]) => {
    window.__sample = sample;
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
  mockProvider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { stream?: boolean; messages?: { content: string }[] };
      if (body.stream) {
        const chunks = slowMode ? ["slow-1 ", "slow-2 ", "slow-3 ", "slow-4 "] : ["Hello, ", "TraceFolio", "!"];
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (const c of chunks) {
              if (req.signal.aborted) {
                try {
                  controller.close();
                } catch {}
                return;
              }
              await Bun.sleep(slowMode ? 150 : 15);
              if (req.signal.aborted) return;
              controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`));
            }
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`));
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }
      return Response.json({
        choices: [{ message: { content: "Answer from local model" }, finish_reason: "stop" }],
      });
    },
  });

  r = await start({ FOLIO_AUTH: "builtin", FOLIO_MODEL_SECRET: "m".repeat(32) });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  ownerToken = createAgentToken(r.srv.db, "pub", "bob");
  bobCookie = await signInCookie("bob");

  const provider = addInstanceProvider(r.srv.db, r.cfg, {
    name: "local-box",
    baseUrl: `http://127.0.0.1:${mockProvider.port}/v1`,
    api: "openai-chat",
  });
  setDefaultChoice(r.srv.db, "default", { providerId: provider.id, model: "demo-7b", level: null });

  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
  mockProvider?.stop(true);
});

describe("sample + permissions E2E", () => {
  test("consent prompt -> complete -> stream -> abort -> revoke via Permissions dialog", async () => {
    const auth = { Authorization: `Bearer ${ownerToken}` };
    const id = await publish(r, SAMPLE_PAGE, { capabilities: JSON.stringify({ sample: {} }) }, {}, auth);
    const plainId = await publish(r, SAMPLE_PAGE, {}, {}, auth);

    const ctx = await contextFor(bobCookie);
    try {
      // Plain page hides the Permissions button, resolves sample to null, and refuses manage().
      const plain = await openFrame(ctx, plainId);
      expect(await plain.page.$eval("#folio-permissions", (el) => (el as HTMLButtonElement).hidden)).toBe(true);
      expect(await plain.frame.evaluate(() => (window as any).__sample === null)).toBe(true);
      const plainManage = await plain.frame.evaluate(async () => {
        try {
          await (window as any).__perms.manage();
          return { ok: true };
        } catch (err: any) {
          return { ok: false, code: err.code };
        }
      });
      expect(plainManage).toEqual({ ok: false, code: "unavailable" });
      await plain.page.close();

      // Page declaring sample shows Permissions button and starts in "prompt" state.
      const { page, frame } = await openFrame(ctx, id);
      await until("Permissions button visible", () =>
        page.$eval("#folio-permissions", (el) => !(el as HTMLButtonElement).hidden));
      expect(await frame.evaluate(() => (window as any).__perms.state("sample"))).toBe("prompt");

      // Aborting while the consent dialog is open resolves aborted immediately and closes the modal.
      const abortedConsent = await frame.evaluate(async () => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 120);
        try {
          await (window as any).__sample.complete({ prompt: "Wait", signal: ac.signal });
          return { ok: true };
        } catch (err: any) {
          return { ok: false, code: err.code };
        }
      });
      expect(abortedConsent).toEqual({ ok: false, code: "aborted" });
      await until("consent dialog auto-closed after abort", () =>
        page.$eval("#folio-consent-dialog", (el) => !(el as HTMLDialogElement).open));

      // Calling complete() triggers the consent dialog with model info; clicking Allow completes the call.
      const completePromise = frame.evaluate(() => (window as any).__sample.complete("Say hello"));
      await until("consent dialog open", () =>
        page.$eval("#folio-consent-dialog", (el) => (el as HTMLDialogElement).open));
      const detailText = await page.$eval("#folio-consent-detail", (el) => el.textContent ?? "");
      expect(detailText).toContain("demo-7b");
      expect(detailText).toContain("local-box");
      await page.click('#folio-consent-dialog button[value="granted"]');

      const completed = await completePromise;
      expect(completed).toEqual({ text: "Answer from local model", finishReason: "stop", model: "demo-7b" });
      expect(await frame.evaluate(() => (window as any).__perms.state("sample"))).toBe("granted");

      // Streaming receives ordered deltas with zero second prompt.
      slowMode = false;
      const streamed = await frame.evaluate(async () => {
        const deltas: string[] = [];
        const res = await (window as any).__sample.stream("Stream me", (c: { delta: string }) => deltas.push(c.delta));
        return { deltas, res };
      });
      expect(streamed.deltas).toEqual(["Hello, ", "TraceFolio", "!"]);
      expect(streamed.res).toEqual({ text: "Hello, TraceFolio!", finishReason: "stop", model: "demo-7b" });

      // Client-side AbortSignal cancels a slow stream cleanly with code "aborted".
      slowMode = true;
      const aborted = await frame.evaluate(async () => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 80);
        try {
          await (window as any).__sample.stream({ prompt: "Slow", signal: ac.signal });
          return { ok: true };
        } catch (err: any) {
          return { ok: false, code: err.code };
        }
      });
      expect(aborted).toEqual({ ok: false, code: "aborted" });

      // permissions.manage() opens the Permissions dialog; clicking Deny blocks future calls without prompting.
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

      expect(await frame.evaluate(() => (window as any).__perms.state("sample"))).toBe("denied");
      const denied = await frame.evaluate(async () => {
        try {
          await (window as any).__sample.complete("Blocked");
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
