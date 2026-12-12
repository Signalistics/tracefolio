// Office & structured data exporters: DOCX (via docx), PPTX (via pptxgenjs), XLSX (via exceljs),
// CSV (RFC 4180, zipped when multi-sheet), and JSON (structured type source or viewer-readable db).
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import {
  BorderStyle, Document, ExternalHyperlink, HeadingLevel, Packer, Paragraph,
  ShadingType, Table, TableCell, TableRow, TextRun, WidthType,
} from "docx";
import ExcelJS from "exceljs";
import { zipSync, strToU8 } from "fflate";
import { marked, type Token, type Tokens } from "marked";
import PptxGenJS from "pptxgenjs";
import type { Config } from "../config";
import { getVersion, NotFoundError } from "../domain/artifacts";
import { exportReadableCollections } from "../domain/db";
import type { Viewer } from "../domain/identity";
import {
  DATA_FILE_FOR, designSystemToCss, evaluateWorkbook, parseDashboardData, parseDesignSystemData, parseSlidesData, parseSpreadsheetData,
  sanitizeExcelSheetName, TypedError,
  type CellFormat, type DashboardData, type SheetData, type SlidesData, type SpreadsheetData,
} from "../domain/types/schemas";
import { blobPath, hasBlob } from "../store/blobs";
import { exportMarkdown } from "./markdown";

type RenderSrc = Parameters<typeof exportMarkdown>[4];
type ExportLive = Parameters<typeof exportMarkdown>[5];

export class UnsupportedFormatError extends Error {
  constructor(readonly code: "unsupported_format", message: string) {
    super(message);
    this.name = "UnsupportedFormatError";
  }
}

function readManifestText(db: Database, cfg: Config, id: string, version: number, filePath: string): string | null {
  const ver = getVersion(db, id, version);
  if (!ver) throw new NotFoundError(id);
  const entry = ver.manifest[filePath];
  if (!entry || !hasBlob(cfg.dataDir, entry.sha)) return null;
  return readFileSync(blobPath(cfg.dataDir, entry.sha), "utf8");
}

function readManifestJson(db: Database, cfg: Config, id: string, version: number, filePath: string): unknown | undefined {
  const text = readManifestText(db, cfg, id, version, filePath);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new TypedError("bad_request", `${filePath} is not valid JSON`);
  }
}

// ---- DOCX (docs artifacts from data/doc.md, or any HTML page via rendered Markdown) ----

const HEADING_MAP = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;

type InlineStyle = { bold?: boolean; italics?: boolean; strike?: boolean };

function inlineRuns(tokens: Token[] | undefined, style: InlineStyle = {}): (TextRun | ExternalHyperlink)[] {
  if (!tokens) return [];
  const out: (TextRun | ExternalHyperlink)[] = [];
  for (const tok of tokens) {
    switch (tok.type) {
      case "paragraph": {
        const p = tok as Tokens.Paragraph;
        out.push(...inlineRuns(p.tokens, style));
        break;
      }
      case "text":
      case "escape": {
        const t = tok as Tokens.Text;
        if ("tokens" in t && Array.isArray(t.tokens) && t.tokens.length > 0) {
          out.push(...inlineRuns(t.tokens, style));
        } else {
          out.push(new TextRun({ text: t.text, ...style }));
        }
        break;
      }
      case "strong":
        out.push(...inlineRuns((tok as Tokens.Strong).tokens, { ...style, bold: true }));
        break;
      case "em":
        out.push(...inlineRuns((tok as Tokens.Em).tokens, { ...style, italics: true }));
        break;
      case "del":
        out.push(...inlineRuns((tok as Tokens.Del).tokens, { ...style, strike: true }));
        break;
      case "codespan":
        out.push(new TextRun({ text: (tok as Tokens.Codespan).text, font: "Consolas", shading: { type: ShadingType.CLEAR, fill: "EEF1F6" }, ...style }));
        break;
      case "br":
        out.push(new TextRun({ break: 1 }));
        break;
      case "link": {
        const l = tok as Tokens.Link;
        const href = l.href ?? "";
        if (/^https?:\/\//i.test(href)) {
          out.push(new ExternalHyperlink({
            link: href,
            children: [new TextRun({ text: l.text || href, style: "Hyperlink", ...style })],
          }));
        } else {
          out.push(new TextRun({ text: l.text || href, ...style }));
        }
        break;
      }
      default:
        if ("text" in tok && typeof tok.text === "string") {
          out.push(new TextRun({ text: tok.text, ...style }));
        }
        break;
    }
  }
  return out;
}

