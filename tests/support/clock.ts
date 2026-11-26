// Test support: time in a browser tab, set from outside the page with puppeteer, so no production code
// reads a test's setting. Both apply to every document the tab loads from then on, frames included.
import type { Page } from "puppeteer-core";

// The page runtime's wait for the viewer shell (runtime/src/bridge.ts HELLO_TIMEOUT_MS, 10 s).
export const HELLO_WAIT_MS = 10_000;

// In documents served from `origin`, a timer set for exactly `fromMs` fires after `toMs`; every other
// timer keeps its own delay.
export async function shortenTimer(page: Page, origin: string, fromMs: number, toMs: number): Promise<void> {
  await page.evaluateOnNewDocument((o, from, to) => {
    if (location.origin !== o) return;
    const real = window.setTimeout.bind(window);
    window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => real(fn, ms === from ? to : ms, ...rest)) as typeof window.setTimeout;
  }, origin, fromMs, toMs);
}

// In documents served from `origin`, Date.now() runs `window.__folioTestClockSkew` ms ahead (0 to begin
// with); `skipAhead` moves it on, as if that much time had passed.
export async function skewableClock(page: Page, origin: string): Promise<void> {
  await page.evaluateOnNewDocument((o) => {
    if (location.origin !== o) return;
    const real = Date.now.bind(Date);
    const w = window as unknown as { __folioTestClockSkew: number };
    w.__folioTestClockSkew = 0;
    Date.now = () => real() + w.__folioTestClockSkew;
  }, origin);
}

export async function skipAhead(page: Page, ms: number): Promise<void> {
  await page.evaluate((by) => {
    (window as unknown as { __folioTestClockSkew: number }).__folioTestClockSkew += by;
  }, ms);
}
