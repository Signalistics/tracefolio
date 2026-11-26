// Export: draws one thumbnail of one version. The version is rendered as nobody (no live scope, so no
// one's saved storage and no disabled-user check: every viewer sees the result), in a 1200 x 630
// window. If the page shows a good picture that Folio stores for it, that picture is scaled to cover
// the thumbnail; otherwise the top of the page, as laid out in that window, is the thumbnail. Which
// picture is good, and the thumbnail's size, are the rule's (domain/thumbnails.ts), not decided here.
import type { Database } from "bun:sqlite";
import type { Page } from "puppeteer-core";
import type { Config } from "../config";
import { accessEpoch, getArtifact, getVersion, NotFoundError } from "../domain/artifacts";
import { baseType } from "../domain/mediatype";
import { THUMB_HEIGHT, THUMB_WIDTH, rankImages, type ImageCandidate, type ThumbSource } from "../domain/thumbnails";
import { issueViewToken } from "../domain/viewtoken";
import { RENDER_LINK_TTL_SEC } from "./index";
import { renderPage, showVideoPosters } from "./render";
import { exportReader, type ExportReader } from "./stored";

const WEBP_QUALITY = 80;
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
    const file = await reader.read(candidate.url, page.url());
    const type = file === null ? "" : baseType(file.type);
    if (file === null || !type.startsWith("image/") || type === "image/svg+xml") continue;
    return `data:${type};base64,${Buffer.from(file.bytes).toString("base64")}`;
  }
  return null;
}

// The picture scaled to cover the thumbnail and centred, drawn in a second page of the same browser.
// It gets a context of its own: the render's context closes any window the page opens. Nothing on it
// is external (the picture is part of the document), so it needs no request guard. Null when the
// browser cannot draw it.
async function coverPicture(page: Page, picture: string): Promise<Uint8Array | null> {
  const context = await page.browser().createBrowserContext();
  try {
    const canvas = await context.newPage();
    await canvas.setViewport({ width: THUMB_WIDTH, height: THUMB_HEIGHT });
    await canvas.setContent(
      `<!doctype html><body style="margin:0"><img id="p" src="${picture}" ` +
      `style="display:block;width:${THUMB_WIDTH}px;height:${THUMB_HEIGHT}px;object-fit:cover;object-position:center"></body>`,
    );
    const drawn = await canvas.evaluate(() => (document.getElementById("p") as HTMLImageElement).decode().then(() => true, () => false));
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
  const src = () => {
    const { token } = issueViewToken(cfg, {
      artifactId, version, user: artifact.owner, epoch: accessEpoch(db, artifactId), ttlSec: RENDER_LINK_TTL_SEC,
    });
    return `${cfg.publicContentOrigin}/v/${token}/index.html`;
  };
  return renderPage(db, cfg, src, async (page) => {
    await showVideoPosters(page, db, cfg);
    const picture = await bestPicture(page, reader);
    const covered = picture === null ? null : await coverPicture(page, picture);
    if (covered !== null) return { bytes: covered, source: "image" as const };
    return { bytes: await page.screenshot(WEBP), source: "page" as const };
  }, undefined, { width: THUMB_WIDTH, height: THUMB_HEIGHT });
}
