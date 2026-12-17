// End-to-end: Collections in real headless Chrome.
// Tests creating a collection in Gallery, filing an artifact into it, drilling into /c/<id> with
// breadcrumbs, sharing the collection with another user so they inherit access, and moving via Viewer bar.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import puppeteer, { type Browser, type BrowserContext, type Page } from "puppeteer-core";
import { createAccount, setPassword } from "../../src/domain/accounts";
import { createArtifact } from "../../src/domain/artifacts";
import { start, stop, type Running } from "../support/servers";

const WAIT_MS = 15_000;
const PASSWORD = "correct horse battery";
setDefaultTimeout(45_000);

let r: Running;
let browser: Browser;
let bobCookie: string;
let aliceCookie: string;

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
  createAccount(r.srv.db, { name: "alice", displayName: "Alice", role: "member" });
  await setPassword(r.srv.db, "bob", PASSWORD);
  await setPassword(r.srv.db, "alice", PASSWORD);
  bobCookie = await signInCookie("bob");
  aliceCookie = await signInCookie("alice");
  browser = await puppeteer.launch({ executablePath: r.cfg.chromePath!, headless: true });
});

afterAll(async () => {
  await browser?.close();
  await stop(r);
});

describe("collections E2E", () => {
  test("create collection, file artifact, drill into /c/<id>, share with Alice, and verify Viewer collection control", async () => {
    const art = await createArtifact(r.srv.db, r.cfg, {
      owner: "bob",
      author: "bob",
      page: new TextEncoder().encode("<title>Quarterly Plan</title><h1>Q4 Plan</h1>"),
      files: [],
    });

    const bobCtx = await contextFor(bobCookie);
    const aliceCtx = await contextFor(aliceCookie);
    try {
      const bobPage: Page = await bobCtx.newPage();
      await bobPage.setViewport({ width: 1280, height: 800 });
      await bobPage.goto(`${r.app}/`);

      // Wait for unfiled artifact card
      await bobPage.waitForSelector(".card");

      // Create collection via "+ New collection" button
      await bobPage.click("#folio-new-collection");
      await bobPage.waitForSelector("#folio-collection-dialog[open]");
      await bobPage.type("#folio-col-title", "Planning Docs");
      await bobPage.type("#folio-col-description", "Q4 roadmap and strategy");
      await bobPage.click("#folio-col-submit");

      // Folder card appears above the grid
      await bobPage.waitForSelector(".folder-card");
      const folderTitle = await bobPage.$eval(".folder-card .folder-card-title", (el) => el.textContent);
      expect(folderTitle).toBe("Planning Docs");

      // File the artifact into Planning Docs using the card's File button
      await bobPage.click(`.card[data-artifact-id="${art.id}"] .card-action-btn`);
      await bobPage.waitForSelector("#folio-move-dialog[open]");
      await until("move options loaded", () =>
        bobPage.$$eval("#folio-move-dialog .move-option", (els) => els.some((e) => e.textContent?.includes("Planning Docs"))),
      );
      await bobPage.$$eval("#folio-move-dialog .move-option", (els) => {
        const target = els.find((e) => e.textContent?.includes("Planning Docs")) as HTMLButtonElement | undefined;
        target?.click();
      });

      // Artifact disappears from unfiled root grid and folder count updates to "1 artifact"
      await until("artifact filed into folder", async () => {
        const cardsCount = await bobPage.$$eval(".card", (els) => els.length);
        const meta = await bobPage.$eval(".folder-card .folder-card-meta", (el) => el.textContent);
        return cardsCount === 0 && meta === "1 artifact";
      });

      // Click folder card to drill into /c/<id>
      await bobPage.click(".folder-card .folder-card-link");
      await until("drilled into collection view", () => bobPage.url().includes("/c/"));
      await bobPage.waitForSelector(`.card[data-artifact-id="${art.id}"]`);
      const headerTitle = await bobPage.$eval("#folio-collection-title", (el) => el.textContent);
      expect(headerTitle).toBe("Planning Docs");

      // Share collection with Alice at view level
      await bobPage.click("#folio-collection-share");
      await bobPage.waitForSelector("#folio-collection-share-dialog[open]");
      await bobPage.type("#folio-collection-share-dialog [data-cshare-name]", "alice");
      await bobPage.click("#folio-collection-share-dialog [data-cshare-add]");
      await until("grant saved", () =>
        bobPage.$eval("#folio-collection-share-dialog [data-cshare-status]", (el) => el.textContent === "Saved"),
      );
      await bobPage.click("#folio-collection-share-dialog [data-cshare-close]");

      // Alice opens TraceFolio -> sees Planning Docs in Shared tab -> drills in -> opens artifact -> sees clickable collection link in Viewer
      const alicePage: Page = await aliceCtx.newPage();
      await alicePage.setViewport({ width: 1280, height: 800 });
      await alicePage.goto(`${r.app}/`);
      await alicePage.waitForSelector(".folder-card");
      expect(await alicePage.$eval(".folder-card .folder-card-title", (el) => el.textContent)).toBe("Planning Docs");

      await alicePage.click(".folder-card .folder-card-link");
      await alicePage.waitForSelector(`.card[data-artifact-id="${art.id}"]`);
      await Promise.all([
        alicePage.waitForNavigation({ waitUntil: "domcontentloaded", timeout: WAIT_MS }),
        alicePage.click(`.card[data-artifact-id="${art.id}"] .card-link`),
      ]);
      await until("viewer collection link visible for Alice", () =>
        alicePage.$eval("#folio-collection-link", (el) => !(el as HTMLElement).hidden && (el.textContent ?? "").includes("Planning Docs")),
      );

      // Bob opens the artifact in Viewer -> sees Move button labeled "Planning Docs", opens Share dialog and sees collection inheritance note
      await bobPage.goto(`${r.app}/a/${art.id}`);
      await until("viewer collection button visible for Bob", () =>
        bobPage.$eval("#folio-collection", (el) => !(el as HTMLElement).hidden && (el.textContent ?? "").includes("Planning Docs")),
      );
      await bobPage.click("#folio-share");
      await bobPage.waitForSelector("#folio-share-dialog[open]");
      const note = await bobPage.$eval("#folio-share-collection-note", (el) => ({
        hidden: (el as HTMLElement).hidden,
        text: el.textContent ?? "",
      }));
      expect(note.hidden).toBe(false);
      expect(note.text).toContain("Planning Docs");
      expect(note.text).toContain("inherit access");
    } finally {
      await bobCtx.close();
      await aliceCtx.close();
    }
  });
});
