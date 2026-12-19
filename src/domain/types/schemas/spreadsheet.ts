// Spreadsheet structured artifact schema, CSV parser, and offline formula evaluator.
import { isObject } from "../../values";
import { bad } from "./common";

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

