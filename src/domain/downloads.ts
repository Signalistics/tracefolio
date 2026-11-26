// Domain: the rules for a file a page offers the viewer to save (runtime/types/downloads.d.ts).
// Owns which extensions a save may have, how a filename is cleaned and the type a save carries. Plain values in and out; no HTTP types.
import { mediaType } from "./mediatype";

export type DownloadsErrorCode = "rejected_extension" | "bad_request";
export type DownloadsError = { code: DownloadsErrorCode; message: string };

// The extensions a save may have, the same list claude.ai allows; anything else, or none, is refused. A
// save has no size limit: only an answer to an export request does, and Folio asks for none.
const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  "gif", "png", "jpg", "jpeg", "webp", "mp4", "webm", "mov", "txt", "json", "md",
  "docx", "pptx", "epub", "csv", "ttf", "html", "svg", "pdf", "xlsx", "zip", "fig",
]);

const MAX_NAME_CHARS = 512;
const MAX_NAME_BYTES = 240;
// Control and invisible (format) characters: they would hide or fake part of a name.
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

// The name a save may use: the last part after any `/` or `\`, invisible characters dropped, runs of
// whitespace made one space, and trailing dots and spaces removed (Windows ignores them, so `a.exe.`
// is `a.exe`). Empty when nothing usable is left (`..`, `a/`, whitespace).
function cleanName(filename: string): string {
  const last = filename.split(/[/\\]/).pop() ?? "";
  const name = last.replace(INVISIBLE, "").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
  return name === "" || /^\.+$/.test(name) ? "" : name;
}

// At most 240 bytes of UTF-8: the stem is cut on a character boundary and the extension kept.
function fitBytes(name: string, extension: string): string {
  if (utf8Bytes(name) <= MAX_NAME_BYTES) return name;
  const tail = `.${extension}`; // the name's own spelling of it, as it ends the name
  let stem = [...name.slice(0, name.length - tail.length)];
  while (stem.length > 0 && utf8Bytes(stem.join("")) + utf8Bytes(tail) > MAX_NAME_BYTES) stem.pop();
  return stem.join("") + name.slice(name.length - tail.length);
}

// The cleaned filename and the type it is saved as (from its extension alone; the page's own is ignored), or why the save is refused. `size` is the byte count of what will be saved.
export function checkDownload(filename: string, size: number): { filename: string; type: string } | DownloadsError {
  const bad = (message: string): DownloadsError => ({ code: "bad_request", message });
  if (typeof filename !== "string" || filename.length > MAX_NAME_CHARS) return bad(`filename is a string of at most ${MAX_NAME_CHARS} characters`);
  if (!Number.isSafeInteger(size) || size < 1) return bad("size is the byte count of non-empty contents");
  const name = cleanName(filename);
  if (name === "") return bad("filename is empty");
  const dot = name.lastIndexOf(".");
  const extension = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    return { code: "rejected_extension", message: extension === "" ? "a file needs an extension" : `a .${extension} file cannot be saved` };
  }
  const final = fitBytes(name, extension);
  return { filename: final, type: mediaType(final, undefined) };
}
