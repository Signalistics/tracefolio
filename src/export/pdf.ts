// Export: a rendered page as a PDF or a full-page PNG. Both print what the viewer sees, so
// backgrounds are kept and the PNG is 1280 CSS pixels wide.
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { renderPage, showVideoPosters, type LiveScope, type RenderSource, type Viewport } from "./render";

export const PAPERS = ["a4", "letter"] as const;
export type Paper = (typeof PAPERS)[number];

// Paper sizes in CSS pixels (96 to the inch), the unit page.pdf takes.
const PX_PER_INCH = 96;
const PAPER_SIZE: Record<Paper, Viewport> = {
  letter: { width: 8.5 * PX_PER_INCH, height: 11 * PX_PER_INCH },
  a4: { width: (210 / 25.4) * PX_PER_INCH, height: (297 / 25.4) * PX_PER_INCH },
};

// The one page setup every PDF uses. A page's own CSS `@page` margin still wins.
const PAGE_MARGIN_PX = PX_PER_INCH; // 1 inch
const PAGE_MARGIN = `${PAGE_MARGIN_PX}px`;
const PAGE_SETUP = {
  printBackground: true,
  margin: { top: PAGE_MARGIN, right: PAGE_MARGIN, bottom: PAGE_MARGIN, left: PAGE_MARGIN },
};

// A PDF page is laid out in a window the size of the paper inside its margins, the width print lays
// it out at anyway: an app that sizes itself to its window in script then fits the page, where in a
// screen-sized window it would be cut off at the margin.
function printableArea(paper: Paper): Viewport {
  const { width, height } = PAPER_SIZE[paper];
  return { width: Math.floor(width - 2 * PAGE_MARGIN_PX), height: Math.floor(height - 2 * PAGE_MARGIN_PX) };
}

export function exportPdf(db: Database, cfg: Config, src: RenderSource, live: LiveScope, paper: Paper = "letter"): Promise<Uint8Array> {
  return renderPage(db, cfg, src, async (page) => {
    await showVideoPosters(page, db, cfg);
    return page.pdf({ ...PAGE_SETUP, ...PAPER_SIZE[paper] });
  }, live, printableArea(paper));
}

export function exportPng(db: Database, cfg: Config, src: RenderSource, live: LiveScope): Promise<Uint8Array> {
  return renderPage(db, cfg, src, async (page) => {
    await showVideoPosters(page, db, cfg);
    return page.screenshot({ type: "png", fullPage: true });
  }, live);
}