function markdownToDocxBlocks(md: string): (Paragraph | Table)[] {
  const tokens = marked.lexer(md, { gfm: true });
  const blocks: (Paragraph | Table)[] = [];

  for (const tok of tokens) {
    switch (tok.type) {
      case "heading": {
        const h = tok as Tokens.Heading;
        const level = HEADING_MAP[Math.min(5, Math.max(0, h.depth - 1))]!;
        blocks.push(new Paragraph({ heading: level, children: inlineRuns(h.tokens), spacing: { before: 240, after: 120 } }));
        break;
      }
      case "paragraph": {
        const p = tok as Tokens.Paragraph;
        blocks.push(new Paragraph({ children: inlineRuns(p.tokens), spacing: { after: 140 } }));
        break;
      }
      case "blockquote": {
        const bq = tok as Tokens.Blockquote;
        const runs = inlineRuns(bq.tokens, { italics: true });
        blocks.push(new Paragraph({
          children: runs.length > 0 ? runs : [new TextRun({ text: bq.text.trim(), italics: true, color: "555555" })],
          indent: { left: 480 },
          border: { left: { color: "0284C7", space: 12, style: BorderStyle.SINGLE, size: 12 } },
          spacing: { before: 120, after: 140 },
        }));
        break;
      }
      case "code": {
        const c = tok as Tokens.Code;
        for (const line of c.text.split("\n")) {
          blocks.push(new Paragraph({
            children: [new TextRun({ text: line || " ", font: "Consolas", size: 20 })],
            shading: { type: ShadingType.CLEAR, fill: "F1F4F9" },
            indent: { left: 240, right: 240 },
            spacing: { after: 40 },
          }));
        }
        blocks.push(new Paragraph({ text: "", spacing: { after: 100 } }));
        break;
      }
      case "list": {
        const list = tok as Tokens.List;
        list.items.forEach((item, idx) => {
          const runs = inlineRuns(item.tokens);
          if (list.ordered) {
            blocks.push(new Paragraph({
              children: [new TextRun({ text: `${(typeof list.start === "number" ? list.start : 1) + idx}. `, bold: true }), ...runs],
              indent: { left: 360 },
              spacing: { after: 80 },
            }));
          } else {
            blocks.push(new Paragraph({
              children: runs.length > 0 ? runs : [new TextRun({ text: item.text })],
              bullet: { level: 0 },
              spacing: { after: 80 },
            }));
          }
        });
        break;
      }
      case "table": {
        const t = tok as Tokens.Table;
        const headerRow = new TableRow({
          tableHeader: true,
          children: t.header.map((cell) => new TableCell({
            shading: { type: ShadingType.CLEAR, fill: "E8EEF5" },
            children: [new Paragraph({ children: inlineRuns(cell.tokens, { bold: true }) })],
          })),
        });
        const bodyRows = t.rows.map((row) => new TableRow({
          children: row.map((cell) => new TableCell({
            children: [new Paragraph({ children: inlineRuns(cell.tokens) })],
          })),
        }));
        blocks.push(new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [headerRow, ...bodyRows],
        }));
        blocks.push(new Paragraph({ text: "", spacing: { after: 120 } }));
        break;
      }
      case "hr":
        blocks.push(new Paragraph({
          border: { bottom: { color: "CCCCCC", space: 1, style: BorderStyle.SINGLE, size: 6 } },
          spacing: { before: 160, after: 160 },
        }));
        break;
      default:
        break;
    }
  }
  return blocks.length > 0 ? blocks : [new Paragraph({ text: "" })];
}

