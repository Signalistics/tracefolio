// Domain rule: parsing, streaming-filtering, and strictly applying model page edits (SEARCH/REPLACE
// blocks or a single REPLACE_FILE block). Pure (no database, no file I/O, no Bun/Node imports).
import { stripControls } from "./anchor";

export const SEARCH_START = "<<<<<<< SEARCH";
export const SEARCH_SEP = "=======";
export const SEARCH_END = ">>>>>>> REPLACE";
export const FULL_START = "<<<<<<< REPLACE_FILE";
export const FULL_END = ">>>>>>> REPLACE_FILE";

export type EditOutcome =
  | { ok: true; kind: "edited"; content: string; summary: string }
  | { ok: true; kind: "noop"; summary: string }
  | { ok: false; kind: "format" | "match"; reason: string };

type EditBlock = { kind: "search"; search: string; replace: string } | { kind: "full"; content: string };

const rtrim = (line: string): string => line.replace(/[ \t]+$/, "");
const isBlockStart = (trimmed: string): boolean => trimmed === SEARCH_START || trimmed === FULL_START;
const isStartPrefix = (line: string): boolean => {
  const trimmed = rtrim(line);
  return SEARCH_START.startsWith(line) || FULL_START.startsWith(line) || isBlockStart(trimmed);
};

// Splits a model's streamed edit response into human-readable summary prose (everything before the
// first edit marker line) while suppressing the markers and raw HTML blocks from comment text.
// Buffers any line prefix that could still become a marker line, so markers split across tiny chunks
// never flash in the thread; non-marker prefixes flush as normal prose.
export function createEditStreamFilter(): { push(delta: string): string; finish(): string } {
  let inBlocks = false;
  let atLineStart = true;
  let pending = "";

  return {
    push(delta: string): string {
      if (inBlocks) return "";
      const clean = stripControls(delta);
      if (clean === "") return "";
      let out = "";
      let rest = pending + clean;
      pending = "";

      while (rest.length > 0) {
        const nl = rest.indexOf("\n");
        if (nl !== -1) {
          const line = rest.slice(0, nl);
          rest = rest.slice(nl + 1);
          if (atLineStart && isBlockStart(rtrim(line))) {
            inBlocks = true;
            return out;
          }
          out += `${line}\n`;
          atLineStart = true;
          continue;
        }
        // Remaining partial line (no newline yet).
        if (atLineStart && isStartPrefix(rest)) {
          pending = rest;
        } else {
          out += rest;
          atLineStart = false;
        }
        break;
      }
      return out;
    },
    finish(): string {
      if (inBlocks || pending === "") return "";
      const rem = pending;
      pending = "";
      return isBlockStart(rtrim(rem)) ? "" : rem;
    },
  };
}

