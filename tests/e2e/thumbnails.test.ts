// End-to-end: the gallery card's thumbnail in real headless Chrome. The gallery only displays what the
// list API says (item.thumbnail, the page's `thumbnails`), so these check what a viewer sees.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { GATEWAY, publish, start, stop, type Running } from "../support/servers";

const WAIT_MS = 10_000;
setDefaultTimeout(60_000); // a browser launch for the render, and the gallery's own round trips

let withChrome: Running; // its maker runs, so a publish gets a thumbnail
let notMade: Running; // Chrome is installed but its maker is stopped, so a publish has none yet
let noChrome: Running; // no Chrome at all, so there will never be thumbnails
let browser: Browser;

beforeAll(async () => {
  withChrome = await start({}, undefined, {}, { thumbnails: true });
  notMade = await start();
  noChrome = await start({}, undefined, { which: () => null });
  browser = await puppeteer.launch({ executablePath: withChrome.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(withChrome);
  await stop(notMade);
  await stop(noChrome);
});

// A gallery tab signed in through the gateway (identity on app-origin requests only, as Caddy adds it).
async function openGallery(r: Running): Promise<Page> {
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (req.isInterceptResolutionHandled()) return;
    const toApp = req.url().startsWith(`${r.app}/`);
    void req.continue(toApp ? { headers: { ...req.headers(), ...GATEWAY } } : undefined);
  });
  await page.goto(`${r.app}/`);
  await page.waitForFunction(() => document.querySelectorAll(".card").length >= 1, { timeout: WAIT_MS });
  return page;
}

describe("gallery thumbnails", () => {
  test("a made thumbnail fills the top of the card at 1200:630", async () => {
    const id = await publish(withChrome, "<title>Words</title><h1>Hello</h1><p>Some words.</p>");
    await withChrome.srv.thumbnails.idle();
    const page = await openGallery(withChrome);
    try {
      const first = await page.$eval(".card", (card) => card.firstElementChild?.className);
      expect(first).toBe("card-thumb");
      const img = await page.$eval(".card .card-thumb img", (e) => ({
        loading: e.getAttribute("loading"), alt: e.getAttribute("alt"), src: e.getAttribute("src"),
      }));
      expect(img).toEqual({ loading: "lazy", alt: "", src: `/api/artifacts/${id}/thumbnail/1` });
      await page.waitForFunction(() => {
        const e = document.querySelector<HTMLImageElement>(".card .card-thumb img");
        return e !== null && e.complete && e.naturalWidth > 0;
      }, { timeout: WAIT_MS });
      // Flush with the card's sides, inside its 1px border: the card's padding box is the image's width.
      const size = await page.$eval(".card", (card) => {
        const r = card.querySelector(".card-thumb img")!.getBoundingClientRect();
        return { width: r.width, height: r.height, card: card.clientWidth };
      });
      expect(Math.abs(size.width - size.card)).toBeLessThanOrEqual(1);
      expect(Math.abs(size.height - (size.width * 630) / 1200)).toBeLessThanOrEqual(1);
    } finally {
      await page.close();
    }
  });

  test("a thumbnail not made yet keeps its room, without an image", async () => {
    await publish(notMade, "<title>Later</title><p>not yet</p>");
    const page = await openGallery(notMade);
    try {
      expect(await page.$$eval(".card .card-thumb", (els) => els.length)).toBe(1);
      expect(await page.$$eval(".card .card-thumb img", (els) => els.length)).toBe(0);
      const box = await page.$eval(".card .card-thumb", (e) => e.getBoundingClientRect().height);
      expect(box).toBeGreaterThan(50);
    } finally {
      await page.close();
    }
  });

  test("with no Chrome the card has no thumbnail area", async () => {
    await publish(noChrome, "<title>Plain</title><p>no picture</p>");
    const page = await openGallery(noChrome);
    try {
      expect(await page.$$eval(".card-thumb", (els) => els.length)).toBe(0);
    } finally {
      await page.close();
    }
  });
});
