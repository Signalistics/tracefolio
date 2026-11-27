// Export: draws one thumbnail of one version. The version is rendered as nobody (no live scope, so no
// one's saved storage and no disabled-user check: every viewer sees the result), in a 1200 x 630
// window. If the page shows a good picture that Folio stores for it, that picture is scaled to cover
// the thumbnail; otherwise the top of the page, as laid out in that window, is the thumbnail. Which
// picture is good, and the thumbnail's size, are the rule's (domain/thumbnails.ts), not decided here.
// startThumbnails is the background maker: it draws every current version that still wants one, one
// at a time, in the export queue.
import type { Database } from "bun:sqlite";
import type { Page } from "puppeteer-core";
import type { Config } from "../config";
import { getArtifact, getVersion, NotFoundError } from "../domain/artifacts";
import { baseType, isBareType } from "../domain/mediatype";
import {
  THUMB_HEIGHT, THUMB_WIDTH, nextPendingThumb, rankImages, recordThumb, recordThumbFailure, stillCurrent,
  type ImageCandidate, type PendingThumb, type ThumbSource,
} from "../domain/thumbnails";
import { currentVersion } from "../domain/updates";
import { putBlob } from "../store/blobs";
import { ExportBusyError, enterExportQueue } from "./queue";
import { renderLink } from "./renderlink";
import { RenderFailedError, renderPage, rendererAvailable, showVideoPosters } from "./render";
import { exportReader, type ExportReader } from "./stored";

const WEBP_QUALITY = 80;
const BUSY_RETRY_MS = 60_000; // the export queue was full: people's exports go first
const MAX_THUMB_IMAGE_BYTES = 16 * 2 ** 20; // a picture past this is not a candidate: it travels base64 through the browser protocol
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const WEBP = { type: "webp", quality: WEBP_QUALITY } as const;

// Runs in the page: its visible pictures (an <img>, or a <video>'s poster) in document order, as the
// browser sees them. A poster is measured by loading it. A picture drawn from an SVG is left out.
async function pagePictures(): Promise<ImageCandidate[]> {
  const isSvg = (url: string) => /^data:image\/svg\+xml/i.test(url) || /\.svg$/i.test(new URL(url, document.baseURI).pathname);
  const out: ImageCandidate[] = [];
  const elements = Array.from(document.querySelectorAll<HTMLImageElement | HTMLVideoElement>("img, video[poster]"));
  for (const [order, el] of elements.entries()) {
    if (!el.checkVisibility()) continue;
    const box = el.getBoundingClientRect();
    let url: string;
    let naturalWidth: number;
    let naturalHeight: number;
    if (el instanceof HTMLImageElement) {
      url = el.currentSrc;
      ({ naturalWidth, naturalHeight } = el);
    } else {
      url = new URL(el.poster, document.baseURI).href;
      const poster = new Image();
      poster.src = url;
      await poster.decode().catch(() => undefined);
      ({ naturalWidth, naturalHeight } = poster);
    }
    if (url === "" || naturalWidth === 0 || isSvg(url)) continue;
    out.push({ url, naturalWidth, naturalHeight, drawnWidth: box.width, drawnHeight: box.height, order });
  }
  return out;
}

// The best picture whose file this version stores, as a data: URI the browser can draw, or null.
async function bestPicture(page: Page, reader: ExportReader): Promise<string | null> {
  const ranked = rankImages(await page.evaluate(pagePictures));
  for (const candidate of ranked) {
    const file = await reader.read(candidate.url, page.url(), MAX_THUMB_IMAGE_BYTES);
    // A data: URI's type is whatever the page wrote before its first , or ;, so it must be a plain
    // type/subtype before it is trusted. (A data: URI is not sized by the reader.)
    if (file === null || !isBareType(file.type) || file.bytes.length > MAX_THUMB_IMAGE_BYTES) continue;
    const type = baseType(file.type);
    if (!type.startsWith("image/") || type === "image/svg+xml") continue;
    return `data:${type};base64,${Buffer.from(file.bytes).toString("base64")}`;
  }
  return null;
}

// The picture scaled to cover the thumbnail and centred, drawn in a second page of the same browser.
// It gets a context of its own: the render's context closes any window the page opens. Nothing on it
// is external (the picture is part of the document), so it needs no request guard. The markup holds
// no page data: the picture is set from here, never written into the HTML. Null when the browser
// cannot draw it.
async function coverPicture(page: Page, picture: string): Promise<Uint8Array | null> {
  const context = await page.browser().createBrowserContext();
  try {
    const canvas = await context.newPage();
    await canvas.setViewport({ width: THUMB_WIDTH, height: THUMB_HEIGHT });
    await canvas.setContent(
      `<!doctype html><body style="margin:0"><img id="p" ` +
      `style="display:block;width:${THUMB_WIDTH}px;height:${THUMB_HEIGHT}px;object-fit:cover;object-position:center"></body>`,
    );
    const drawn = await canvas.evaluate((src) => {
      const img = document.getElementById("p") as HTMLImageElement;
      img.src = src;
      return img.decode().then(() => true, () => false);
    }, picture);
    return drawn ? await canvas.screenshot(WEBP) : null;
  } finally {
    await context.close().catch(() => undefined);
  }
}

