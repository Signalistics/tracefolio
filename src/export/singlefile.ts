// Export: one self-contained HTML file. Scripts, styles, images, fonts and media are read out of the
// version's own storage and written into the page, so it opens from disk with no server. Needs no
// browser: the references are found in the markup and in the stylesheets, as the page was published.
// A file too big to inline (see stored.ts) stays a reference. Images a script names at run time are
// carried in a table with a small resolver (scriptimages.ts). Import-map modules become data: URLs.
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { NotFoundError, getVersion } from "../domain/artifacts";
import { cssRefText, cssRefs, parseMap } from "../domain/cdn";
import { isObject } from "../domain/values";
import { decodeEntities } from "../domain/skeleton";
import { INDEX_FILE, PAGE_PREFIX } from "../domain/paths";
import { imageResolverCode, imagesScriptsCouldName } from "./scriptimages";
import { budgetNote, exportReader, type ExportReader, type StoredFile } from "./stored";

const MAX_IMPORT_DEPTH = 8;
// <img src>, <video poster> and the like: an attribute whose value is a file to turn into a data URI.
const FILE_ATTRIBUTES: [string, string][] = [
  ["img", "src"], ["source", "src"], ["video", "src"], ["video", "poster"], ["audio", "src"],
  ["track", "src"], ["embed", "src"], ["input", "src"], ["image", "href"], ["image", "xlink:href"],
];
const SRCSET_ELEMENTS = ["img", "source"];
const ICON_RELS = new Set(["icon", "apple-touch-icon", "shortcut"]);
// Hints that only speed up a network load: with everything inline they point nowhere useful.
const HINT_RELS = new Set(["preload", "modulepreload", "prefetch", "preconnect", "dns-prefetch"]);

// "image[xlink\\:href]": a colon in an attribute name is escaped in a selector.
const selector = ([tag, name]: [string, string]) => `${tag}[${name.replace(":", "\\:")}]`;
const FILE_SELECTOR = FILE_ATTRIBUTES.map(selector).join(",");
const relTokens = (rel: string | null) => (rel ?? "").toLowerCase().split(/\s+/).filter(Boolean);
const attr = (el: HTMLRewriterTypes.Element, name: string): string => decodeEntities(el.getAttribute(name) ?? "");
// A script's text may not contain a closing tag or a comment opener, or the browser would end the element early.
const scriptText = (js: string) => js.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
const styleText = (css: string) => css.replace(/<\/(style)/gi, "<\\/$1");
const text = (file: StoredFile) => new TextDecoder().decode(file.bytes);
const dataUriOf = (file: StoredFile) => `data:${file.type};base64,${Buffer.from(file.bytes).toString("base64")}`;
// A manifest path as a reference: its segments escaped, so `#` or `?` in a name stay part of the name.
const fileRef = (path: string) => path.split("/").map(encodeURIComponent).join("/");

type Inliner = {
  dataUri: (ref: string, base: string) => Promise<string | null>;
  script: (ref: string, base: string) => Promise<string | null>;
  css: (css: string, base: string, depth?: number) => Promise<string>;
  sheet: (ref: string, base: string) => Promise<string | null>;
};

// Reads references through the export's reader and remembers each answer. A file over the binary
// limit is left as a reference, unread, rather than made into a data URI that no browser would hold.
function inliner(cfg: Config, reader: ExportReader): Inliner {
  // Text sources are few and small. A media file is only ever wanted as its data URI, so that is what
  // is remembered, and its bytes are let go at once.
  const files = new Map<string, Promise<StoredFile | null>>();
  const uris = new Map<string, Promise<string | null>>();
  const load = (ref: string, base: string) => {
    const key = `${base}\0${ref}`;
    if (!files.has(key)) files.set(key, reader.read(ref, base));
    return files.get(key)!;
  };

  const self: Inliner = {
    dataUri(ref, base) {
      const key = `${base}\0${ref}`;
      if (!uris.has(key)) {
        uris.set(key, reader.read(ref, base, cfg.limits.binaryBytes).then((file) => file && dataUriOf(file)));
      }
      return uris.get(key)!;
    },
    async script(ref, base) {
      const file = await load(ref, base);
      return file ? scriptText(text(file)) : null;
    },
    // url() becomes a data URI and @import becomes the imported sheet itself, each resolved against
    // the sheet it is written in.
    async css(css, base, depth = 0) {
      let out = "";
      let last = 0;
      for (const ref of cssRefs(css)) {
        let replacement: string | null = null;
        let end = ref.end;
        if (ref.kind === "url") {
          const uri = await self.dataUri(ref.raw, base);
          if (uri !== null) replacement = cssRefText("url", uri);
        } else if (depth < MAX_IMPORT_DEPTH) {
          const file = await load(ref.raw, base);
          if (file) {
            // What follows an @import up to its ";" is its media query: it becomes a @media block.
            const semicolon = css.indexOf(";", ref.end);
            end = semicolon < 0 ? css.length : semicolon + 1;
            const media = css.slice(ref.end, semicolon < 0 ? css.length : semicolon).trim();
            const inner = await self.css(text(file), file.url, depth + 1);
            replacement = media === "" ? inner : `@media ${media} {${inner}}`;
          }
        }
        if (replacement === null) continue;
        out += css.slice(last, ref.start) + replacement;
        last = end;
      }
      return out + css.slice(last);
    },
    async sheet(ref, base) {
      const file = await load(ref, base);
      return file ? styleText(await self.css(text(file), file.url)) : null;
    },
  };
  return self;
}

