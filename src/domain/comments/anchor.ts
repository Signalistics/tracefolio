// Domain rule: the shape of a comment's anchor, the spot on a page a thread is about: an element (a
// path, with an optional point inside it as fractions of its box), a quote of the page's text, or
// both. Pure (no Bun or Node import): the page runtime bundles it to build anchors the server accepts.
import { INDEX_FILE } from "../paths";
import { CommentError } from "./errors";

export type Quote = { exact: string; prefix: string; suffix: string };
export type Anchor = { file: string; path?: string; x?: number; y?: number; timeSec?: number; quote?: Quote; label: string };

// Bytes as UTF-8 for what is stored as given; characters (code points) for a quote, which is cut from
// the page's text, so a slice of it by string length always fits. `labelChars` is not a limit on what
// is sent: it is how much of a quote names its spot when no label was sent (see labelFor).
export const ANCHOR_LIMITS = { fileBytes: 512, pathBytes: 1024, exactChars: 256, contextChars: 64, labelBytes: 128, labelChars: 60, maxTimeSec: 864_000 };

const ANCHOR_KEYS = new Set(["file", "path", "x", "y", "timeSec", "quote", "label"]);
const QUOTE_KEYS = new Set(["exact", "prefix", "suffix"]);

const encoder = new TextEncoder();
// How the comments domain measures stored text: bytes as UTF-8.
export const bytes = (s: string): number => encoder.encode(s).length;
const chars = (s: string): number => Array.from(s).length;

// C0 and C1 controls and DEL: the one pattern for control characters in comments and answers.
const CONTROLS = "\\u0000-\\u001f\\u007f-\\u009f";
const CONTROL = new RegExp(`[${CONTROLS}]`);
const CONTROL_ALL = new RegExp(`[${CONTROLS}]`, "g");
// A run of white space or control characters, which a label made from a quote holds as one space.
const BLANK_RUN = new RegExp(`[\\s${CONTROLS}]+`, "g");
// Whether `text` holds a control character; with `lines`, newlines and tabs do not count.
export const holdsControl = (text: string, lines: boolean): boolean => CONTROL.test(lines ? text.replace(/[\n\t]/g, "") : text);
// Drops control characters other than newlines and tabs, so a stored model answer holds only characters
// a person's comment may hold.
export const stripControls = (text: string): string => text.replace(CONTROL_ALL, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));

export function invalid(message: string): never {
  throw new CommentError("invalid", message);
}

function plainObject(raw: unknown, what: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid(`${what} must be an object`);
  return raw as Record<string, unknown>;
}

function onlyKeys(obj: Record<string, unknown>, allowed: Set<string>, what: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) invalid(`${what} has no field "${key}"; it may have ${[...allowed].join(", ")}`);
  }
}

// A string field, absent (undefined) when left out. `required` refuses an empty one.
function text(value: unknown, field: string, max: number, measure: (s: string) => number, unit: string, required: boolean): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") invalid(`an anchor's ${field} must be text`);
  if (required && value === "") invalid(`an anchor's ${field} may not be empty`);
  if (measure(value) > max) invalid(`an anchor's ${field} may be at most ${max} ${unit}`);
  return value;
}

function fraction(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) invalid(`an anchor's ${field} must be a number from 0 to 1`);
  return value;
}

function timeSeconds(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > ANCHOR_LIMITS.maxTimeSec) {
    invalid(`an anchor's timeSec must be a number from 0 to ${ANCHOR_LIMITS.maxTimeSec}`);
  }
  return Math.round(value * 1000) / 1000;
}

// Formats a non-negative time in seconds as MM:SS.cc (or HH:MM:SS.cc for >= 1 hour).
export function formatTimecode(sec: number): string {
  const safe = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  const totalCs = Math.round(safe * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}.${pad(cs)}` : `${pad(m)}:${pad(s)}.${pad(cs)}`;
}

function checkedQuote(raw: unknown): Quote | undefined {
  if (raw === undefined) return undefined;
  const q = plainObject(raw, "an anchor's quote");
  onlyKeys(q, QUOTE_KEYS, "an anchor's quote");
  const L = ANCHOR_LIMITS;
  const exact = text(q.exact, "quote.exact", L.exactChars, chars, "characters", true);
  if (exact === undefined) invalid("an anchor's quote needs exact, the words it is about");
  return {
    exact,
    prefix: text(q.prefix, "quote.prefix", L.contextChars, chars, "characters", false) ?? "",
    suffix: text(q.suffix, "quote.suffix", L.contextChars, chars, "characters", false) ?? "",
  };
}

// The first `max` characters of `text` (code points, so a pair of UTF-16 units is never cut), or all
// of it when it has no more.
export function firstChars(text: string, max: number): string {
  let i = 0;
  for (let n = 0; n < max && i < text.length; n++) i += text.codePointAt(i)! > 0xffff ? 2 : 1;
  return text.slice(0, i);
}

// The name of a quote's spot when none was sent: the start of the quote, each run of white space or
// control characters in it one space, up to `labelChars` characters, and shorter only where those would
// pass `labelBytes`, so a label made here is one that checkedAnchor would accept if sent.
export function labelFor(exact: string): string {
  let label = firstChars(exact.replace(BLANK_RUN, " "), ANCHOR_LIMITS.labelChars);
  while (bytes(label) > ANCHOR_LIMITS.labelBytes) label = firstChars(label, chars(label) - 1);
  return label;
}

// The anchor as stored, or CommentError("invalid") saying in words what is wrong with it. A quote sent
// with no label is named by labelFor; a label sent, even an empty one, is kept as sent.
export function checkedAnchor(raw: unknown): Anchor {
  const a = plainObject(raw, "an anchor");
  onlyKeys(a, ANCHOR_KEYS, "an anchor");
  const L = ANCHOR_LIMITS;
  const file = text(a.file, "file", L.fileBytes, bytes, "bytes", true) ?? INDEX_FILE; // an anchor that names no file is on the page itself
  const path = text(a.path, "path", L.pathBytes, bytes, "bytes", true);
  const x = fraction(a.x, "x");
  const y = fraction(a.y, "y");
  const timeSec = timeSeconds(a.timeSec);
  const quote = checkedQuote(a.quote);
  const sent = text(a.label, "label", L.labelBytes, bytes, "bytes", false);
  if (sent !== undefined && holdsControl(sent, false)) invalid("an anchor's label is one line, and may not hold control characters, tabs or newlines");
  const label = sent ?? (quote !== undefined ? labelFor(quote.exact) : timeSec !== undefined ? formatTimecode(timeSec) : "");
  if (path === undefined && quote === undefined && timeSec === undefined) invalid("an anchor needs a path, a quote, or a timeSec");
  return {
    file,
    ...(path !== undefined ? { path } : {}),
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    ...(timeSec !== undefined ? { timeSec } : {}),
    ...(quote !== undefined ? { quote } : {}),
    label,
  };
}
