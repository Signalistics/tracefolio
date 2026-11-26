// Page skeleton, title and HTML text: pure string rules for how a page is shaped.
// The skeleton has the same shape as claude.ai's, so pages written for the Artifact tool render the same.

const HEAD =
  '<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><style>*{box-sizing:border-box}body{margin:0}</style></head><body>';
const TAIL = "</body></html>";

const FULL_DOCUMENT = /^[\s﻿]*<!doctype/i;

// Whether the page is a whole document: it starts with a doctype.
export function isWholeDocument(html: string): boolean {
  return FULL_DOCUMENT.test(html);
}

// A document that already starts with a doctype is returned unchanged, so a page that
// republishes itself never nests skeletons.
export function wrapPage(html: string): string {
  return isWholeDocument(html) ? html : `${HEAD}${html}${TAIL}`;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
};

// Text made safe to put in HTML, as element content or a quoted attribute value.
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// One pass, so "&amp;lt;" decodes to "&lt;" and not "<".
export function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot));/gi, (whole, hex, dec, name) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

// First <title> anywhere: pages written for the Artifact tool put it inside the body.
export function pageTitle(html: string, fallback: string): string {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (!match) return fallback;
  const title = decodeEntities(match[1]!).replace(/\s+/g, " ").trim();
  return title === "" ? fallback : title;
}
