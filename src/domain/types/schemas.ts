// Domain: schemas, validation, starter templates, CSV parser, and offline spreadsheet formula
// evaluator for built-in structured Artifact Types: docs, slides, spreadsheet, dashboard.
// Pure module with zero HTTP or UI imports.
import { isObject } from "../values";

export const TYPED_ARTIFACTS = ["docs", "slides", "spreadsheet", "dashboard"] as const;
export type TypedArtifactKind = (typeof TYPED_ARTIFACTS)[number];

export const DATA_FILE_FOR: Record<TypedArtifactKind, string> = {
  docs: "data/doc.md",
  slides: "data/slides.json",
  spreadsheet: "data/sheet.json",
  dashboard: "data/dashboard.json",
};

export function isTypedArtifactKind(v: unknown): v is TypedArtifactKind {
  return typeof v === "string" && (TYPED_ARTIFACTS as readonly string[]).includes(v);
}

export class TypedError extends Error {
  constructor(readonly code: "bad_request", message: string) {
    super(message);
    this.name = "TypedError";
  }
}

function bad(msg: string): never {
  throw new TypedError("bad_request", msg);
}

// ---- docs ----

export type DocsData = { markdown: string };
const MAX_DOCS_CHARS = 2 * 1024 * 1024;

export function parseDocsData(raw: unknown): DocsData {
  if (typeof raw === "string") {
    if (raw.length > MAX_DOCS_CHARS) bad(`document markdown is at most ${MAX_DOCS_CHARS} characters`);
    return { markdown: raw };
  }
  if (!isObject(raw) || typeof raw.markdown !== "string") {
    bad('docs data must be a markdown string or {"markdown": "..."}');
  }
  if (raw.markdown.length > MAX_DOCS_CHARS) bad(`document markdown is at most ${MAX_DOCS_CHARS} characters`);
  return { markdown: raw.markdown };
}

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

function optStr(v: unknown, field: string, maxLen = 8000): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") bad(`${field} must be text`);
  if (v.length > maxLen) bad(`${field} is too long`);
  return v;
}

function optStrList(v: unknown, field: string, maxItems = 40): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > maxItems || !v.every((x) => typeof x === "string" && x.length <= 2000)) {
    bad(`${field} must be an array of up to ${maxItems} strings`);
  }
  return v as string[];
}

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

// ---- spreadsheet ----

export const CELL_FORMATS = ["text", "number", "currency", "percent"] as const;
export type CellFormat = (typeof CELL_FORMATS)[number];
export type CellValue = string | number | boolean | null;
export type ColumnSpec = { label?: string; width?: number; format?: CellFormat };
export type SheetData = {
  name: string;
  columns?: ColumnSpec[];
  rows: CellValue[][];
};
export type SpreadsheetData = { sheets: SheetData[] };

const MAX_SHEETS = 32;
const MAX_ROWS_PER_SHEET = 5000;
const MAX_COLS_PER_SHEET = 100;
const MAX_CELLS_PER_SHEET = 50_000;
const MAX_CSV_CHARS = 5 * 1024 * 1024;
const MAX_EVAL_STEPS = 500_000;

export function sanitizeExcelSheetName(raw: unknown, fallback: string, used: Set<string>): string {
  const stripEdges = (s: string) => s.replace(/^'+|'+$/g, "").trim();
  let base = typeof raw === "string" ? stripEdges(raw.replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31)) : "";
  if (base.toLowerCase() === "history") base = "History Data";
  if (!base) base = fallback;
  let name = stripEdges(base.slice(0, 31)) || fallback;
  let suffix = 2;
  while (used.has(name.toLowerCase()) || name.toLowerCase() === "history") {
    const tag = ` ${suffix++}`;
    const trimmed = stripEdges(base.slice(0, 31 - tag.length)) || fallback;
    name = `${trimmed}${tag}`;
  }
  used.add(name.toLowerCase());
  return name;
}

function cleanSheetName(raw: unknown, idx: number, used: Set<string>): string {
  return sanitizeExcelSheetName(raw, `Sheet${idx + 1}`, used);
}

