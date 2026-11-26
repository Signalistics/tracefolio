// Export: the rendered page as Markdown. The DOM is taken after the page has run (so script-built
// content is included) and converted server-side with GitHub-flavored rules. Pictures, video
// posters and CSS background images are read from Folio's own storage into media/, and a <video>
// becomes a link to its file; with no media the result is the text alone. A file too big to pack
// stays a link to where it lives, and the output says so.
import type { Database } from "bun:sqlite";
import { zipSync } from "fflate";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import type { Config } from "../config";
import { NotFoundError, getVersion } from "../domain/artifacts";
import { extensionFor, isTextType } from "../domain/mediatype";
import { renderPage, type LiveScope, type RenderSource } from "./render";
import { budgetNote, exportReader } from "./stored";

export type MarkdownExport = { kind: "md"; text: string } | { kind: "zip"; bytes: Uint8Array };

const MAX_NAME = 80;
const RAW_ATTRIBUTE = "data-folio-raw";

// Runs in the page. Turns CSS background images into <img> elements, makes every picture and video
// address absolute (remembering the address as written), and returns the addresses to fetch.
function prepareMedia(rawAttribute: string): string[] {
  const urls = new Set<string>();
  const note = (el: Element, name: string, value: string | null | undefined, written = el.getAttribute(name)) => {
    if (!value) return;
    el.setAttribute(rawAttribute + (name === "poster" ? "-poster" : ""), written ?? "");
    el.setAttribute(name, value);
    urls.add(value);
  };
  const skip = new Set(["HEAD", "SCRIPT", "STYLE", "SVG", "NOSCRIPT", "TEMPLATE", "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "UL", "OL", "SELECT"]);
  for (const el of Array.from(document.querySelectorAll("*"))) {
    if (skip.has(el.tagName.toUpperCase()) || el.closest("head, svg")) continue;
    const background = getComputedStyle(el).backgroundImage;
    if (!background || background === "none") continue;
    for (const m of background.matchAll(/url\((?:"([^"]*)"|'([^']*)'|([^)]*))\)/g)) {
      const url = m[1] ?? m[2] ?? m[3];
      if (!url) continue;
      const img = document.createElement("img");
      img.alt = "";
      img.setAttribute("src", url);
      el.prepend(img);
    }
  }
  for (const img of Array.from(document.querySelectorAll("img"))) note(img, "src", img.currentSrc || img.src);
  for (const video of Array.from(document.querySelectorAll("video"))) {
    note(video, "poster", video.poster);
    const child = video.querySelector("source");
    const source = video.currentSrc || video.src || child?.src;
    note(video, "src", source, video.getAttribute("src") ?? child?.getAttribute("src"));
    // Turndown skips an element with no text as blank, and a video has none: this keeps it in the walk.
    if (!video.textContent?.trim()) video.append("video");
  }
  return [...urls];
}

// "media/<n>-<name>": n keeps two files of the same name apart, the name is made safe as a path.
function mediaName(n: number, url: string, type: string): string {
  let name = "";
  if (!url.startsWith("data:")) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "");
    } catch {
      name = "";
    }
  }
  name = name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, MAX_NAME) || "file";
  const extension = extensionFor(type);
  if (extension !== null && !/\.[A-Za-z0-9]+$/.test(name)) name += `.${extension}`;
  return `media/${n}-${name}`;
}

function converter(files: Map<string, string>): TurndownService {
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  td.use(gfm);
  td.remove(["script", "style", "title", "meta", "link", "noscript", "template"]);
  // A file that was saved is linked as saved; one that could not be read keeps the address the page gave it.
  const target = (node: Element, name: string): string | null => {
    const absolute = node.getAttribute(name);
    if (!absolute) return null;
    return files.get(absolute) ?? node.getAttribute(RAW_ATTRIBUTE + (name === "poster" ? "-poster" : "")) ?? absolute;
  };
  const escapeTitle = (s: string) => s.replace(/"/g, '\\"');
  td.addRule("picture", {
    filter: "img",
    replacement: (_content, node) => {
      const el = node as Element;
      const src = target(el, "src");
      if (src === null) return "";
      const title = el.getAttribute("title");
      return `![${(el.getAttribute("alt") ?? "").replace(/[\[\]]/g, "\\$&")}](${src}${title ? ` "${escapeTitle(title)}"` : ""})`;
    },
  });
  td.addRule("video", {
    filter: "video",
    replacement: (_content, node) => {
      const el = node as Element;
      const src = target(el, "src");
      const poster = target(el, "poster");
      if (src === null && poster === null) return "";
      const label = (el.getAttribute("title") || (src ?? "video").split("/").pop()!.replace(/^\d+-/, "")).replace(/[\[\]]/g, "\\$&");
      if (src === null) return `![${label}](${poster})`;
      return poster === null ? `[${label}](${src})` : `[![${label}](${poster})](${src})`;
    },
  });
  return td;
}

// `src` is the view link the renderer loads (for the viewer who asked), or a function that mints it.
export async function exportMarkdown(db: Database, cfg: Config, id: string, v: number, src: RenderSource, live: LiveScope): Promise<MarkdownExport> {
  const version = getVersion(db, id, v);
  if (!version) throw new NotFoundError(id);
  const { html, urls, base } = await renderPage(db, cfg, src, async (page) => {
    const urls = await page.evaluate(prepareMedia, RAW_ATTRIBUTE);
    return { html: await page.content(), urls, base: page.url() };
  }, live);

  const saved = new Map<string, string>(); // absolute address -> path in the zip
  const media: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
  const reader = exportReader(db, cfg, id, version);
  for (const url of urls) {
    const file = await reader.read(url, base);
    if (!file) continue;
    const path = mediaName(saved.size + 1, url, file.type);
    saved.set(url, path);
    media[path] = [file.bytes, { level: isTextType(file.type) ? 6 : 0 }];
  }

  const left = reader.skipped();
  const note = left === 0 ? "" : `\n> ${budgetNote(left)}\n`;
  const markdown = converter(saved).turndown(html).trim() + "\n" + note;
  if (saved.size === 0) return { kind: "md", text: markdown };
  return { kind: "zip", bytes: zipSync({ "index.md": [new TextEncoder().encode(markdown), { level: 6 }], ...media }) };
}