// "a.png 1x, b.png 2x" as [["a.png", " 1x"], ["b.png", " 2x"]].
function srcsetCandidates(value: string): [string, string][] {
  return value.split(/,\s+|,$/).map((c) => c.trim()).filter(Boolean).map((c) => {
    const space = c.search(/\s/);
    return space < 0 ? [c, ""] : [c.slice(0, space), c.slice(space)];
  });
}

// The import map with each module it names carried as a data: URL. A bare import inside such a
// module still resolves through the map. A module the map scopes (it imports files by relative
// path, which cannot resolve from a data: URL) and a folder entry stay references.
async function inlineImportMap(cfg: Config, reader: ExportReader, text: string, base: string): Promise<string> {
  const map = parseMap(text);
  if (map === null || !isObject(map.imports)) return text;
  const scoped = new Set(isObject(map.scopes) ? Object.keys(map.scopes) : []);
  const imports: Record<string, unknown> = { ...map.imports };
  for (const [key, value] of Object.entries(imports)) {
    if (typeof value !== "string" || key.endsWith("/") || scoped.has(value)) continue;
    const file = await reader.read(value, base, cfg.limits.binaryBytes);
    if (file) imports[key] = `data:text/javascript;base64,${Buffer.from(file.bytes).toString("base64")}`;
  }
  // `<` escaped in the JSON, so nothing in the map can end its element.
  return JSON.stringify({ ...map, imports }).replace(/</g, "\\u003c");
}