export function parseSpreadsheetData(raw: unknown): SpreadsheetData {
  if (isObject(raw) && typeof raw.csv === "string") {
    return parseCsvToSheet(raw.csv, typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : "Sheet1");
  }
  if (!isObject(raw) || !Array.isArray(raw.sheets) || raw.sheets.length === 0 || raw.sheets.length > MAX_SHEETS) {
    bad(`spreadsheet data must be {"sheets": [...]} with 1-${MAX_SHEETS} sheets, or {"csv": "..."}`);
  }
  const usedNames = new Set<string>();
  const sheets: SheetData[] = raw.sheets.map((s, idx) => {
    if (!isObject(s) || !Array.isArray(s.rows)) bad(`sheet ${idx + 1} must be an object with a "rows" array`);
    if (s.rows.length > MAX_ROWS_PER_SHEET) bad(`sheet ${idx + 1} has at most ${MAX_ROWS_PER_SHEET} rows`);
    const name = cleanSheetName(s.name, idx, usedNames);
    let columns: ColumnSpec[] | undefined;
    if (s.columns !== undefined) {
      if (!Array.isArray(s.columns) || s.columns.length > MAX_COLS_PER_SHEET) {
        bad(`sheet ${idx + 1} columns must be an array of at most ${MAX_COLS_PER_SHEET} entries`);
      }
      columns = s.columns.map((col, cIdx) => {
        if (!isObject(col)) bad(`sheet ${idx + 1} column ${cIdx + 1} must be an object`);
        const out: ColumnSpec = {};
        if (col.label !== undefined) {
          if (typeof col.label !== "string" || col.label.length > 200) bad(`invalid column label`);
          out.label = col.label;
        }
        if (col.width !== undefined) {
          if (typeof col.width !== "number" || !Number.isFinite(col.width) || col.width < 4 || col.width > 120) {
            bad(`column width must be 4-120`);
          }
          out.width = Math.round(col.width);
        }
        if (col.format !== undefined) {
          if (typeof col.format !== "string" || !(CELL_FORMATS as readonly string[]).includes(col.format)) {
            bad(`column format must be one of ${CELL_FORMATS.join(", ")}`);
          }
          out.format = col.format as CellFormat;
        }
        return out;
      });
    }
    let totalCells = 0;
    const rows: CellValue[][] = s.rows.map((r, rIdx) => {
      if (!Array.isArray(r) || r.length > MAX_COLS_PER_SHEET) {
        bad(`sheet ${idx + 1} row ${rIdx + 1} must be an array of at most ${MAX_COLS_PER_SHEET} cells`);
      }
      totalCells += r.length;
      if (totalCells > MAX_CELLS_PER_SHEET) bad(`sheet ${idx + 1} exceeds ${MAX_CELLS_PER_SHEET} cells`);
      return r.map((cell) => {
        if (cell === null || cell === undefined) return null;
        if (typeof cell === "boolean") return cell;
        if (typeof cell === "number") return Number.isFinite(cell) ? cell : null;
        if (typeof cell === "string") return cell.length > 4000 ? cell.slice(0, 4000) : cell;
        bad(`sheet ${idx + 1} row ${rIdx + 1} has an unsupported cell value`);
      });
    });
    return { name, ...(columns ? { columns } : {}), rows };
  });
  return { sheets };
}