export async function exportDocx(
  db: Database,
  cfg: Config,
  id: string,
  version: number,
  renderSrc: RenderSrc,
  live: ExportLive,
  title: string,
): Promise<Uint8Array> {
  let md = readManifestText(db, cfg, id, version, DATA_FILE_FOR.docs);
  if (md === null) {
    const rendered = await exportMarkdown(db, cfg, id, version, renderSrc, live);
    if (rendered.kind === "md") {
      md = rendered.text;
    } else {
      // Unpack index.md from markdown zip if the page had images
      const { unzipSync, strFromU8 } = await import("fflate");
      const entries = unzipSync(rendered.bytes);
      md = entries["index.md"] ? strFromU8(entries["index.md"]) : `# ${title}\n`;
    }
  }
  const doc = new Document({
    title,
    creator: "TraceFolio",
    sections: [{ children: markdownToDocxBlocks(md) }],
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}

// ---- PPTX (slides artifacts from data/slides.json) ----

const PPTX_THEMES = {
  obsidian: { bg: "121620", fg: "F3F6FC", muted: "9AA7BF", accent: "38BDF8", codeBg: "0B0E14" },
  editorial: { bg: "FAF8F4", fg: "1B1A17", muted: "5E5A52", accent: "C2410C", codeBg: "EFECE6" },
  cobalt: { bg: "0C1A38", fg: "F4F7FF", muted: "9BB4E0", accent: "60A5FA", codeBg: "071126" },
} as const;

export async function exportPptx(
  db: Database,
  cfg: Config,
  id: string,
  version: number,
  title: string,
): Promise<Uint8Array> {
  const raw = readManifestJson(db, cfg, id, version, DATA_FILE_FOR.slides);
  if (raw === undefined) {
    throw new UnsupportedFormatError("unsupported_format", "PPTX export is available for Slides artifacts (data/slides.json)");
  }
  const deck: SlidesData = parseSlidesData(raw);
  const palette = PPTX_THEMES[deck.theme] ?? PPTX_THEMES.obsidian;
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE"; // 13.333 x 7.5 in (16:9)
  pptx.title = title;
  pptx.author = "TraceFolio";

  deck.slides.forEach((s, idx) => {
    const slide = pptx.addSlide();
    slide.background = { color: palette.bg };

    if (s.layout === "title") {
      slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.16, h: 7.5, fill: { color: palette.accent } });
      slide.addText(s.title || title, { x: 0.9, y: 2.3, w: 11.5, h: 1.5, fontSize: 40, bold: true, color: palette.fg, fontFace: "Calibri" });
      if (s.subtitle) {
        slide.addText(s.subtitle, { x: 0.9, y: 3.9, w: 11.2, h: 1.1, fontSize: 20, color: palette.muted, fontFace: "Calibri" });
      }
    } else if (s.layout === "section") {
      slide.addText(s.title, { x: 1.0, y: 2.5, w: 11.3, h: 1.4, fontSize: 40, bold: true, color: palette.accent, align: "center", fontFace: "Calibri" });
      if (s.subtitle) {
        slide.addText(s.subtitle, { x: 1.4, y: 4.0, w: 10.5, h: 1.0, fontSize: 20, color: palette.muted, align: "center", fontFace: "Calibri" });
      }
    } else if (s.layout === "quote") {
      if (s.title) slide.addText(s.title, { x: 0.8, y: 0.6, w: 11.7, h: 0.7, fontSize: 24, bold: true, color: palette.muted, fontFace: "Calibri" });
      slide.addShape(pptx.ShapeType.rect, { x: 0.9, y: 2.0, w: 0.08, h: 3.2, fill: { color: palette.accent } });
      slide.addText(s.quote?.text || s.body || "", { x: 1.25, y: 2.0, w: 10.8, h: 2.6, fontSize: 28, italic: true, color: palette.fg, fontFace: "Calibri", valign: "middle" });
      if (s.quote?.attribution || s.subtitle) {
        slide.addText(`— ${s.quote?.attribution || s.subtitle}`, { x: 1.25, y: 4.7, w: 10.8, h: 0.6, fontSize: 18, color: palette.muted, fontFace: "Calibri" });
      }
    } else if (s.layout === "code") {
      if (s.title) slide.addText(s.title, { x: 0.8, y: 0.55, w: 11.7, h: 0.75, fontSize: 28, bold: true, color: palette.fg, fontFace: "Calibri" });
      slide.addShape(pptx.ShapeType.roundRect, { x: 0.8, y: 1.5, w: 11.7, h: 5.1, fill: { color: palette.codeBg }, rectRadius: 0.12 });
      slide.addText(s.code?.content || s.body || "", { x: 1.05, y: 1.7, w: 11.2, h: 4.7, fontSize: 14, fontFace: "Consolas", color: palette.fg, valign: "top" });
    } else if (s.layout === "two-column") {
      if (s.title) slide.addText(s.title, { x: 0.8, y: 0.55, w: 11.7, h: 0.75, fontSize: 30, bold: true, color: palette.fg, fontFace: "Calibri" });
      const drawCol = (col: typeof s.left, x: number) => {
        if (!col) return;
        let y = 1.65;
        if (col.heading) {
          slide.addText(col.heading, { x, y, w: 5.5, h: 0.55, fontSize: 20, bold: true, color: palette.accent, fontFace: "Calibri" });
          y += 0.65;
        }
        if (col.bullets && col.bullets.length > 0) {
          const items = col.bullets.map((b) => ({ text: b, options: { bullet: true, paraSpaceAfter: 10 } }));
          if (col.body) items.push({ text: col.body, options: { bullet: false, paraSpaceAfter: 6 } });
          slide.addText(items, {
            x, y, w: 5.5, h: 4.5, fontSize: 18, color: palette.fg, fontFace: "Calibri", valign: "top",
          });
        } else if (col.body) {
          slide.addText(col.body, { x, y, w: 5.5, h: 4.5, fontSize: 18, color: palette.muted, fontFace: "Calibri", valign: "top" });
        }
      };
      drawCol(s.left, 0.8);
      drawCol(s.right, 6.9);
    } else {
      if (s.title) slide.addText(s.title, { x: 0.8, y: 0.55, w: 11.7, h: 0.75, fontSize: 30, bold: true, color: palette.fg, fontFace: "Calibri" });
      if (s.bullets && s.bullets.length > 0) {
        const items = s.bullets.map((b) => ({ text: b, options: { bullet: true, paraSpaceAfter: 12 } }));
        if (s.body) items.push({ text: s.body, options: { bullet: false, paraSpaceAfter: 8 } });
        slide.addText(items, {
          x: 0.9, y: 1.65, w: 11.4, h: 4.9, fontSize: 20, color: palette.fg, fontFace: "Calibri", valign: "top",
        });
      } else if (s.body) {
        slide.addText(s.body, { x: 0.9, y: 1.65, w: 11.4, h: 4.9, fontSize: 20, color: palette.muted, fontFace: "Calibri", valign: "top" });
      }
    }

    slide.addText(`${idx + 1} / ${deck.slides.length}`, { x: 11.6, y: 6.95, w: 1.2, h: 0.35, fontSize: 11, color: palette.muted, align: "right", fontFace: "Consolas" });
    if (s.notes) slide.addNotes(s.notes);
  });

  return (await pptx.write({ outputType: "uint8array" })) as Uint8Array;
}

