// End-to-end: device sensors (`camera`, `location`, `screen`, `motion`) in real headless Chrome.
// Verifies per-artifact consent, real fake-camera photo + streaming, viewer bar Stop control,
// CDP geolocation current + watch + live revoke, DeviceMotion/DeviceOrientation forwarding,
// screen capture + stream + track-end teardown, and Permissions-Policy isolation in the iframe.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Frame, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { createAgentToken } from "../../src/domain/tokens";
import { publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(45_000);

let r: Running;
let browser: Browser;
let ownerToken: string;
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
  await ctx.overridePermissions(r.app, ["geolocation", "camera", "accelerometer", "gyroscope", "magnetometer"]);
  return ctx;
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const SENSORS_PAGE = `<!doctype html><title>Sensors E2E</title><script>
  window.__ready = false;
  window.__caps = {};
  Promise.all([
    claude.use("camera"),
    claude.use("location"),
    claude.use("screen"),
    claude.use("motion"),
    claude.use("permissions"),
  ]).then(([camera, location, screen, motion, permissions]) => {
    window.__caps = { camera, location, screen, motion, permissions };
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
  r = await start({ FOLIO_AUTH: "builtin" });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  ownerToken = createAgentToken(r.srv.db, "pub", "bob");
  bobCookie = await signInCookie("bob");

  browser = await puppeteer.launch({
    executablePath: r.cfg.chromePath!,
    headless: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
});

describe("device sensors E2E", () => {
  test("camera, location, motion, and screen capture with consent, live Stop bar, and live revocation", async () => {
    const auth = { Authorization: `Bearer ${ownerToken}` };
    const id = await publish(
      r,
      SENSORS_PAGE,
      { capabilities: JSON.stringify({ camera: {}, location: {}, screen: {}, motion: {} }) },
      {},
      auth,
    );
    const plainId = await publish(r, SENSORS_PAGE, {}, {}, auth);

    const ctx = await contextFor(bobCookie);
    try {
      // Undeclared artifact gets null for all four sensors.
      const plain = await openFrame(ctx, plainId);
      expect(await plain.page.$eval("#folio-permissions", (el) => (el as HTMLButtonElement).hidden)).toBe(true);
      expect(
        await plain.frame.evaluate(() => {
          const c = (window as any).__caps;
          return [c.camera, c.location, c.screen, c.motion];
        }),
      ).toEqual([null, null, null, null]);
      await plain.page.close();

      const { page, frame } = await openFrame(ctx, id);
      await page.setGeolocation({ latitude: 37.7749, longitude: -122.4194, accuracy: 12 });
      await until("Permissions button visible", () =>
        page.$eval("#folio-permissions", (el) => !(el as HTMLButtonElement).hidden));

      // Verify sandboxed iframe cannot touch geolocation directly (Permissions-Policy: geolocation=()).
      const directGeoBlocked = await frame.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            if (!navigator.geolocation) return resolve(true);
            navigator.geolocation.getCurrentPosition(
              () => resolve(false),
              () => resolve(true),
              { timeout: 1500 },
            );
          }),
      );
      expect(directGeoBlocked).toBe(true);

      // ---- 1. Camera: consent -> photo() -> stream() -> duplicate rejected -> shell Stop ----
      const photoPromise = frame.evaluate(async () => {
        const res = await (window as any).__caps.camera.photo({ format: "png", maxWidth: 320 });
        return { isBlob: res.blob instanceof Blob, size: res.blob.size, width: res.width, height: res.height, contentType: res.contentType };
      });
      await until("camera consent dialog open", () =>
        page.$eval("#folio-consent-dialog", (el) => (el as HTMLDialogElement).open));
      expect(await page.$eval("#folio-consent-heading", (el) => el.textContent ?? "")).toContain("camera");
      await page.click('#folio-consent-dialog button[value="granted"]');

      const photo = await photoPromise;
      expect(photo.isBlob).toBe(true);
      expect(photo.size).toBeGreaterThan(100);
      expect(photo.width).toBeGreaterThan(0);
      expect(photo.width).toBeLessThanOrEqual(320);
      expect(photo.contentType).toBe("image/png");
      expect(await page.$eval("#folio-sensor-bar", (el) => Boolean((el as HTMLElement).hidden))).toBe(true);

      const camStreamStarted = await frame.evaluate(async () => {
        const s = await (window as any).__caps.camera.stream({ fps: 10, maxWidth: 240 });
        (window as any).__camFrames = [];
        s.onFrame((f: any) => (window as any).__camFrames.push({ size: f.blob.size, width: f.width }));
        (window as any).__camStream = s;
        // Concurrent second stream is rejected with rate_limited.
        let dupCode: string | null = null;
        try {
          await (window as any).__caps.camera.stream();
        } catch (err: any) {
          dupCode = err.code;
        }
        return { active: s.active, dupCode };
      });
      expect(camStreamStarted).toEqual({ active: true, dupCode: "rate_limited" });
      await until("sensor bar shows Camera", () =>
        page.$eval("#folio-sensor-bar", (el) => !(el as HTMLElement).hidden && (el.textContent ?? "").includes("Camera")));
      await until("camera frames delivered", () => frame.evaluate(() => (window as any).__camFrames.length >= 2));

      // Clicking the viewer bar Stop button ends the stream cleanly and hides the bar.
      const camDonePromise = frame.evaluate(async () => {
        await (window as any).__camStream.done;
        return (window as any).__camStream.active;
      });
      await page.click("#folio-sensor-stop");
      expect(await camDonePromise).toBe(false);
      await until("sensor bar hidden after camera stop", () =>
        page.$eval("#folio-sensor-bar", (el) => Boolean((el as HTMLElement).hidden)));

      // ---- 2. Location: consent -> current() -> watch() -> live revoke via Permissions ----
      const locPromise = frame.evaluate(() => (window as any).__caps.location.current({ highAccuracy: true }));
      await until("location consent dialog open", () =>
        page.$eval("#folio-consent-dialog", (el) => (el as HTMLDialogElement).open));
      expect(await page.$eval("#folio-consent-heading", (el) => el.textContent ?? "")).toContain("location");
      await page.click('#folio-consent-dialog button[value="granted"]');

      const loc = await locPromise;
      expect(loc.latitude).toBeCloseTo(37.7749, 3);
      expect(loc.longitude).toBeCloseTo(-122.4194, 3);
      expect(loc.accuracy).toBe(12);

      await frame.evaluate(async () => {
        (window as any).__locReadings = [];
        (window as any).__locErrors = [];
        (window as any).__locWatch = await (window as any).__caps.location.watch(
          (reading: any) => (window as any).__locReadings.push(reading),
          { onError: (err: any) => (window as any).__locErrors.push(err.code) },
        );
      });
      await until("sensor bar shows Location", () =>
        page.$eval("#folio-sensor-bar", (el) => !(el as HTMLElement).hidden && (el.textContent ?? "").includes("Location")));
      await page.setGeolocation({ latitude: 40.7128, longitude: -74.006, accuracy: 8 });
      await until("updated location received", () =>
        frame.evaluate(() => (window as any).__locReadings.some((x: any) => Math.abs(x.latitude - 40.7128) < 0.01)));

      // Revoke location via Permissions dialog while watching -> watch stops with not_granted.
      await page.click("#folio-permissions");
      await until("permissions dialog open", () =>
        page.$eval("#folio-permissions-dialog", (el) => (el as HTMLDialogElement).open));
      await page.evaluate(() => {
        const rows = [...document.querySelectorAll("#folio-permissions-list .perm-row")];
        const locRow = rows.find((row) => (row.textContent ?? "").includes("Location"));
        const deny = [...(locRow?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Deny") as HTMLButtonElement | undefined;
        deny?.click();
      });
      await until("location watch revoked", () =>
        frame.evaluate(() => !(window as any).__locWatch.active && (window as any).__locErrors.includes("not_granted")));
      await until("sensor bar hidden after location revoke", () =>
        page.$eval("#folio-sensor-bar", (el) => Boolean((el as HTMLElement).hidden)));
      await page.click("#folio-permissions-close");

      // ---- 3. Motion: consent -> watch() -> synthetic shell events -> stop() ----
      const motionPromise = frame.evaluate(async () => {
        try {
          (window as any).__motionReadings = [];
          (window as any).__motionWatch = await (window as any).__caps.motion.watch(
            (reading: any) => (window as any).__motionReadings.push(reading),
            { rateHz: 60 },
          );
          return { ok: true, active: (window as any).__motionWatch.active };
        } catch (err: any) {
          return { ok: false, err };
        }
      });
      await until("motion consent dialog open", () =>
        page.$eval("#folio-consent-dialog", (el) => (el as HTMLDialogElement).open));
      expect(await page.$eval("#folio-consent-heading", (el) => el.textContent ?? "")).toContain("motion");
      await page.click('#folio-consent-dialog button[value="granted"]');
      expect(await motionPromise).toEqual({ ok: true, active: true });
      await until("sensor bar shows Motion", () =>
        page.$eval("#folio-sensor-bar", (el) => !(el as HTMLElement).hidden && (el.textContent ?? "").includes("Motion")));

      await page.evaluate(() => {
        window.dispatchEvent(new DeviceOrientationEvent("deviceorientation", { alpha: 90, beta: 15, gamma: -5, absolute: true }));
      });
      await until("motion reading received", () =>
        frame.evaluate(() => (window as any).__motionReadings.length >= 1));
      const reading = await frame.evaluate(() => (window as any).__motionReadings[0]);
      expect(reading.orientation).toEqual({ alpha: 90, beta: 15, gamma: -5, absolute: true });

      await frame.evaluate(() => (window as any).__motionWatch.stop());
      await until("sensor bar hidden after motion stop", () =>
        page.$eval("#folio-sensor-bar", (el) => Boolean((el as HTMLElement).hidden)));

      // ---- 4. Screen: consent -> capture() -> stream() -> track ended teardown ----
      await page.evaluate(() => {
        (window as any).__lastDisplayStream = null;
        navigator.mediaDevices.getDisplayMedia = async () => {
          const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
          (window as any).__lastDisplayStream = s;
          return s;
        };
      });

      const screenCapPromise = frame.evaluate(async () => {
        const f = await (window as any).__caps.screen.capture({ format: "jpeg", maxWidth: 320 });
        return { isBlob: f.blob instanceof Blob, size: f.blob.size, width: f.width, contentType: f.contentType };
      });
      await until("screen consent dialog open", () =>
        page.$eval("#folio-consent-dialog", (el) => (el as HTMLDialogElement).open));
      expect(await page.$eval("#folio-consent-heading", (el) => el.textContent ?? "")).toContain("screen");
      await page.click('#folio-consent-dialog button[value="granted"]');

      const screenCap = await screenCapPromise;
      expect(screenCap.isBlob).toBe(true);
      expect(screenCap.size).toBeGreaterThan(100);
      expect(screenCap.width).toBeLessThanOrEqual(320);
      expect(screenCap.contentType).toBe("image/jpeg");

      await frame.evaluate(async () => {
        (window as any).__screenFrames = [];
        const s = await (window as any).__caps.screen.stream({ fps: 10, maxWidth: 240 });
        s.onFrame((f: any) => (window as any).__screenFrames.push(f.blob.size));
        (window as any).__screenStream = s;
      });
      await until("sensor bar shows Screen", () =>
        page.$eval("#folio-sensor-bar", (el) => !(el as HTMLElement).hidden && (el.textContent ?? "").includes("Screen")));
      await until("screen frame delivered", () => frame.evaluate(() => (window as any).__screenFrames.length >= 1));

      // Simulate user clicking the browser's own "Stop sharing" button (track ended).
      const screenDone = frame.evaluate(async () => {
        await (window as any).__screenStream.done;
        return (window as any).__screenStream.active;
      });
      await page.evaluate(() => {
        const s = (window as any).__lastDisplayStream as MediaStream;
        for (const t of s.getTracks()) {
          t.stop();
          t.dispatchEvent(new Event("ended"));
        }
      });
      expect(await screenDone).toBe(false);
      await until("sensor bar hidden after screen track ended", () =>
        page.$eval("#folio-sensor-bar", (el) => Boolean((el as HTMLElement).hidden)));

      // ---- 5. AbortSignal mid-stream, invalid options, and reload teardown ----
      const abortedStream = await frame.evaluate(async () => {
        const ac = new AbortController();
        const s = await (window as any).__caps.camera.stream({ fps: 5, signal: ac.signal });
        const done = s.done.then(
          () => ({ ok: true }),
          (err: any) => ({ ok: false, code: err.code }),
        );
        ac.abort();
        return { active: s.active, outcome: await done };
      });
      expect(abortedStream).toEqual({ active: false, outcome: { ok: false, code: "aborted" } });
      await until("sensor bar hidden after AbortSignal", () =>
        page.$eval("#folio-sensor-bar", (el) => Boolean((el as HTMLElement).hidden)));

      const badOpts = await frame.evaluate(async () => {
        const catchCode = async (fn: () => Promise<unknown>) => {
          try {
            await fn();
            return null;
          } catch (err: any) {
            return err.code;
          }
        };
        return {
          screenFacing: await catchCode(() => (window as any).__caps.screen.capture({ facingMode: "user" })),
          nonPlain: await catchCode(() => (window as any).__caps.camera.photo(new Date())),
          badRate: await catchCode(() => (window as any).__caps.motion.watch(() => {}, { rateHz: 999 })),
        };
      });
      expect(badOpts).toEqual({
        screenFacing: "invalid_argument",
        nonPlain: "invalid_argument",
        badRate: "invalid_argument",
      });

      // Reload button cuts an active camera stream immediately.
      await frame.evaluate(async () => {
        (window as any).__reloadCam = await (window as any).__caps.camera.stream({ fps: 5 });
      });
      await until("sensor bar visible before reload", () =>
        page.$eval("#folio-sensor-bar", (el) => !(el as HTMLElement).hidden));
      await page.click("#folio-reload");
      await until("sensor bar hidden on reload", () =>
        page.$eval("#folio-sensor-bar", (el) => Boolean((el as HTMLElement).hidden)));
    } finally {
      await ctx.close();
    }
  });
});