// RFC 4180 CSV parser -> single-sheet SpreadsheetData, auto-coercing plain numbers and preserving formulas.
export function parseCsvToSheet(csvText: string, sheetName = "Sheet1"): SpreadsheetData {
  if (csvText.length > MAX_CSV_CHARS) bad(`CSV input is at most ${MAX_CSV_CHARS} characters`);
  const rows: CellValue[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let totalCells = 0;
  const src = csvText.replace(/^\uFEFF/, "");

  const pushRow = () => {
    if (rows.length >= MAX_ROWS_PER_SHEET) bad(`CSV exceeds ${MAX_ROWS_PER_SHEET} rows`);
    if (row.length > MAX_COLS_PER_SHEET) bad(`CSV exceeds ${MAX_COLS_PER_SHEET} columns`);
    totalCells += row.length;
    if (totalCells > MAX_CELLS_PER_SHEET) bad(`CSV exceeds ${MAX_CELLS_PER_SHEET} cells`);
    rows.push(row.map(coerceCsvCell));
    row = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === ",") {
      if (row.length >= MAX_COLS_PER_SHEET) bad(`CSV exceeds ${MAX_COLS_PER_SHEET} columns`);
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      pushRow();
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    pushRow();
  }
  // Drop trailing empty lines
  while (rows.length > 1 && rows[rows.length - 1]!.every((c) => c === null || c === "")) rows.pop();
  if (rows.length === 0) rows.push([""]);
  return parseSpreadsheetData({ sheets: [{ name: sheetName, rows }] });
}

function coerceCsvCell(raw: string): CellValue {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("=")) return trimmed;
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

// ---- spreadsheet formula engine (shared by XLSX/CSV export & offline spreadsheet viewer) ----

export function colIndexToLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function letterToColIndex(letters: string): number {
  let out = 0;
  for (const ch of letters.toUpperCase()) {
    out = out * 26 + (ch.charCodeAt(0) - 64);
  }
  return out - 1;
}

export type EvaluatedValue = string | number | boolean | null;

// Evaluates every sheet's cells (resolving =SUM, =AVERAGE/=AVG, =MIN, =MAX, =COUNT, =COUNTA,
// =ROUND, =ABS, =IF, arithmetic, comparisons, cell/range/cross-sheet refs, and cycle detection).
export function evaluateWorkbook(sheets: SheetData[]): EvaluatedValue[][][] {
  const byName = new Map<string, number>();
  sheets.forEach((s, i) => byName.set(s.name.toLowerCase(), i));
  const cache = new Map<string, EvaluatedValue>();
  const visiting = new Set<string>();
  let steps = 0;
  const tick = () => {
    if (++steps > MAX_EVAL_STEPS) throw new Error("#ERR!");
  };

  const keyOf = (si: number, r: number, c: number) => `${si}:${r}:${c}`;

  const rawCell = (si: number, r: number, c: number): CellValue => {
    const row = sheets[si]?.rows[r];
    if (!row || c < 0 || c >= row.length) return null;
    return row[c] ?? null;
  };

  const toNum = (v: EvaluatedValue): number => {
    if (typeof v === "number") return Number.isFinite(v) ? v : 0;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "string") {
      if (v.startsWith("#")) throw new Error(v);
      const n = Number(v.replace(/[$,%\s,]/g, ""));
      return v.trim() !== "" && Number.isFinite(n) ? n : 0;
    }
    return 0;
  };

  const evalCell = (si: number, r: number, c: number): EvaluatedValue => {
    tick();
    const k = keyOf(si, r, c);
    if (cache.has(k)) return cache.get(k)!;
    const raw = rawCell(si, r, c);
    if (typeof raw !== "string" || !raw.startsWith("=")) {
      cache.set(k, raw);
      return raw;
    }
    if (visiting.has(k)) return "#CYCLE!";
    visiting.add(k);
    let result: EvaluatedValue;
    try {
      result = evalExpr(raw.slice(1).trim(), si);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      result = msg.startsWith("#") ? msg : "#ERR!";
    } finally {
      visiting.delete(k);
    }
    cache.set(k, result);
    return result;
  };

  const resolveSheet = (name: string | undefined, currentSi: number): number => {
    if (!name) return currentSi;
    const clean = name.replace(/^'|'$/g, "").toLowerCase();
    const idx = byName.get(clean);
    if (idx === undefined) throw new Error("#REF!");
    return idx;
  };

  const expandRange = (spec: string, currentSi: number): EvaluatedValue[] => {
    const m = /^(?:(?:'([^']+)'|([A-Za-z0-9_ ]+))!)?\$?([A-Za-z]+)\$?(\d+):\$?([A-Za-z]+)\$?(\d+)$/.exec(spec.trim());
    if (!m) throw new Error("#REF!");
    const si = resolveSheet(m[1] ?? m[2], currentSi);
    const c1 = letterToColIndex(m[3]!);
    const r1 = Number(m[4]) - 1;
    const c2 = letterToColIndex(m[5]!);
    const r2 = Number(m[6]) - 1;
    const rMin = Math.min(r1, r2), rMax = Math.max(r1, r2);
    const cMin = Math.min(c1, c2), cMax = Math.max(c1, c2);
    if ((rMax - rMin + 1) * (cMax - cMin + 1) > 10_000) throw new Error("#ERR!");
    const vals: EvaluatedValue[] = [];
    for (let r = rMin; r <= rMax; r++) {
      for (let c = cMin; c <= cMax; c++) { tick(); vals.push(evalCell(si, r, c)); }
    }
    return vals;
  };

  type Token = { kind: "num" | "str" | "op" | "ident" | "ref" | "range" | "paren" | "comma"; value: string };

  const tokenize = (expr: string): Token[] => {
    const tokens: Token[] = [];
    let i = 0;
    while (i < expr.length) {
      const ch = expr[i]!;
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '"') {
        let s = "";
        i++;
        let closed = false;
        while (i < expr.length) {
          if (expr[i] === '"') {
            if (expr[i + 1] === '"') { s += '"'; i += 2; continue; }
            closed = true;
            i++;
            break;
          }
          s += expr[i++];
        }
        if (!closed) throw new Error("#ERR!");
        tokens.push({ kind: "str", value: s });
        continue;
      }
      if (ch === "(" || ch === ")") { tokens.push({ kind: "paren", value: ch }); i++; continue; }
      if (ch === ",") { tokens.push({ kind: "comma", value: "," }); i++; continue; }
      const two = expr.slice(i, i + 2);
      if (two === "<=" || two === ">=" || two === "<>" || two === "!=") {
        tokens.push({ kind: "op", value: two }); i += 2; continue;
      }
      if ("+-*/^=<>".includes(ch)) { tokens.push({ kind: "op", value: ch }); i++; continue; }
      const rangeMatch = /^(?:(?:'[^']+'|[A-Za-z0-9_]+)!)?\$?[A-Za-z]+\$?\d+:\$?[A-Za-z]+\$?\d+/.exec(expr.slice(i));
      if (rangeMatch) { tokens.push({ kind: "range", value: rangeMatch[0] }); i += rangeMatch[0].length; continue; }
      const refMatch = /^(?:(?:'[^']+'|[A-Za-z0-9_]+)!)?\$?[A-Za-z]+\$?\d+(?![A-Za-z0-9_(])/.exec(expr.slice(i));
      if (refMatch) { tokens.push({ kind: "ref", value: refMatch[0] }); i += refMatch[0].length; continue; }
      const numMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(expr.slice(i));
      if (numMatch) { tokens.push({ kind: "num", value: numMatch[0] }); i += numMatch[0].length; continue; }
      const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expr.slice(i));
      if (idMatch) { tokens.push({ kind: "ident", value: idMatch[0] }); i += idMatch[0].length; continue; }
      throw new Error("#ERR!");
    }
    return tokens;
  };

  const evalExpr = (expr: string, si: number): EvaluatedValue => {
    const tokens = tokenize(expr);
    let pos = 0;
    const peek = () => tokens[pos];
    const next = () => tokens[pos++];

    const parseCompare = (): EvaluatedValue => {
      let left = parseAdd();
      while (peek()?.kind === "op" && ["=", "!=", "<>", "<", "<=", ">", ">="].includes(peek()!.value)) {
        const op = next()!.value;
        const right = parseAdd();
        if (op === "=") left = left === right || (typeof left === "number" && typeof right === "number" && left === right);
        else if (op === "!=" || op === "<>") left = left !== right;
        else if (op === "<") left = toNum(left) < toNum(right);
        else if (op === "<=") left = toNum(left) <= toNum(right);
        else if (op === ">") left = toNum(left) > toNum(right);
        else left = toNum(left) >= toNum(right);
      }
      return left;
    };

    const parseAdd = (): EvaluatedValue => {
      let left = parseMul();
      while (peek()?.kind === "op" && (peek()!.value === "+" || peek()!.value === "-")) {
        const op = next()!.value;
        const right = parseMul();
        left = op === "+" ? toNum(left) + toNum(right) : toNum(left) - toNum(right);
      }
      return left;
    };

    const parseMul = (): EvaluatedValue => {
      let left = parsePow();
      while (peek()?.kind === "op" && (peek()!.value === "*" || peek()!.value === "/")) {
        const op = next()!.value;
        const right = parsePow();
        if (op === "/") {
          const d = toNum(right);
          if (d === 0) throw new Error("#DIV/0!");
          left = toNum(left) / d;
        } else {
          left = toNum(left) * toNum(right);
        }
      }
      return left;
    };

    const parsePow = (): EvaluatedValue => {
      let left = parseUnary();
      while (peek()?.kind === "op" && peek()!.value === "^") {
        next();
        const right = parseUnary();
        left = Math.pow(toNum(left), toNum(right));
      }
      return left;
    };

    const parseUnary = (): EvaluatedValue => {
      if (peek()?.kind === "op" && (peek()!.value === "-" || peek()!.value === "+")) {
        const op = next()!.value;
        const v = parseUnary();
        return op === "-" ? -toNum(v) : toNum(v);
      }
      return parsePrimary();
    };

    const parseArgsList = (): EvaluatedValue[][] => {
      const groups: EvaluatedValue[][] = [];
      if (peek()?.kind === "paren" && peek()!.value === ")") {
        next();
        return groups;
      }
      for (;;) {
        if (peek()?.kind === "range") {
          groups.push(expandRange(next()!.value, si));
        } else {
          groups.push([parseCompare()]);
        }
        if (peek()?.kind === "comma") { next(); continue; }
        if (peek()?.kind === "paren" && peek()!.value === ")") { next(); break; }
        throw new Error("#ERR!");
      }
      return groups;
    };

    const parsePrimary = (): EvaluatedValue => {
      const tok = next();
      if (!tok) throw new Error("#ERR!");
      if (tok.kind === "num") return Number(tok.value);
      if (tok.kind === "str") return tok.value;
      if (tok.kind === "paren" && tok.value === "(") {
        const val = parseCompare();
        if (next()?.value !== ")") throw new Error("#ERR!");
        return val;
      }
      if (tok.kind === "ref") {
        const m = /^(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?\$?([A-Za-z]+)\$?(\d+)$/.exec(tok.value);
        if (!m) throw new Error("#REF!");
        const targetSi = resolveSheet(m[1] ?? m[2], si);
        return evalCell(targetSi, Number(m[4]) - 1, letterToColIndex(m[3]!));
      }
      if (tok.kind === "ident") {
        const fn = tok.value.toUpperCase();
        if (fn === "TRUE") return true;
        if (fn === "FALSE") return false;
        if (peek()?.kind !== "paren" || peek()!.value !== "(") throw new Error("#NAME?");
        next();
        if (fn === "IF") {
          const evalBranch = (): { ok: true; val: EvaluatedValue } | { ok: false; err: unknown } => {
            try { return { ok: true, val: parseCompare() }; }
            catch (err) {
              // Advance to matching comma or closing paren at depth 0
              let depth = 0;
              while (pos < tokens.length) {
                const t = peek()!;
                if (t.kind === "paren" && t.value === "(") { depth++; next(); }
                else if (t.kind === "paren" && t.value === ")") { if (depth === 0) break; depth--; next(); }
                else if (t.kind === "comma" && depth === 0) break;
                else next();
              }
              return { ok: false, err };
            }
          };
          const cond = parseCompare();
          const truthy = typeof cond === "boolean" ? cond : typeof cond === "number" ? cond !== 0 : Boolean(cond);
          let thenRes: { ok: true; val: EvaluatedValue } | { ok: false; err: unknown } = { ok: true, val: true };
          let elseRes: { ok: true; val: EvaluatedValue } | { ok: false; err: unknown } = { ok: true, val: false };
          if (peek()?.kind === "comma") { next(); thenRes = evalBranch(); }
          if (peek()?.kind === "comma") { next(); elseRes = evalBranch(); }
          if (next()?.value !== ")") throw new Error("#ERR!");
          const chosen = truthy ? thenRes : elseRes;
          if (!chosen.ok) throw chosen.err;
          return chosen.val;
        }
        const groups = parseArgsList();
        const flat = groups.flat();
        const nums = flat.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
        for (const v of flat) if (typeof v === "string" && v.startsWith("#")) throw new Error(v);
        switch (fn) {
          case "SUM": return nums.reduce((a, b) => a + b, 0);
          case "AVERAGE":
          case "AVG":
            if (nums.length === 0) throw new Error("#DIV/0!");
            return nums.reduce((a, b) => a + b, 0) / nums.length;
          case "MIN": {
            if (nums.length === 0) return 0;
            let best = nums[0]!;
            for (const x of nums) if (x < best) best = x;
            return best;
          }
          case "MAX": {
            if (nums.length === 0) return 0;
            let best = nums[0]!;
            for (const x of nums) if (x > best) best = x;
            return best;
          }
          case "COUNT": return nums.length;
          case "COUNTA": return flat.filter((v) => v !== null && v !== "").length;
          case "ABS": return Math.abs(toNum(flat[0] ?? 0));
          case "ROUND": {
            const val = toNum(flat[0] ?? 0);
            const digits = Math.round(toNum(flat[1] ?? 0));
            const f = Math.pow(10, digits);
            return Math.round(val * f) / f;
          }
          default: throw new Error("#NAME?");
        }
      }
      throw new Error("#ERR!");
    };

    const res = parseCompare();
    if (pos < tokens.length) throw new Error("#ERR!");
    return res;
  };

  return sheets.map((sheet, si) =>
    sheet.rows.map((row, r) => row.map((_, c) => evalCell(si, r, c))),
  );
}

// ---- dashboard ----

export const CHART_KINDS = ["bar", "line", "area", "donut"] as const;
export type ChartKind = (typeof CHART_KINDS)[number];

export type KpiCard = {
  label: string;
  value: string | number;
  delta?: string;
  trend?: "up" | "down" | "flat";
  sparkline?: number[];
};

export type ChartSeries = {
  name: string;
  values: number[];
  color?: string;
};

export type ChartSpec = {
  id?: string;
  title: string;
  kind: ChartKind;
  labels: string[];
  series: ChartSeries[];
  unit?: string;
  category?: string;
};

export type TableSpec = {
  title: string;
  columns: string[];
  rows: (string | number | boolean | null)[][];
  category?: string;
};

export type DashboardData = {
  subtitle?: string;
  dbCollection?: string;
  kpis: KpiCard[];
  charts: ChartSpec[];
  tables: TableSpec[];
};

const DB_COLLECTION_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function parseDashboardData(raw: unknown): DashboardData {
  if (!isObject(raw)) bad("dashboard data must be a JSON object");
  const subtitle = optStr(raw.subtitle, "subtitle", 400);
  const dbCollection = optStr(raw.dbCollection, "dbCollection", 64);
  if (dbCollection !== undefined && !DB_COLLECTION_RE.test(dbCollection)) {
    bad("dbCollection must be 1-64 characters of a-z, A-Z, 0-9, _ or -");
  }

  const kpis: KpiCard[] = [];
  if (raw.kpis !== undefined) {
    if (!Array.isArray(raw.kpis) || raw.kpis.length > 24) bad("kpis must be an array of at most 24 items");
    for (const [i, k] of raw.kpis.entries()) {
      if (!isObject(k) || typeof k.label !== "string" || (typeof k.value !== "string" && typeof k.value !== "number")) {
        bad(`kpi ${i + 1} needs label and string|number value`);
      }
      const card: KpiCard = { label: k.label.slice(0, 120), value: typeof k.value === "string" ? k.value.slice(0, 120) : k.value };
      const delta = optStr(k.delta, `kpi ${i + 1}.delta`, 60);
      if (delta !== undefined) card.delta = delta;
      if (k.trend !== undefined) {
        if (k.trend !== "up" && k.trend !== "down" && k.trend !== "flat") bad(`kpi ${i + 1}.trend must be up, down, or flat`);
        card.trend = k.trend;
      }
      if (k.sparkline !== undefined) {
        if (!Array.isArray(k.sparkline) || k.sparkline.length > 60 || !k.sparkline.every((n) => typeof n === "number" && Number.isFinite(n))) {
          bad(`kpi ${i + 1}.sparkline must be an array of finite numbers`);
        }
        card.sparkline = k.sparkline as number[];
      }
      kpis.push(card);
    }
  }

  const charts: ChartSpec[] = [];
  if (raw.charts !== undefined) {
    if (!Array.isArray(raw.charts) || raw.charts.length > 24) bad("charts must be an array of at most 24 items");
    for (const [i, ch] of raw.charts.entries()) {
      if (!isObject(ch) || typeof ch.title !== "string" || typeof ch.kind !== "string" || !(CHART_KINDS as readonly string[]).includes(ch.kind)) {
        bad(`chart ${i + 1} needs title and kind (${CHART_KINDS.join("|")})`);
      }
      if (!Array.isArray(ch.labels) || ch.labels.length === 0 || ch.labels.length > 100 || !ch.labels.every((l) => typeof l === "string")) {
        bad(`chart ${i + 1}.labels must be 1-100 strings`);
      }
      if (!Array.isArray(ch.series) || ch.series.length === 0 || ch.series.length > 12) {
        bad(`chart ${i + 1}.series must have 1-12 series`);
      }
      const series: ChartSeries[] = ch.series.map((s, si) => {
        if (!isObject(s) || typeof s.name !== "string" || !Array.isArray(s.values) || s.values.length > 100 || !s.values.every((v) => typeof v === "number" && Number.isFinite(v))) {
          bad(`chart ${i + 1}.series[${si}] needs name and up to 100 numeric values`);
        }
        const out: ChartSeries = { name: s.name.slice(0, 100), values: s.values as number[] };
        if (typeof s.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(s.color)) out.color = s.color;
        return out;
      });
      const spec: ChartSpec = {
        title: ch.title.slice(0, 200),
        kind: ch.kind as ChartKind,
        labels: (ch.labels as string[]).map((l) => l.slice(0, 80)),
        series,
      };
      const unit = optStr(ch.unit, `chart ${i + 1}.unit`, 20);
      if (unit !== undefined) spec.unit = unit;
      const category = optStr(ch.category, `chart ${i + 1}.category`, 60);
      if (category !== undefined) spec.category = category;
      charts.push(spec);
    }
  }

  const tables: TableSpec[] = [];
  if (raw.tables !== undefined) {
    if (!Array.isArray(raw.tables) || raw.tables.length > 16) bad("tables must be an array of at most 16 items");
    for (const [i, t] of raw.tables.entries()) {
      if (!isObject(t) || typeof t.title !== "string" || !Array.isArray(t.columns) || !t.columns.every((c) => typeof c === "string")) {
        bad(`table ${i + 1} needs title and columns array`);
      }
      if (!Array.isArray(t.rows) || t.rows.length > 1000) bad(`table ${i + 1}.rows must be an array of at most 1000 rows`);
      const rows = t.rows.map((r, ri) => {
        if (!Array.isArray(r) || r.length > 40) bad(`table ${i + 1}.rows[${ri}] must be an array`);
        return r.map((v) => (v === null || v === undefined ? null : typeof v === "number" || typeof v === "boolean" || typeof v === "string" ? v : String(v)));
      });
      const spec: TableSpec = {
        title: t.title.slice(0, 200),
        columns: (t.columns as string[]).slice(0, 40).map((c) => c.slice(0, 120)),
        rows,
      };
      const category = optStr(t.category, `table ${i + 1}.category`, 60);
      if (category !== undefined) spec.category = category;
      tables.push(spec);
    }
  }

  return {
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(dbCollection !== undefined ? { dbCollection } : {}),
    kpis,
    charts,
    tables,
  };
}

// ---- starter templates (when user creates a blank typed artifact from Gallery or CLI) ----

export function defaultTypedData(kind: TypedArtifactKind, title: string): DocsData | SlidesData | SpreadsheetData | DashboardData {
  switch (kind) {
    case "docs":
      return {
        markdown: `# ${title}\n\nWrite in Markdown, then click **Edit** (for editors) to update this document and publish a new version.\n\n## Overview\n\n- Share this page with teammates for inline comments and threads.\n- Export cleanly to **Word (.docx)**, **PDF**, or **Markdown** from the top bar.\n\n## Key Points\n\n| Area | Owner | Status |\n|---|---|---|\n| Scope | Team | Draft |\n| Review | Reviewers | Pending |\n`,
      };
    case "slides":
      return {
        theme: "obsidian",
        slides: [
          {
            layout: "title",
            title,
            subtitle: "Created in TraceFolio · Use arrow keys to navigate, G for grid, N for speaker notes",
            notes: "Introduce the topic and outline the key takeaways.",
          },
          {
            layout: "bullets",
            title: "Agenda",
            bullets: [
              "Context & goals",
              "Key metrics and milestones",
              "Next steps and open questions",
            ],
            notes: "Walk through each section briefly.",
          },
          {
            layout: "two-column",
            title: "Comparison",
            left: { heading: "Current State", bullets: ["Manual steps", "Slower feedback loops"] },
            right: { heading: "Target State", bullets: ["Versioned artifacts", "One-click Office & PDF export"] },
          },
        ],
      };
    case "spreadsheet":
      return {
        sheets: [
          {
            name: "Summary",
            columns: [
              { label: "Item", width: 24, format: "text" },
              { label: "Qty", width: 10, format: "number" },
              { label: "Unit Price", width: 14, format: "currency" },
              { label: "Total", width: 14, format: "currency" },
            ],
            rows: [
              ["Item", "Qty", "Unit Price", "Total"],
              ["Design Sprint", 2, 1500, "=B2*C2"],
              ["Engineering", 5, 1200, "=B3*C3"],
              ["QA & Review", 1, 800, "=B4*C4"],
              ["Grand Total", "=SUM(B2:B4)", "", "=SUM(D2:D4)"],
            ],
          },
        ],
      };
    case "dashboard":
      return {
        subtitle: "Live snapshot · Click Export to download Excel, CSV, JSON, or PDF",
        kpis: [
          { label: "Active Users", value: "1,248", delta: "+12.4%", trend: "up", sparkline: [820, 910, 960, 1020, 1130, 1248] },
          { label: "Completion Rate", value: "94.2%", delta: "+2.1%", trend: "up", sparkline: [88, 90, 91, 92, 93, 94.2] },
          { label: "Median Latency", value: "42 ms", delta: "-8 ms", trend: "up", sparkline: [61, 56, 52, 49, 45, 42] },
          { label: "Open Issues", value: 7, delta: "-3", trend: "up", sparkline: [14, 12, 11, 10, 9, 7] },
        ],
        charts: [
          {
            title: "Weekly Activity",
            kind: "bar",
            category: "Usage",
            labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
            series: [{ name: "Sessions", values: [142, 188, 215, 196, 240, 118, 134] }],
          },
          {
            title: "Traffic Mix",
            kind: "donut",
            category: "Usage",
            labels: ["Web", "CLI", "MCP", "API"],
            series: [{ name: "Share", values: [54, 22, 16, 8] }],
            unit: "%",
          },
        ],
        tables: [
          {
            title: "Top Workstreams",
            category: "Operations",
            columns: ["Workstream", "Owner", "Progress", "Status"],
            rows: [
              ["Video Review", "Studio", "100%", "Live"],
              ["Office Exports", "Platform", "85%", "In Progress"],
              ["MCP Broker", "Agents", "20%", "Planned"],
            ],
          },
        ],
      };
  }
}

// Safely serializes JSON for embedding inside a <script> block.
export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (c) => ({
    "<": "\\u003c",
    ">": "\\u003e",
    "\u2028": "\\u2028",
    "\u2029": "\\u2029",
  }[c]!));
}
