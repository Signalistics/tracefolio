// Slides structured artifact schema and validator.
import { isObject } from "../../values";
import { bad, optStr, optStrList } from "./common";

// ---- slides ----

export const SLIDE_LAYOUTS = ["title", "bullets", "two-column", "quote", "code", "section"] as const;
export type SlideLayout = (typeof SLIDE_LAYOUTS)[number];
export const SLIDE_THEMES = ["obsidian", "editorial", "cobalt"] as const;
export type SlideTheme = (typeof SLIDE_THEMES)[number];

export type SlideColumn = { heading?: string; bullets?: string[]; body?: string };
export type SlideItem = {
  layout: SlideLayout;
  title: string;
  subtitle?: string;
  bullets?: string[];
  body?: string;
  left?: SlideColumn;
  right?: SlideColumn;
  code?: { language?: string; content: string };
  quote?: { text: string; attribution?: string };
  notes?: string;
};
export type SlidesData = {
  theme: SlideTheme;
  slides: SlideItem[];
};

const MAX_SLIDES = 200;


function parseSlideColumn(v: unknown, field: string): SlideColumn | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObject(v)) bad(`${field} must be an object`);
  return {
    ...(optStr(v.heading, `${field}.heading`, 300) !== undefined ? { heading: optStr(v.heading, `${field}.heading`, 300) } : {}),
    ...(optStrList(v.bullets, `${field}.bullets`) !== undefined ? { bullets: optStrList(v.bullets, `${field}.bullets`) } : {}),
    ...(optStr(v.body, `${field}.body`) !== undefined ? { body: optStr(v.body, `${field}.body`) } : {}),
  };
}

export function parseSlidesData(raw: unknown): SlidesData {
  if (!isObject(raw)) bad('slides data must be an object with a "slides" array');
  const rawTheme = raw.theme ?? "obsidian";
  if (typeof rawTheme !== "string" || !(SLIDE_THEMES as readonly string[]).includes(rawTheme)) {
    bad(`slides theme must be one of ${SLIDE_THEMES.join(", ")}`);
  }
  if (!Array.isArray(raw.slides) || raw.slides.length === 0 || raw.slides.length > MAX_SLIDES) {
    bad(`slides must be an array of 1-${MAX_SLIDES} slide objects`);
  }
  const slides: SlideItem[] = raw.slides.map((item, idx) => {
    if (!isObject(item)) bad(`slide ${idx + 1} must be an object`);
    const layout = item.layout ?? (idx === 0 ? "title" : "bullets");
    if (typeof layout !== "string" || !(SLIDE_LAYOUTS as readonly string[]).includes(layout)) {
      bad(`slide ${idx + 1} layout must be one of ${SLIDE_LAYOUTS.join(", ")}`);
    }
    const title = optStr(item.title, `slide ${idx + 1}.title`, 400) ?? "";
    const out: SlideItem = { layout: layout as SlideLayout, title };
    const subtitle = optStr(item.subtitle, `slide ${idx + 1}.subtitle`, 600);
    if (subtitle !== undefined) out.subtitle = subtitle;
    const bullets = optStrList(item.bullets, `slide ${idx + 1}.bullets`);
    if (bullets !== undefined) out.bullets = bullets;
    const body = optStr(item.body, `slide ${idx + 1}.body`, 12000);
    if (body !== undefined) out.body = body;
    const left = parseSlideColumn(item.left, `slide ${idx + 1}.left`);
    if (left !== undefined) out.left = left;
    const right = parseSlideColumn(item.right, `slide ${idx + 1}.right`);
    if (right !== undefined) out.right = right;
    if (item.code !== undefined && item.code !== null) {
      if (!isObject(item.code) || typeof item.code.content !== "string") {
        bad(`slide ${idx + 1}.code must be {"content": "...", "language"?: "..."}`);
      }
      out.code = {
        content: item.code.content.slice(0, 16000),
        ...(optStr(item.code.language, `slide ${idx + 1}.code.language`, 40) !== undefined
          ? { language: optStr(item.code.language, `slide ${idx + 1}.code.language`, 40) }
          : {}),
      };
    }
    if (item.quote !== undefined && item.quote !== null) {
      if (!isObject(item.quote) || typeof item.quote.text !== "string") {
        bad(`slide ${idx + 1}.quote must be {"text": "...", "attribution"?: "..."}`);
      }
      out.quote = {
        text: item.quote.text.slice(0, 2000),
        ...(optStr(item.quote.attribution, `slide ${idx + 1}.quote.attribution`, 300) !== undefined
          ? { attribution: optStr(item.quote.attribution, `slide ${idx + 1}.quote.attribution`, 300) }
          : {}),
      };
    }
    const notes = optStr(item.notes, `slide ${idx + 1}.notes`, 8000);
    if (notes !== undefined) out.notes = notes;
    return out;
  });
  return { theme: rawTheme as SlideTheme, slides };
}