// ---- Tabular extraction (spreadsheet, dashboard, or viewer-readable db collections) ----

type ExportSheet = {
  name: string;
  allowFormulas: boolean;
  columns?: { width?: number; format?: CellFormat }[];
  rawRows: (string | number | boolean | null)[][];
  evalRows: (string | number | boolean | null)[][];
};

function sanitizeSheetTabName(name: string, used: Set<string>): string {
  return sanitizeExcelSheetName(name, "Sheet", used);
}

function tabularSheetsFor(
  db: Database,
  cfg: Config,
  id: string,
  version: number,
  viewer: Viewer,
): ExportSheet[] | null {
  const sheetRaw = readManifestJson(db, cfg, id, version, DATA_FILE_FOR.spreadsheet);
  if (sheetRaw !== undefined) {
    const wb: SpreadsheetData = parseSpreadsheetData(sheetRaw);
    const evalWb = evaluateWorkbook(wb.sheets);
    const used = new Set<string>();
    return wb.sheets.map((s: SheetData, si: number) => ({
      name: sanitizeSheetTabName(s.name, used),
      allowFormulas: true,
      columns: s.columns,
      rawRows: s.rows,
      evalRows: evalWb[si] ?? s.rows,
    }));
  }

  const dashRaw = readManifestJson(db, cfg, id, version, DATA_FILE_FOR.dashboard);
  const used = new Set<string>();
  const out: ExportSheet[] = [];
  if (dashRaw !== undefined) {
    const dash: DashboardData = parseDashboardData(dashRaw);
    if (dash.kpis.length > 0) {
      const rows: (string | number | boolean | null)[][] = [
        ["Metric", "Value", "Delta", "Trend"],
        ...dash.kpis.map((k) => [k.label, k.value, k.delta ?? null, k.trend ?? null]),
      ];
      out.push({ name: sanitizeSheetTabName("KPIs", used), allowFormulas: false, rawRows: rows, evalRows: rows });
    }
    for (const t of dash.tables) {
      const rows = [t.columns, ...t.rows];
      out.push({ name: sanitizeSheetTabName(t.title, used), allowFormulas: false, rawRows: rows, evalRows: rows });
    }
    for (const ch of dash.charts) {
      const header = ["Label", ...ch.series.map((s) => s.name)];
      const rows = [header, ...ch.labels.map((lbl, idx) => [lbl, ...ch.series.map((s) => s.values[idx] ?? null)])];
      out.push({ name: sanitizeSheetTabName(ch.title, used), allowFormulas: false, rawRows: rows, evalRows: rows });
    }
  }

  const collections = exportReadableCollections(db, cfg, viewer, id);
  if (collections !== null) {
    for (const [colName, docs] of Object.entries(collections)) {
      if (docs.length === 0) continue;
      const keys = [...new Set(docs.flatMap((d) => Object.keys(d.data)))];
      const header = ["id", ...keys];
      const rows = [
        header,
        ...docs.map((d) => [
          d.id,
          ...keys.map((k) => {
            const v = d.data[k];
            if (v === null || v === undefined) return null;
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
            return JSON.stringify(v);
          }),
        ]),
      ];
      out.push({ name: sanitizeSheetTabName(colName, used), allowFormulas: false, rawRows: rows, evalRows: rows });
    }
  }

  return out.length > 0 ? out : null;
}