export async function makeThumbnail(
  db: Database, cfg: Config, artifactId: string, version: number,
): Promise<{ bytes: Uint8Array; source: ThumbSource }> {
  const artifact = getArtifact(db, artifactId);
  const record = getVersion(db, artifactId, version);
  if (!artifact || !record) throw new NotFoundError(artifactId);
  const reader = exportReader(db, cfg, artifactId, record);
  // The link names the owner only so that it is a valid link; the render is anonymous.
  const src = renderLink(db, cfg, artifactId, version, artifact.owner);
  return renderPage(db, cfg, src, async (page) => {
    await showVideoPosters(page, db, cfg);
    const picture = await bestPicture(page, reader);
    const covered = picture === null ? null : await coverPicture(page, picture);
    if (covered !== null) return { bytes: covered, source: "image" as const };
    return { bytes: await page.screenshot(WEBP), source: "page" as const };
  }, undefined, { width: THUMB_WIDTH, height: THUMB_HEIGHT });
}

export type ThumbnailMaker = {
  wake(): void; // there may be a new version to draw
  available(): boolean; // whether this install can draw thumbnails now
  stop(): Promise<void>; // ends after the render in progress, if any; wake() does nothing after it
  idle(): Promise<void>; // resolves once the maker is not working (nothing pending, or it cannot)
};

// Starts the backfill at once. A render that failed because of the page is recorded against `running`
// (this TraceFolio version), so it is tried again only under another one. Nothing else is recorded:
// a browser that will not start, the server stopping, a full queue, a version that is no longer the
// current one (replaced, trashed or gone). A version that fails in any other way is logged and passed
// over until the process restarts, so one odd page never holds up the pages behind it.
export function startThumbnails(db: Database, cfg: Config, running: string = currentVersion()): ThumbnailMaker {
  const available = () => rendererAvailable(cfg);
  let stopping = false;
  let loop: Promise<void> | null = null;
  let wokenWhileRunning = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  const passedOver: PendingThumb[] = [];

  const makeOne = async ({ artifactId, version }: PendingThumb): Promise<void> => {
    try {
      const { bytes, source } = await makeThumbnail(db, cfg, artifactId, version);
      const { sha } = await putBlob(cfg.dataDir, bytes);
      // Even if a newer version arrived meanwhile: this picture is still right for this version.
      recordThumb(db, artifactId, version, sha, source);
    } catch (err) {
      if (!(err instanceof RenderFailedError)) throw err;
      if (!stopping && stillCurrent(db, artifactId, version)) recordThumbFailure(db, artifactId, version, running, err.message, new Date());
    }
  };

  // One render at a time until nothing is pending. Returns early when the queue is full (and comes
  // back later), the maker is stopping (a render torn down by the stop says nothing), or Chrome would
  // not start; throws on anything unexpected that is not one version's.
  const run = async (): Promise<void> => {
    while (!stopping && available()) {
      const next = nextPendingThumb(db, running, passedOver);
      if (next === null) return;
      let leave: () => void;
      try {
        leave = await enterExportQueue();
      } catch (err) {
        if (!(err instanceof ExportBusyError)) throw err;
        retry = setTimeout(wake, BUSY_RETRY_MS);
        retry.unref();
        return;
      }
      try {
        if (stopping) return;
        await makeOne(next);
      } catch (err) {
        if (stopping || !available()) return;
        console.error(`thumbnail of ${next.artifactId} v${next.version} failed; passed over until restart:`, messageOf(err));
        passedOver.push(next);
      } finally {
        leave();
      }
    }
  };

  // An unexpected error stops the maker until the next wake. A browser that would not start has
  // already turned available() off (and said so), so that wake does nothing until a launch works.
  function wake(): void {
    if (stopping) return;
    if (retry !== null) clearTimeout(retry);
    retry = null;
    if (loop !== null) {
      wokenWhileRunning = true;
      return;
    }
    wokenWhileRunning = false;
    loop = run()
      .catch((err) => console.error("thumbnails stopped:", messageOf(err)))
      .finally(() => {
        loop = null;
        if (wokenWhileRunning) wake();
      });
  }

  const idle = async (): Promise<void> => {
    while (loop !== null) await loop;
  };

  wake();
  return {
    wake,
    available,
    idle,
    stop: () => {
      stopping = true;
      if (retry !== null) clearTimeout(retry);
      retry = null;
      return idle();
    },
  };
}