export async function exportSingleFile(db: Database, cfg: Config, id: string, v: number): Promise<string> {
  const version = getVersion(db, id, v);
  if (!version) throw new NotFoundError(id);
  // A made-up token: only the path after it is looked at.
  const base = `${cfg.publicContentOrigin}${PAGE_PREFIX}-/${INDEX_FILE}`;
  const reader = exportReader(db, cfg, id, version);
  const page = await reader.read(INDEX_FILE, base);
  if (!page) throw new NotFoundError(id);
  const html = text(page);
  const inline = inliner(cfg, reader);

  // Pass 1: every reference the markup makes (handlers are synchronous, so nothing is awaited here).
  const scripts = new Set<string>();
  const sheets = new Set<string>();
  const uris = new Set<string>();
  const cssTexts = new Set<string>();
  const maps = new Set<string>();
  let pending = "";
  let pendingMap = "";
  let code = ""; // what could name a file at run time: scripts, event handlers and data-* values
  let runsCode = false;
  await new HTMLRewriter()
    .on("script", {
      element() { runsCode = true; },
      text(chunk) { code += chunk.text; },
    })
    .on("*", {
      element(el) {
        for (const [name, value] of el.attributes) {
          if (/^on/i.test(name)) runsCode = true;
          if (/^(?:on|data-)/i.test(name)) code += ` ${value}`;
        }
      },
    })
    .on("script[src]", { element: (el) => void scripts.add(attr(el, "src")) })
    .on('script[type="importmap" i]', {
      text(chunk) {
        pendingMap += chunk.text;
        if (chunk.lastInTextNode) {
          maps.add(pendingMap);
          pendingMap = "";
        }
      },
    })
    .on("link[href]", {
      element(el) {
        const rels = relTokens(el.getAttribute("rel"));
        if (rels.includes("stylesheet")) sheets.add(attr(el, "href"));
        else if (rels.some((r) => ICON_RELS.has(r))) uris.add(attr(el, "href"));
      },
    })
    .on("[style]", { element: (el) => void cssTexts.add(attr(el, "style")) })
    .on("style", {
      text(chunk) {
        pending += chunk.text;
        if (chunk.lastInTextNode) {
          cssTexts.add(pending);
          pending = "";
        }
      },
    })
    .on(FILE_SELECTOR, {
      element(el) {
        for (const [tag, a] of FILE_ATTRIBUTES) if (el.tagName === tag && el.hasAttribute(a)) uris.add(attr(el, a));
      },
    })
    .on(SRCSET_ELEMENTS.map((t) => `${t}[srcset]`).join(","), {
      element: (el) => void srcsetCandidates(attr(el, "srcset")).forEach(([url]) => uris.add(url)),
    })
    .transform(new Response(html))
    .text();

  const scriptOf = new Map<string, string | null>();
  for (const ref of scripts) scriptOf.set(ref, await inline.script(ref, base));
  const sheetOf = new Map<string, string | null>();
  for (const ref of sheets) sheetOf.set(ref, await inline.sheet(ref, base));
  const uriOf = new Map<string, string | null>();
  for (const ref of uris) uriOf.set(ref, await inline.dataUri(ref, base));
  const cssOf = new Map<string, string>();
  for (const css of cssTexts) cssOf.set(css, await inline.css(css, base));
  const mapOf = new Map<string, string>();
  for (const map of maps) mapOf.set(map, await inlineImportMap(cfg, reader, map, base));

  // Read last, so what the markup names has the budget first. A file in both is carried twice, and
  // counted twice. Nothing is added to a page that runs no code or names no image.
  const table: [string, string][] = [];
  if (runsCode) {
    for (const js of scriptOf.values()) code += ` ${js ?? ""}`;
    const inMarkup = (path: string) => reader.holds(fileRef(path), base);
    for (const path of imagesScriptsCouldName(version.manifest, code, inMarkup)) {
      const file = await reader.read(fileRef(path), base, cfg.limits.binaryBytes);
      if (file) table.push([path, dataUriOf(file)]);
    }
  }
  // First in the document, and after a charset of its own: the table would push the page's past the
  // first 1024 bytes, where a browser opening a file looks for it. The output is always UTF-8.
  const resolver = table.length === 0 ? "" : `<meta charset="utf-8"><script>${scriptText(imageResolverCode(table))}</script>`;
  let placed = resolver === "";

  // Pass 2: write the answers back. A reference nothing stored answers is left as written.
  const setUri = (el: HTMLRewriterTypes.Element, name: string) => {
    const uri = uriOf.get(attr(el, name));
    if (uri) el.setAttribute(name, uri);
  };
  let buffered = "";
  let bufferedMap = "";
  const out = await new HTMLRewriter()
    .on("*", {
      element(el) {
        if (placed || el.tagName === "html" || el.tagName === "head") return;
        placed = true;
        el.before(resolver, { html: true });
      },
    })
    .on("script[src]", {
      element(el) {
        const js = scriptOf.get(attr(el, "src"));
        if (js == null) return;
        for (const name of ["src", "integrity", "crossorigin"]) el.removeAttribute(name);
        el.setInnerContent(js, { html: true }); // script text is raw: nothing to escape
      },
    })
    .on('script[type="importmap" i]', {
      text(chunk) {
        bufferedMap += chunk.text;
        chunk.remove();
        if (chunk.lastInTextNode) {
          chunk.replace(mapOf.get(bufferedMap) ?? bufferedMap, { html: true }); // raw text: nothing to escape
          bufferedMap = "";
        }
      },
    })
    .on("link[href]", {
      element(el) {
        const rels = relTokens(el.getAttribute("rel"));
        if (rels.includes("stylesheet")) {
          const css = sheetOf.get(attr(el, "href"));
          if (css == null) return;
          const media = el.getAttribute("media");
          el.replace(`<style${media ? ` media="${media.replace(/"/g, "&quot;")}"` : ""}>${css}</style>`, { html: true });
        } else if (rels.some((r) => ICON_RELS.has(r))) {
          setUri(el, "href");
        } else if (rels.some((r) => HINT_RELS.has(r))) {
          el.remove();
        }
      },
    })
    .on("[style]", {
      element(el) {
        const css = cssOf.get(attr(el, "style"));
        if (css !== undefined) el.setAttribute("style", css);
      },
    })
    .on("style", {
      text(chunk) {
        buffered += chunk.text;
        chunk.remove();
        if (chunk.lastInTextNode) {
          chunk.replace(styleText(cssOf.get(buffered) ?? buffered), { html: true });
          buffered = "";
        }
      },
    })
    .on(FILE_SELECTOR, {
      element(el) {
        for (const [tag, a] of FILE_ATTRIBUTES) if (el.tagName === tag && el.hasAttribute(a)) setUri(el, a);
      },
    })
    .on(SRCSET_ELEMENTS.map((t) => `${t}[srcset]`).join(","), {
      element(el) {
        const value = srcsetCandidates(attr(el, "srcset"))
          .map(([url, descriptor]) => `${uriOf.get(url) ?? url}${descriptor}`)
          .join(", ");
        el.setAttribute("srcset", value);
      },
    })
    .transform(new Response(html))
    .text();
  const left = reader.skipped();
  return left === 0 ? out : `${out}\n<!-- ${budgetNote(left)} -->\n`;
}
