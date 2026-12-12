// Built-in Artifact type: "spreadsheet" — multi-sheet interactive workbook with formula bar,
// offline formula evaluation (SUM, AVERAGE/AVG, MIN, MAX, COUNT, COUNTA, ROUND, ABS, IF, ranges,
// cross-sheet refs, cycle detection), number/currency/percent formatting, row/column/sheet controls,
// and Save version via claude.use("artifact").publish("data/sheet.json").
import { escapeHtml } from "../skeleton";
import { safeInlineJson, type SpreadsheetData } from "./schemas";

export function renderSpreadsheetPage(title: string, data: SpreadsheetData): string {
  const safeTitle = escapeHtml(title);
  const initialJson = safeInlineJson({ title, data, dataPath: "data/sheet.json" });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="folio-theme" content="none">
<title>${safeTitle}</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0f1115; --surface: #161922; --surface-2: #1f2430; --border: #2a3040;
    --text: #e8ecf4; --muted: #929cb0; --accent: #38bdf8; --accent-soft: rgb(56 189 248 / 0.14);
    --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  [data-folio-theme="light"] {
    color-scheme: light;
    --bg: #f6f8fb; --surface: #ffffff; --surface-2: #eef2f7; --border: #d5dce7;
    --text: #151b26; --muted: #5a657a; --accent: #0284c7; --accent-soft: rgb(2 132 199 / 0.12);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 13px/1.4 var(--font); }
  .wb { display: flex; flex-direction: column; height: 100vh; }
  .toolbar {
    flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 14px; background: var(--surface); border-bottom: 1px solid var(--border); flex-wrap: wrap;
  }
  .btn-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  button, input { font: inherit; color: var(--text); background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; }
  button { padding: 4px 10px; font-size: 12px; font-weight: 500; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #081018; font-weight: 600; }
  button:disabled { opacity: 0.45; cursor: default; }
  .formula-bar {
    flex: none; display: flex; align-items: center; gap: 8px;
    padding: 6px 14px; background: var(--surface); border-bottom: 1px solid var(--border);
  }
  .cell-ref {
    min-width: 56px; text-align: center; padding: 4px 8px; border-radius: 5px;
    background: var(--surface-2); border: 1px solid var(--border); font-family: var(--mono); font-size: 12px; color: var(--accent);
  }
  .formula-input { flex: 1 1 auto; padding: 5px 10px; font-family: var(--mono); font-size: 12.5px; outline: none; }
  .formula-input:focus { border-color: var(--accent); }
  .grid-wrap { flex: 1 1 auto; min-height: 0; overflow: auto; background: var(--bg); }
  table.grid { border-collapse: collapse; table-layout: fixed; min-width: 100%; }
  .grid th, .grid td {
    border: 1px solid var(--border); padding: 0; height: 28px; vertical-align: middle;
  }
  .grid thead th {
    position: sticky; top: 0; z-index: 2; background: var(--surface); color: var(--muted);
    font-size: 11.5px; font-weight: 600; text-align: center; padding: 4px 8px; user-select: none; cursor: pointer;
  }
  .grid thead th:first-child { left: 0; z-index: 3; width: 44px; cursor: default; }
  .grid tbody th {
    position: sticky; left: 0; z-index: 1; background: var(--surface); color: var(--muted);
    font-size: 11px; font-family: var(--mono); text-align: center; width: 44px; user-select: none;
  }
  .grid td { background: var(--surface); min-width: 110px; max-width: 320px; position: relative; }
  .grid tr:first-child td { font-weight: 600; background: var(--surface-2); }
  .cell-val {
    display: block; width: 100%; height: 100%; padding: 4px 8px; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap; cursor: cell;
  }
  .cell-val.num { text-align: right; font-family: var(--mono); font-variant-numeric: tabular-nums; }
  .cell-val.err { color: #f87171; font-family: var(--mono); }
  .grid td.selected { outline: 2px solid var(--accent); outline-offset: -2px; background: var(--accent-soft); }
  .cell-edit {
    width: 100%; height: 100%; border: 0; border-radius: 0; padding: 4px 8px;
    background: var(--surface); color: var(--text); font-family: var(--mono); font-size: 12.5px; outline: none;
  }
  .tabs {
    flex: none; display: flex; align-items: center; gap: 4px; padding: 6px 14px;
    background: var(--surface); border-top: 1px solid var(--border); overflow-x: auto;
  }
  .tab { padding: 4px 12px; border-radius: 6px; font-size: 12px; }
  .tab[aria-selected="true"] { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
  .status { font-size: 12px; color: var(--muted); }
  @media print {
    .toolbar, .formula-bar, .tabs { display: none !important; }
    .wb { height: auto; }
    .grid-wrap { overflow: visible; }
  }
</style>
</head>
<body>
<div class="wb">
  <header class="toolbar">
    <div class="btn-group">
      <strong>${safeTitle}</strong>
      <span id="wb-status" class="status" role="status"></span>
    </div>
    <div class="btn-group">
      <button id="btn-add-row" type="button" hidden>+ Row</button>
      <button id="btn-add-col" type="button" hidden>+ Column</button>
      <button id="btn-add-sheet" type="button" hidden>+ Sheet</button>
      <button id="btn-save" class="primary" type="button" hidden>Save version</button>
    </div>
  </header>
  <div class="formula-bar">
    <span id="cell-ref" class="cell-ref">A1</span>
    <input id="formula-input" class="formula-input" type="text" placeholder="Value or formula (e.g. =SUM(B2:B5))" aria-label="Cell formula or value" readonly>
  </div>
  <div class="grid-wrap"><table id="grid" class="grid"></table></div>
  <nav id="sheet-tabs" class="tabs" role="tablist" aria-label="Sheets"></nav>
</div>
<script>
(() => {
  const initial = ${initialJson};
  let wb = initial.data;
  let activeSheet = 0;
  let sel = { r: 0, c: 0 };
  let sortState = { sheet: -1, col: -1, dir: 1 };
  let canEdit = false;
  let dirty = false;
  let artifactCap = null;

  const grid = document.getElementById("grid");
  const tabsEl = document.getElementById("sheet-tabs");
  const cellRef = document.getElementById("cell-ref");
  const formulaInput = document.getElementById("formula-input");
  const wbStatus = document.getElementById("wb-status");
  const btnAddRow = document.getElementById("btn-add-row");
  const btnAddCol = document.getElementById("btn-add-col");
  const btnAddSheet = document.getElementById("btn-add-sheet");
  const btnSave = document.getElementById("btn-save");

  function colLetter(idx) {
    let n = idx + 1, out = "";
    while (n > 0) { const rem = (n - 1) % 26; out = String.fromCharCode(65 + rem) + out; n = Math.floor((n - 1) / 26); }
    return out;
  }
  function letterCol(letters) {
    let out = 0;
    for (const ch of letters.toUpperCase()) out = out * 26 + (ch.charCodeAt(0) - 64);
    return out - 1;
  }

  function evaluateWorkbook(sheets) {
    const byName = new Map();
    sheets.forEach((s, i) => byName.set(s.name.toLowerCase(), i));
    const cache = new Map();
    const visiting = new Set();
    const keyOf = (si, r, c) => si + ":" + r + ":" + c;
    const rawCell = (si, r, c) => {
      const row = sheets[si]?.rows[r];
      return !row || c < 0 || c >= row.length ? null : (row[c] ?? null);
    };
    const toNum = (v) => {
      if (typeof v === "number") return Number.isFinite(v) ? v : 0;
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v === "string") {
        if (v.startsWith("#")) throw new Error(v);
        const n = Number(v.replace(/[$,%\\s,]/g, ""));
        return v.trim() !== "" && Number.isFinite(n) ? n : 0;
      }
      return 0;
    };
    const resolveSheet = (name, cur) => {
      if (!name) return cur;
      const idx = byName.get(name.replace(/^'|'$/g, "").toLowerCase());
      if (idx === undefined) throw new Error("#REF!");
      return idx;
    };
    const evalCell = (si, r, c) => {
      const k = keyOf(si, r, c);
      if (cache.has(k)) return cache.get(k);
      const raw = rawCell(si, r, c);
      if (typeof raw !== "string" || !raw.startsWith("=")) { cache.set(k, raw); return raw; }
      if (visiting.has(k)) return "#CYCLE!";
      visiting.add(k);
      let res;
      try { res = evalExpr(raw.slice(1).trim(), si); }
      catch (e) { res = e && typeof e.message === "string" && e.message.startsWith("#") ? e.message : "#ERR!"; }
      finally { visiting.delete(k); }
      cache.set(k, res);
      return res;
    };
    const expandRange = (spec, cur) => {
      const m = /^(?:(?:'([^']+)'|([A-Za-z0-9_ ]+))!)?\\$?([A-Za-z]+)\\$?(\\d+):\\$?([A-Za-z]+)\\$?(\\d+)$/.exec(spec.trim());
      if (!m) throw new Error("#REF!");
      const si = resolveSheet(m[1] || m[2], cur);
      const c1 = letterCol(m[3]), r1 = Number(m[4]) - 1, c2 = letterCol(m[5]), r2 = Number(m[6]) - 1;
      const rMin = Math.min(r1, r2), rMax = Math.max(r1, r2), cMin = Math.min(c1, c2), cMax = Math.max(c1, c2);
      if ((rMax - rMin + 1) * (cMax - cMin + 1) > 10000) throw new Error("#ERR!");
      const vals = [];
      for (let r = rMin; r <= rMax; r++) for (let c = cMin; c <= cMax; c++) vals.push(evalCell(si, r, c));
      return vals;
    };
    const tokenize = (expr) => {
      const tokens = []; let i = 0;
      while (i < expr.length) {
        const ch = expr[i];
        if (/\\s/.test(ch)) { i++; continue; }
        if (ch === '"') {
          let s = "", closed = false; i++;
          while (i < expr.length) {
            if (expr[i] === '"') {
              if (expr[i + 1] === '"') { s += '"'; i += 2; continue; }
              closed = true; i++; break;
            }
            s += expr[i++];
          }
          if (!closed) throw new Error("#ERR!");
          tokens.push({ k: "str", v: s }); continue;
        }
        if (ch === "(" || ch === ")") { tokens.push({ k: "paren", v: ch }); i++; continue; }
        if (ch === ",") { tokens.push({ k: "comma", v: "," }); i++; continue; }
        const two = expr.slice(i, i + 2);
        if (two === "<=" || two === ">=" || two === "<>" || two === "!=") { tokens.push({ k: "op", v: two }); i += 2; continue; }
        if ("+-*/^=<>".includes(ch)) { tokens.push({ k: "op", v: ch }); i++; continue; }
        const rm = /^(?:(?:'[^']+'|[A-Za-z0-9_]+)!)?\\$?[A-Za-z]+\\$?\\d+:\\$?[A-Za-z]+\\$?\\d+/.exec(expr.slice(i));
        if (rm) { tokens.push({ k: "range", v: rm[0] }); i += rm[0].length; continue; }
        const cm = /^(?:(?:'[^']+'|[A-Za-z0-9_]+)!)?\\$?[A-Za-z]+\\$?\\d+(?![A-Za-z0-9_(])/.exec(expr.slice(i));
        if (cm) { tokens.push({ k: "ref", v: cm[0] }); i += cm[0].length; continue; }
        const nm = /^(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?/.exec(expr.slice(i));
        if (nm) { tokens.push({ k: "num", v: nm[0] }); i += nm[0].length; continue; }
        const im = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expr.slice(i));
        if (im) { tokens.push({ k: "ident", v: im[0] }); i += im[0].length; continue; }
        throw new Error("#ERR!");
      }
      return tokens;
    };
    const evalExpr = (expr, si) => {
      const tokens = tokenize(expr); let pos = 0;
      const peek = () => tokens[pos], next = () => tokens[pos++];
      const parseCmp = () => {
        let l = parseAdd();
        while (peek()?.k === "op" && ["=", "!=", "<>", "<", "<=", ">", ">="].includes(peek().v)) {
          const op = next().v, r = parseAdd();
          if (op === "=") l = l === r;
          else if (op === "!=" || op === "<>") l = l !== r;
          else if (op === "<") l = toNum(l) < toNum(r);
          else if (op === "<=") l = toNum(l) <= toNum(r);
          else if (op === ">") l = toNum(l) > toNum(r);
          else l = toNum(l) >= toNum(r);
        }
        return l;
      };
      const parseAdd = () => {
        let l = parseMul();
        while (peek()?.k === "op" && (peek().v === "+" || peek().v === "-")) {
          const op = next().v, r = parseMul();
          l = op === "+" ? toNum(l) + toNum(r) : toNum(l) - toNum(r);
        }
        return l;
      };
      const parseMul = () => {
        let l = parsePow();
        while (peek()?.k === "op" && (peek().v === "*" || peek().v === "/")) {
          const op = next().v, r = parsePow();
          if (op === "/") { const d = toNum(r); if (d === 0) throw new Error("#DIV/0!"); l = toNum(l) / d; }
          else l = toNum(l) * toNum(r);
        }
        return l;
      };
      const parsePow = () => {
        let l = parseUnary();
        while (peek()?.k === "op" && peek().v === "^") { next(); l = Math.pow(toNum(l), toNum(parseUnary())); }
        return l;
      };
      const parseUnary = () => {
        if (peek()?.k === "op" && (peek().v === "-" || peek().v === "+")) {
          const op = next().v, v = parseUnary(); return op === "-" ? -toNum(v) : toNum(v);
        }
        return parsePrimary();
      };
      const parseArgs = () => {
        const groups = [];
        if (peek()?.k === "paren" && peek().v === ")") { next(); return groups; }
        for (;;) {
          if (peek()?.k === "range") groups.push(expandRange(next().v, si));
          else groups.push([parseCmp()]);
          if (peek()?.k === "comma") { next(); continue; }
          if (peek()?.k === "paren" && peek().v === ")") { next(); break; }
          throw new Error("#ERR!");
        }
        return groups;
      };
      const parsePrimary = () => {
        const tok = next();
        if (!tok) throw new Error("#ERR!");
        if (tok.k === "num") return Number(tok.v);
        if (tok.k === "str") return tok.v;
        if (tok.k === "paren" && tok.v === "(") { const v = parseCmp(); if (next()?.v !== ")") throw new Error("#ERR!"); return v; }
        if (tok.k === "ref") {
          const m = /^(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?\\$?([A-Za-z]+)\\$?(\\d+)$/.exec(tok.v);
          if (!m) throw new Error("#REF!");
          return evalCell(resolveSheet(m[1] || m[2], si), Number(m[4]) - 1, letterCol(m[3]));
        }
        if (tok.k === "ident") {
          const fn = tok.v.toUpperCase();
          if (fn === "TRUE") return true;
          if (fn === "FALSE") return false;
          if (peek()?.v !== "(") throw new Error("#NAME?");
          next();
          if (fn === "IF") {
            const evalBranch = () => {
              try { return { ok: true, val: parseCmp() }; }
              catch (err) {
                let depth = 0;
                while (pos < tokens.length) {
                  const t = peek();
                  if (t.k === "paren" && t.v === "(") { depth++; next(); }
                  else if (t.k === "paren" && t.v === ")") { if (depth === 0) break; depth--; next(); }
                  else if (t.k === "comma" && depth === 0) break;
                  else next();
                }
                return { ok: false, err };
              }
            };
            const cond = parseCmp();
            let tRes = { ok: true, val: true }, fRes = { ok: true, val: false };
            if (peek()?.k === "comma") { next(); tRes = evalBranch(); }
            if (peek()?.k === "comma") { next(); fRes = evalBranch(); }
            if (next()?.v !== ")") throw new Error("#ERR!");
            const chosen = cond ? tRes : fRes;
            if (!chosen.ok) throw chosen.err;
            return chosen.val;
          }
          const groups = parseArgs(), flat = groups.flat();
          for (const v of flat) if (typeof v === "string" && v.startsWith("#")) throw new Error(v);
          const nums = flat.filter((v) => typeof v === "number" && Number.isFinite(v));
          if (fn === "SUM") return nums.reduce((a, b) => a + b, 0);
          if (fn === "AVERAGE" || fn === "AVG") { if (!nums.length) throw new Error("#DIV/0!"); return nums.reduce((a, b) => a + b, 0) / nums.length; }
          if (fn === "MIN") return nums.length ? Math.min(...nums) : 0;
          if (fn === "MAX") return nums.length ? Math.max(...nums) : 0;
          if (fn === "COUNT") return nums.length;
          if (fn === "COUNTA") return flat.filter((v) => v !== null && v !== "").length;
          if (fn === "ABS") return Math.abs(toNum(flat[0] ?? 0));
          if (fn === "ROUND") { const f = Math.pow(10, Math.round(toNum(flat[1] ?? 0))); return Math.round(toNum(flat[0] ?? 0) * f) / f; }
          throw new Error("#NAME?");
        }
        throw new Error("#ERR!");
      };
      const out = parseCmp();
      if (pos < tokens.length) throw new Error("#ERR!");
      return out;
    };
    return sheets.map((s, si) => s.rows.map((row, r) => row.map((_, c) => evalCell(si, r, c))));
  }

  function formatDisplay(val, colFmt) {
    if (val === null || val === undefined) return "";
    if (typeof val === "number") {
      if (colFmt === "currency") return new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(val);
      if (colFmt === "percent") return (val * 100).toFixed(1) + "%";
      return Number.isInteger(val) ? val.toLocaleString() : Number(val.toFixed(4)).toLocaleString();
    }
    return String(val);
  }

  function parseInput(raw) {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    if (trimmed.startsWith("=")) return trimmed;
    if (/^-?(?:\\d+\\.?\\d*|\\.\\d+)$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return n;
    }
    return raw;
  }

  function currentSheet() { return wb.sheets[activeSheet]; }
  function colCount(s) {
    let n = Math.max(s.columns?.length || 0, 1);
    for (const r of s.rows) if (r.length > n) n = r.length;
    return n;
  }

  function syncFormulaBar() {
    const s = currentSheet();
    cellRef.textContent = colLetter(sel.c) + (sel.r + 1);
    const raw = s.rows[sel.r]?.[sel.c];
    formulaInput.value = raw === null || raw === undefined ? "" : String(raw);
    formulaInput.readOnly = !canEdit;
  }

  function setCell(r, c, rawText) {
    const s = currentSheet();
    while (s.rows.length <= r) s.rows.push([]);
    while (s.rows[r].length <= c) s.rows[r].push(null);
    s.rows[r][c] = parseInput(rawText);
    dirty = true;
    wbStatus.textContent = "Unsaved edits";
    render();
  }

  function render() {
    const evaluated = evaluateWorkbook(wb.sheets);
    const s = currentSheet();
    const ev = evaluated[activeSheet] || [];
    const cols = colCount(s);
    sel.r = Math.max(0, Math.min(Math.max(0, s.rows.length - 1), sel.r));
    sel.c = Math.max(0, Math.min(cols - 1, sel.c));

    grid.replaceChildren();
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    htr.append(document.createElement("th"));
    for (let c = 0; c < cols; c++) {
      const th = document.createElement("th");
      th.textContent = colLetter(c);
      th.title = "Sort by column " + colLetter(c);
      if (s.columns?.[c]?.width) th.style.width = Math.max(80, s.columns[c].width * 8) + "px";
      th.addEventListener("click", () => {
        if (s.rows.length <= 2) return;
        const header = s.rows[0];
        const body = s.rows.slice(1);
        const hasFormula = body.some((r) => r.some((v) => typeof v === "string" && v.startsWith("=")));
        if (hasFormula) {
          wbStatus.textContent = "Cannot sort a sheet containing row formulas";
          return;
        }
        const dir = sortState.sheet === activeSheet && sortState.col === c ? -sortState.dir : 1;
        sortState = { sheet: activeSheet, col: c, dir };
        const indexed = body.map((row, idx) => ({ row, val: ev[idx + 1]?.[c] ?? null }));
        indexed.sort((a, b) => {
          const av = a.val ?? "", bv = b.val ?? "";
          if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
          return String(av).localeCompare(String(bv), undefined, { numeric: true }) * dir;
        });
        s.rows = [header, ...indexed.map((x) => x.row)];
        if (canEdit) { dirty = true; wbStatus.textContent = "Sorted (unsaved)"; }
        render();
      });
      htr.append(th);
    }
    thead.append(htr);
    grid.append(thead);

    const tbody = document.createElement("tbody");
    s.rows.forEach((row, r) => {
      const tr = document.createElement("tr");
      const rth = document.createElement("th");
      rth.textContent = String(r + 1);
      tr.append(rth);
      for (let c = 0; c < cols; c++) {
        const td = document.createElement("td");
        if (r === sel.r && c === sel.c) td.className = "selected";
        const val = ev[r]?.[c] ?? null;
        const fmt = r === 0 ? "text" : s.columns?.[c]?.format;
        const span = document.createElement("span");
        span.className = "cell-val" + (typeof val === "number" ? " num" : "") + (typeof val === "string" && val.startsWith("#") ? " err" : "");
        span.textContent = formatDisplay(val, fmt);
        td.append(span);
        td.addEventListener("click", () => {
          if (sel.r === r && sel.c === c) return;
          grid.querySelector("td.selected")?.classList.remove("selected");
          sel = { r, c };
          td.classList.add("selected");
          syncFormulaBar();
        });
        td.addEventListener("dblclick", () => {
          if (!canEdit) return;
          sel = { r, c };
          const inp = document.createElement("input");
          inp.className = "cell-edit";
          const raw = s.rows[r]?.[c];
          inp.value = raw === null || raw === undefined ? "" : String(raw);
          td.replaceChildren(inp);
          inp.focus();
          inp.select();
          const commit = () => setCell(r, c, inp.value);
          inp.addEventListener("blur", commit, { once: true });
          inp.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") { ev.preventDefault(); inp.blur(); }
            else if (ev.key === "Escape") { inp.removeEventListener("blur", commit); render(); }
          });
        });
        tr.append(td);
      }
      tbody.append(tr);
    });
    grid.append(tbody);

    tabsEl.replaceChildren();
    wb.sheets.forEach((sh, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tab";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(i === activeSheet));
      b.textContent = sh.name;
      b.addEventListener("click", () => { activeSheet = i; sel = { r: 0, c: 0 }; render(); });
      tabsEl.append(b);
    });

    syncFormulaBar();
  }

  formulaInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && canEdit) {
      ev.preventDefault();
      setCell(sel.r, sel.c, formulaInput.value);
    }
  });
  btnAddRow.addEventListener("click", () => {
    const s = currentSheet();
    s.rows.push(new Array(colCount(s)).fill(null));
    dirty = true; wbStatus.textContent = "Unsaved edits"; render();
  });
  btnAddCol.addEventListener("click", () => {
    const s = currentSheet();
    const cols = colCount(s);
    for (const r of s.rows) { while (r.length <= cols) r.push(null); }
    dirty = true; wbStatus.textContent = "Unsaved edits"; render();
  });
  btnAddSheet.addEventListener("click", () => {
    const used = new Set(wb.sheets.map((s) => s.name.toLowerCase()));
    let n = wb.sheets.length + 1;
    while (used.has("sheet" + n)) n++;
    wb.sheets.push({ name: "Sheet" + n, rows: [["Column A", "Column B"], ["", ""]] });
    activeSheet = wb.sheets.length - 1; sel = { r: 0, c: 0 };
    dirty = true; wbStatus.textContent = "Unsaved edits"; render();
  });
  btnSave.addEventListener("click", async () => {
    if (!artifactCap) return;
    btnSave.disabled = true;
    wbStatus.textContent = "Saving…";
    try {
      await artifactCap.publish({ [initial.dataPath]: { content: JSON.stringify(wb, null, 2), contentType: "application/json" } });
      dirty = false;
      wbStatus.textContent = "Saved new version";
    } catch (err) {
      wbStatus.textContent = err?.message || "Could not save";
    } finally {
      btnSave.disabled = false;
    }
  });

  fetch("./" + initial.dataPath).then((res) => (res.ok ? res.json() : null)).then((fresh) => {
    if (fresh && Array.isArray(fresh.sheets) && fresh.sheets.length > 0 && !dirty) {
      wb = fresh;
      render();
    }
  }).catch(() => {});

  render();

  if (window.claude?.use) {
    Promise.all([window.claude.use("user"), window.claude.use("artifact")]).then(async ([user, art]) => {
      if (art && user && await user.canEdit()) {
        artifactCap = art;
        canEdit = true;
        btnAddRow.hidden = false;
        btnAddCol.hidden = false;
        btnAddSheet.hidden = false;
        btnSave.hidden = false;
        syncFormulaBar();
      }
    }).catch(() => {});
  }
})();
</script>
</body>
</html>`;
}