// ---- XLSX (via exceljs, preserving live formulas on spreadsheet sheets only) ----

export async function exportXlsx(
  db: Database,
  cfg: Config,
  id: string,
  version: number,
  viewer: Viewer,
  title: string,
): Promise<Uint8Array> {
  const sheets = tabularSheetsFor(db, cfg, id, version, viewer);
  if (!sheets) {
    throw new UnsupportedFormatError("unsupported_format", "XLSX export is available for Spreadsheet, Dashboard, or db-backed artifacts");
  }
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "TraceFolio";
  workbook.title = title;

  for (const s of sheets) {
    const ws = workbook.addWorksheet(s.name);
    s.rawRows.forEach((row, rIdx) => {
      const excelRow = ws.addRow(
        row.map((raw, cIdx) => {
          const ev = s.evalRows[rIdx]?.[cIdx] ?? raw;
          if (s.allowFormulas && typeof raw === "string" && raw.startsWith("=")) {
            return { formula: raw.slice(1), result: ev ?? undefined };
          }
          return raw;
        }),
      );
      if (rIdx === 0) {
        excelRow.font = { bold: true };
        excelRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8EEF5" } };
      } else if (s.columns) {
        excelRow.eachCell((cell, colNumber) => {
          const fmt = s.columns?.[colNumber - 1]?.format;
          if (fmt === "currency") cell.numFmt = "$#,##0.00";
          else if (fmt === "percent") cell.numFmt = "0.0%";
          else if (fmt === "number") cell.numFmt = "#,##0.##";
        });
      }
    });
    let maxCols = Math.max(s.columns?.length ?? 0, 1);
    for (const r of s.rawRows) if (r.length > maxCols) maxCols = r.length;
    for (let c = 1; c <= maxCols; c++) {
      const col = ws.getColumn(c);
      const specW = s.columns?.[c - 1]?.width;
      if (specW) {
        col.width = specW;
      } else {
        let best = 10;
        for (const r of s.evalRows) {
          const len = String(r[c - 1] ?? "").length + 3;
          if (len > best) best = Math.min(48, len);
        }
        col.width = best;
      }
    }
  }

  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

// ---- CSV (RFC 4180; single .csv for one sheet, .zip of CSVs for multiple sheets) ----

function csvCell(v: string | number | boolean | null | undefined, neutralizeFormula: boolean): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (neutralizeFormula && typeof v === "string" && /^[\t\r]*[=+\-@]/.test(s) && !/^-?(?:\d+\.?\d*|\.\d+)$/.test(s.trim())) {
    s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sheetToCsv(rows: (string | number | boolean | null)[][], neutralizeFormula: boolean): string {
  return rows.map((r) => r.map((v) => csvCell(v, neutralizeFormula)).join(",")).join("\r\n") + "\r\n";
}

export function exportCsv(
  db: Database,
  cfg: Config,
  id: string,
  version: number,
  viewer: Viewer,
): { kind: "csv"; text: string } | { kind: "zip"; bytes: Uint8Array } {
  const sheets = tabularSheetsFor(db, cfg, id, version, viewer);
  if (!sheets) {
    throw new UnsupportedFormatError("unsupported_format", "CSV export is available for Spreadsheet, Dashboard, or db-backed artifacts");
  }
  if (sheets.length === 1) {
    const s = sheets[0]!;
    return { kind: "csv", text: sheetToCsv(s.evalRows, !s.allowFormulas) };
  }
  const files: Record<string, Uint8Array> = {};
  const used = new Set<string>();
  for (const s of sheets) {
    const base = s.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "sheet";
    let name = `${base}.csv`;
    let n = 2;
    while (used.has(name)) name = `${base}-${n++}.csv`;
    used.add(name);
    files[name] = strToU8(sheetToCsv(s.evalRows, !s.allowFormulas));
  }
  return { kind: "zip", bytes: zipSync(files, { level: 6 }) };
}

export function exportCss(
  db: Database,
  cfg: Config,
  id: string,
  version: number,
  title: string,
): string {
  const raw = readManifestJson(db, cfg, id, version, DATA_FILE_FOR["design-system"]);
  if (raw === undefined) {
    throw new UnsupportedFormatError("unsupported_format", "CSS token export is available for Design System artifacts");
  }
  const data = parseDesignSystemData(raw);
  return designSystemToCss(title, data);
}

// ---- JSON (structured type source file or viewer-readable db collections) ----

export function exportJson(
  db: Database,
  cfg: Config,
  id: string,
  version: number,
  viewer: Viewer,
  title: string,
): string {
  for (const path of [
    DATA_FILE_FOR.spreadsheet,
    DATA_FILE_FOR.slides,
    DATA_FILE_FOR.dashboard,
    DATA_FILE_FOR.design,
    DATA_FILE_FOR["design-system"],
  ]) {
    const json = readManifestJson(db, cfg, id, version, path);
    if (json !== undefined) return JSON.stringify(json, null, 2) + "\n";
  }
  const docMd = readManifestText(db, cfg, id, version, DATA_FILE_FOR.docs);
  if (docMd !== null) {
    return JSON.stringify({ title, markdown: docMd }, null, 2) + "\n";
  }
  const collections = exportReadableCollections(db, cfg, viewer, id);
  if (collections !== null) {
    return JSON.stringify({ title, collections }, null, 2) + "\n";
  }
  throw new UnsupportedFormatError("unsupported_format", "JSON export is available for structured types (Docs, Slides, Spreadsheet, Dashboard, Design, Design System) or db-backed artifacts");
}