// Trims a lone trailing opening markdown fence line (``` or ```lang) if a model wrapped its edit blocks.
function cleanSummary(proseLines: string[], hadBlocks: boolean): string {
  const lines = [...proseLines];
  if (hadBlocks) {
    while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
    if (lines.length > 0 && /^```[a-zA-Z0-9_-]*$/.test(lines.at(-1)!.trim())) lines.pop();
  }
  return stripControls(lines.join("\n")).trim();
}

function exactMatches(haystack: string, needle: string): number[] {
  const hits: number[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    hits.push(at);
    from = at + 1;
  }
  return hits;
}

function lineMatches(source: string, search: string): { lines: string[]; starts: number[]; count: number } {
  const lines = source.split("\n");
  const needle = search.split("\n").map(rtrim);
  const starts: number[] = [];
  for (let i = 0; i <= lines.length - needle.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (rtrim(lines[i + j]!) !== needle[j]!) {
        ok = false;
        break;
      }
    }
    if (ok) starts.push(i);
  }
  return { lines, starts, count: needle.length };
}

// Parses edit blocks out of `rawReply` and applies them strictly to `source` for `file`.
export function applyEdits(source: string, rawReply: string, file: string): EditOutcome {
  const normalizedSource = source.replace(/\r\n/g, "\n");
  const lines = rawReply.replace(/\r\n/g, "\n").split("\n");

  const proseLines: string[] = [];
  const blocks: EditBlock[] = [];
  let state: "outside" | "search" | "replace" | "full" = "outside";
  let curSearch: string[] = [];
  let curReplace: string[] = [];
  let curFull: string[] = [];

  for (const line of lines) {
    const mark = rtrim(line);
    if (state === "outside") {
      if (mark === SEARCH_START) {
        if (blocks.some((b) => b.kind === "full")) {
          return { ok: false, kind: "format", reason: "cannot mix SEARCH/REPLACE and REPLACE_FILE blocks" };
        }
        state = "search";
        curSearch = [];
        curReplace = [];
      } else if (mark === FULL_START) {
        if (blocks.length > 0) {
          return { ok: false, kind: "format", reason: "REPLACE_FILE may only be used once and cannot be mixed with SEARCH/REPLACE" };
        }
        state = "full";
        curFull = [];
      } else if (mark === SEARCH_SEP || mark === SEARCH_END || mark === FULL_END) {
        return { ok: false, kind: "format", reason: `unexpected ${mark} marker outside an edit block` };
      } else if (blocks.length === 0) {
        proseLines.push(line);
      }
    } else if (state === "search") {
      if (mark === SEARCH_SEP) {
        state = "replace";
      } else if (mark === SEARCH_START || mark === SEARCH_END || mark === FULL_START || mark === FULL_END) {
        return { ok: false, kind: "format", reason: `malformed SEARCH block: unexpected ${mark} before ${SEARCH_SEP}` };
      } else {
        curSearch.push(line);
      }
    } else if (state === "replace") {
      if (mark === SEARCH_END) {
        blocks.push({ kind: "search", search: curSearch.join("\n"), replace: curReplace.join("\n") });
        state = "outside";
      } else if (mark === SEARCH_START || mark === SEARCH_SEP || mark === FULL_START || mark === FULL_END) {
        return { ok: false, kind: "format", reason: `malformed REPLACE block: unexpected ${mark} before ${SEARCH_END}` };
      } else {
        curReplace.push(line);
      }
    } else {
      if (mark === FULL_END) {
        blocks.push({ kind: "full", content: curFull.join("\n") });
        state = "outside";
      } else {
        curFull.push(line);
      }
    }
  }

  if (state !== "outside") return { ok: false, kind: "format", reason: "unclosed edit block" };

  const summary = cleanSummary(proseLines, blocks.length > 0);
  if (blocks.length === 0) return { ok: true, kind: "noop", summary };

  if (blocks[0]!.kind === "full") {
    const content = blocks[0]!.content;
    if (content.trim() === "") return { ok: false, kind: "format", reason: "REPLACE_FILE block is empty" };
    if (content === normalizedSource) return { ok: true, kind: "noop", summary };
    return { ok: true, kind: "edited", content, summary };
  }

  let current = normalizedSource;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] as Extract<EditBlock, { kind: "search" }>;
    const n = i + 1;
    if (block.search.trim() === "") {
      return { ok: false, kind: "format", reason: `edit block #${n} has an empty SEARCH section` };
    }
    const exact = exactMatches(current, block.search);
    if (exact.length === 1) {
      const at = exact[0]!;
      current = current.slice(0, at) + block.replace + current.slice(at + block.search.length);
      continue;
    }
    if (exact.length > 1) {
      return { ok: false, kind: "match", reason: `edit block #${n} matched ${exact.length} places in ${file}; include more surrounding lines` };
    }
    const byLine = lineMatches(current, block.search);
    if (byLine.starts.length === 1) {
      const start = byLine.starts[0]!;
      const replacement = block.replace === "" ? [] : block.replace.split("\n");
      byLine.lines.splice(start, byLine.count, ...replacement);
      current = byLine.lines.join("\n");
      continue;
    }
    if (byLine.starts.length > 1) {
      return { ok: false, kind: "match", reason: `edit block #${n} matched ${byLine.starts.length} places in ${file}; include more surrounding lines` };
    }
    return { ok: false, kind: "match", reason: `edit block #${n} was not found in ${file}` };
  }

  if (current === normalizedSource) return { ok: true, kind: "noop", summary };
  return { ok: true, kind: "edited", content: current, summary };
}
