// Media types by file extension: the one table, for published files and for CDN downloads.
import { basename } from "node:path";

// A strict publish (a page saving itself) accepts a file with no contentType only when its extension
// is in this table (runtime/types/artifact.d.ts).
const TYPE_BY_EXTENSION: Record<string, string> = {
  html: "text/html", htm: "text/html", css: "text/css", js: "application/javascript", mjs: "application/javascript",
  json: "application/json", webmanifest: "application/manifest+json", xml: "application/xml", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  mkv: "video/x-matroska", avi: "video/x-msvideo", ogv: "video/ogg", "3gp": "video/3gpp",
  mpeg: "video/mpeg", mpg: "video/mpeg",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", pdf: "application/pdf",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", wasm: "application/wasm",
  zip: "application/zip", epub: "application/epub+zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

// The type a file's name gives it, or null when its extension names none.
export function inferredType(path: string): string | null {
  const dot = basename(path).lastIndexOf(".");
  const extension = dot < 0 ? "" : basename(path).slice(dot + 1).toLowerCase();
  return Object.hasOwn(TYPE_BY_EXTENSION, extension) ? TYPE_BY_EXTENSION[extension]! : null;
}

export function mediaType(path: string, given: string | undefined): string {
  if (given !== undefined && given.trim() !== "") return given.trim();
  return inferredType(path) ?? "application/octet-stream";
}

const TOKEN = "[A-Za-z0-9!#$%&'*+.^_`|~-]+";
// type/subtype, then optional ;name=value parameters. Strict so the stored value is safe as a response header.
const CONTENT_TYPE = new RegExp(`^${TOKEN}/${TOKEN}(?:\\s*;\\s*${TOKEN}=(?:${TOKEN}|"[^"\\\\\\r\\n]*"))*$`);

const BARE_TYPE = new RegExp(`^${TOKEN}/${TOKEN}$`);

export function isContentType(value: string): boolean {
  return CONTENT_TYPE.test(value);
}

// type/subtype alone, with no parameters: what a publish may name as a file's type.
export function isBareType(value: string): boolean {
  return BARE_TYPE.test(value);
}

// The extension this table gives a type (the first one listed: "jpg", not "jpeg"), or null for a type it does not know.
export function extensionFor(type: string): string | null {
  const base = baseType(type);
  return Object.entries(TYPE_BY_EXTENSION).find(([, t]) => t === base)?.[0] ?? null;
}

// Types whose bytes are text: they are held to the text size limit and served with a charset.
const TEXT_TYPES = new Set(["application/json", "application/manifest+json", "application/xml", "application/javascript", "image/svg+xml"]);

// "Text/HTML; charset=utf-8" -> "text/html".
export function baseType(type: string): string {
  return type.split(";")[0]!.trim().toLowerCase();
}

// A file of this type is a page: served with the runtime in a frame, and what a model is shown as one.
export const isPageType = (type: string): boolean => baseType(type) === "text/html";

export function isTextType(type: string): boolean {
  const base = baseType(type);
  return base.startsWith("text/") || TEXT_TYPES.has(base);
}
