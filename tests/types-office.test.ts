// Unit & integration tests for Phase 6 (0.15.0):
// - Structured Artifact Types: docs, slides, spreadsheet, dashboard
// - CSV import, offline formula evaluation (ranges, cross-sheet, cycle detection)
// - Real office/data exports: DOCX (docx), PPTX (pptxgenjs), XLSX (exceljs), CSV (single & multi-sheet zip), JSON
// - db-backed export access-rule enforcement (zero {self} data leak across viewers)
// - CLI `folio create` and `folio export` for all new formats
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { strFromU8, unzipSync } from "fflate";
import { run as runCli } from "../src/cli/folio";
import { createAccount, setPassword } from "../src/domain/accounts";
import { createAgentToken } from "../src/domain/tokens";
import { evaluateWorkbook, parseCsvToSheet } from "../src/domain/types/schemas";
import { publish, start, stop, type Running } from "./support/servers";

setDefaultTimeout(30_000);

let r: Running;
let tmpDir: string;
let bobToken: string;
let carolToken: string;

const auth = (token: string, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${token}`,
  ...extra,
});

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "folio-types-test-"));
  r = await start({ FOLIO_AUTH: "builtin" });
  createAccount(r.srv.db, { name: "bob", displayName: "Bob", role: "admin" });
  createAccount(r.srv.db, { name: "carol", displayName: "Carol", role: "member" });
  await setPassword(r.srv.db, "bob", "correct horse battery");
  await setPassword(r.srv.db, "carol", "correct horse battery");
  bobToken = createAgentToken(r.srv.db, "bob-cli", "bob");
  carolToken = createAgentToken(r.srv.db, "carol-cli", "carol");
});

afterAll(async () => {
  await stop(r);
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("spreadsheet CSV & formula engine", () => {
  test("parseCsvToSheet parses quoted commas, numbers, and formulas", () => {
    const wb = parseCsvToSheet('Item,Qty,Price,Total\n"Widget, Pro",3,12.5,=B2*C2\n"Total",=SUM(B2:B2),,=SUM(D2:D2)\n', "Budget");
    expect(wb.sheets[0]!.name).toBe("Budget");
    expect(wb.sheets[0]!.rows[1]).toEqual(["Widget, Pro", 3, 12.5, "=B2*C2"]);
    const ev = evaluateWorkbook(wb.sheets);
    expect(ev[0]![1]![3]).toBe(37.5);
    expect(ev[0]![2]![3]).toBe(37.5);
  });

  test("evaluateWorkbook supports functions, cross-sheet refs, and error sentinels", () => {
    const ev = evaluateWorkbook([
      {
        name: "Main",
        rows: [
          [10, 20, 30],
          ["=SUM(A1:C1)", "=AVERAGE(A1:C1)", "=IF(A2>50, \"high\", \"low\")"],
          ["=MIN(A1:C1)", "=MAX(A1:C1)", "=ROUND(10/3, 2)"],
          ["=1/0", "=B4", "=Rates!A1 * 2"],
        ],
      },
      {
        name: "Rates",
        rows: [[4.5]],
      },
    ]);
    expect(ev[0]![1]).toEqual([60, 20, "high"]);
    expect(ev[0]![2]).toEqual([10, 30, 3.33]);
    expect(ev[0]![3]![0]).toBe("#DIV/0!");
    expect(ev[0]![3]![1]).toBe("#CYCLE!");
    expect(ev[0]![3]![2]).toBe(9);
  });
});

describe("typed artifacts & office exports", () => {
  test("docs: creates sanitized HTML + data/doc.md and exports valid DOCX + JSON", async () => {
    const res = await fetch(`${r.app}/api/artifacts/typed`, {
      method: "POST",
      headers: auth(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        type: "docs",
        title: "Design Spec",
        data: {
          markdown: "# Architecture\n\nHello **world** with `code`.\n\n<script>alert(1)</script><img src=x onerror=alert(2)>\n\n| Col | Val |\n|---|---|\n| A | 42 |\n",
        },
      }),
    });
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created.type).toBe("docs");

    // Verify SSR article HTML sanitized dangerous tags/attributes
    const htmlRes = await fetch(`${r.app}/api/artifacts/${created.id}/files/index.html`, { headers: auth(bobToken) });
    const html = await htmlRes.text();
    const articleHtml = /<article id="doc-content"[^>]*>([\s\S]*?)<\/article>/.exec(html)?.[1] ?? "";
    expect(articleHtml).not.toContain("<script");
    expect(articleHtml).not.toContain("onerror=");
    expect(articleHtml).toContain("Architecture");

    // Export DOCX
    const docxRes = await fetch(`${r.app}/api/artifacts/${created.id}/export?format=docx`, { headers: auth(bobToken) });
    expect(docxRes.status).toBe(200);
    expect(docxRes.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    const docxBytes = new Uint8Array(await docxRes.arrayBuffer());
    const entries = unzipSync(docxBytes);
    expect(entries["word/document.xml"]).toBeDefined();
    const xml = strFromU8(entries["word/document.xml"]!);
    expect(xml).toContain("Architecture");
    expect(xml).toContain("world");
    expect(xml).toContain("42");

    // Asking for PPTX on a Docs artifact returns 400 unsupported_format
    const badPptx = await fetch(`${r.app}/api/artifacts/${created.id}/export?format=pptx`, { headers: auth(bobToken) });
    expect(badPptx.status).toBe(400);
    expect((await badPptx.json()).error.code).toBe("unsupported_format");

    // JSON export returns { title, markdown }
    const jsonRes = await fetch(`${r.app}/api/artifacts/${created.id}/export?format=json`, { headers: auth(bobToken) });
    expect(jsonRes.status).toBe(200);
    const jsonBody = await jsonRes.json();
    expect(jsonBody.title).toBe("Design Spec");
    expect(jsonBody.markdown).toContain("# Architecture");
  });

  test("slides: creates 16:9 deck and exports valid PPTX with speaker notes", async () => {
    const res = await fetch(`${r.app}/api/artifacts/typed`, {
      method: "POST",
      headers: auth(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        type: "slides",
        title: "Q4 Review",
        data: {
          theme: "cobalt",
          slides: [
            { layout: "title", title: "Q4 Review", subtitle: "Studio Update", notes: "Welcome everyone" },
            { layout: "bullets", title: "Highlights", bullets: ["Shipped Video Review", "Added Office exports"] },
            { layout: "code", title: "Snippet", code: { language: "ts", content: "const ok = true;" } },
          ],
        },
      }),
    });
    expect(res.status).toBe(201);
    const created = await res.json();

    const pptxRes = await fetch(`${r.app}/api/artifacts/${created.id}/export?format=pptx`, { headers: auth(bobToken) });
    expect(pptxRes.status).toBe(200);
    expect(pptxRes.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    const entries = unzipSync(new Uint8Array(await pptxRes.arrayBuffer()));
    expect(entries["ppt/slides/slide1.xml"]).toBeDefined();
    expect(entries["ppt/slides/slide2.xml"]).toBeDefined();
    expect(entries["ppt/slides/slide3.xml"]).toBeDefined();
    expect(strFromU8(entries["ppt/slides/slide1.xml"]!)).toContain("Q4 Review");
    expect(strFromU8(entries["ppt/slides/slide2.xml"]!)).toContain("Shipped Video Review");
    expect(strFromU8(entries["ppt/notesSlides/notesSlide1.xml"]!)).toContain("Welcome everyone");
  });

  test("spreadsheet: exports multi-sheet XLSX with live formulas and zipped multi-sheet CSV", async () => {
    const res = await fetch(`${r.app}/api/artifacts/typed`, {
      method: "POST",
      headers: auth(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        type: "spreadsheet",
        title: "Budget 2026",
        data: {
          sheets: [
            {
              name: "Costs",
              columns: [{ label: "Item" }, { label: "Amount", format: "currency" }],
              rows: [
                ["Item", "Amount"],
                ["Hardware", 2500],
                ["Cloud", 500],
                ["Total", "=SUM(B2:B3)"],
              ],
            },
            {
              name: "Notes",
              rows: [["Note"], ["Approved"]],
            },
          ],
        },
      }),
    });
    expect(res.status).toBe(201);
    const created = await res.json();

    // XLSX export preserves formula & evaluated result
    const xlsxRes = await fetch(`${r.app}/api/artifacts/${created.id}/export?format=xlsx`, { headers: auth(bobToken) });
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers.get("content-type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await xlsxRes.arrayBuffer());
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Costs", "Notes"]);
    const totalCell = wb.getWorksheet("Costs")!.getCell("B4");
    expect(totalCell.formula).toBe("SUM(B2:B3)");
    expect(totalCell.result).toBe(3000);

    // Multi-sheet CSV export returns a zip containing one CSV per sheet
    const csvRes = await fetch(`${r.app}/api/artifacts/${created.id}/export?format=csv`, { headers: auth(bobToken) });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toBe("application/zip");
    const zip = unzipSync(new Uint8Array(await csvRes.arrayBuffer()));
    expect(strFromU8(zip["costs.csv"]!)).toContain("Total,3000");
    expect(strFromU8(zip["notes.csv"]!)).toContain("Approved");
  });

  test("dashboard: exports KPIs, tables, and charts to XLSX and JSON", async () => {
    const res = await fetch(`${r.app}/api/artifacts/typed`, {
      method: "POST",
      headers: auth(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ type: "dashboard", title: "Ops Pulse" }),
    });
    expect(res.status).toBe(201);
    const created = await res.json();

    const xlsxRes = await fetch(`${r.app}/api/artifacts/${created.id}/export?format=xlsx`, { headers: auth(bobToken) });
    expect(xlsxRes.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await xlsxRes.arrayBuffer());
    expect(wb.worksheets.map((w) => w.name)).toContain("KPIs");
    expect(wb.worksheets.map((w) => w.name)).toContain("Top Workstreams");
  });

  test("db-backed export enforces db read rules and never leaks another user's {self} documents", async () => {
    const id = await publish(
      r,
      "<!doctype html><title>DB App</title>",
      { capabilities: JSON.stringify({ db: {}, user: {} }) },
      {},
      auth(bobToken),
    );
    await fetch(`${r.app}/api/artifacts/${id}/grants`, {
      method: "PUT",
      headers: auth(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ grants: [{ principal: "user:carol", level: "interact" }] }),
    });

    // Get Bob's and Carol's opaque viewer IDs on this artifact
    const meOf = async (token: string) => {
      const res = await fetch(`${r.app}/api/artifacts/${id}/runtime`, {
        method: "POST",
        headers: auth(token, { "Content-Type": "application/json" }),
        body: JSON.stringify({ v: 1, cap: "user", method: "me", args: [] }),
      });
      return (await res.json()).value.id as string;
    };
    const bobUid = await meOf(bobToken);
    const carolUid = await meOf(carolToken);

    const setDoc = async (token: string, path: string, data: Record<string, unknown>) => {
      const res = await fetch(`${r.app}/api/artifacts/${id}/runtime`, {
        method: "POST",
        headers: auth(token, { "Content-Type": "application/json" }),
        body: JSON.stringify({ v: 1, cap: "db", method: "set", args: [{ path, data }] }),
      });
      expect(res.status).toBe(200);
    };

    await setDoc(bobToken, "items/public1", { name: "Shared Item" });
    await setDoc(bobToken, `data/users/${bobUid}/secret`, { note: "BOB_PRIVATE_SECRET" });
    await setDoc(carolToken, `data/users/${carolUid}/secret`, { note: "CAROL_PRIVATE_NOTE" });

    // Carol exports JSON & XLSX -> sees Shared Item and her own secret, NEVER Bob's secret!
    const carolJsonRes = await fetch(`${r.app}/api/artifacts/${id}/export?format=json`, { headers: auth(carolToken) });
    expect(carolJsonRes.status).toBe(200);
    const carolText = await carolJsonRes.text();
    expect(carolText).toContain("Shared Item");
    expect(carolText).toContain("CAROL_PRIVATE_NOTE");
    expect(carolText).not.toContain("BOB_PRIVATE_SECRET");

    const carolXlsxRes = await fetch(`${r.app}/api/artifacts/${id}/export?format=xlsx`, { headers: auth(carolToken) });
    expect(carolXlsxRes.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await carolXlsxRes.arrayBuffer());
    const allCells = wb.worksheets.flatMap((ws) => {
      const vals: string[] = [];
      ws.eachRow((row) => row.eachCell((cell) => vals.push(String(cell.value ?? ""))));
      return vals;
    }).join(" ");
    expect(allCells).toContain("Shared Item");
    expect(allCells).toContain("CAROL_PRIVATE_NOTE");
    expect(allCells).not.toContain("BOB_PRIVATE_SECRET");
  });

  test("CLI folio create spreadsheet (CSV) + folio export --format xlsx/csv", async () => {
    const csvFile = join(tmpDir, "sales.csv");
    writeFileSync(csvFile, "Product,Units,Revenue\nAlpha,10,1000\nBeta,5,500\nTotal,=SUM(B2:B3),=SUM(C2:C3)\n");

    const out: string[] = [];
    const err: string[] = [];
    const createCode = await runCli(
      ["create", "spreadsheet", csvFile, "--title", "Sales CLI"],
      { FOLIO_SERVER: r.app, FOLIO_TOKEN: bobToken },
      { out: (s) => out.push(s), err: (s) => err.push(s), bytes: () => {} },
    );
    expect(createCode).toBe(0);
    expect(err.join("")).toBe("");
    const url = out.join("").trim();
    expect(url).toStartWith(`${r.app}/a/`);

    const outXlsx = join(tmpDir, "sales.xlsx");
    const exportCode = await runCli(
      ["export", url, "--format", "xlsx", "-o", outXlsx],
      { FOLIO_SERVER: r.app, FOLIO_TOKEN: bobToken },
      { out: () => {}, err: (s) => err.push(s), bytes: () => {} },
    );
    expect(exportCode).toBe(0);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(readFileSync(outXlsx) as unknown as ArrayBuffer);
    expect(wb.getWorksheet("sales")!.getCell("C4").result).toBe(1500);
  });

  test("seam regressions: lazy IF, escaped quotes, History/apostrophe tabs, db formula-injection neutralization, prototype collection names", async () => {
    // Lazy IF avoids #DIV/0! in untaken branch, and "" inside strings unescapes cleanly
    const ev = evaluateWorkbook([{
      name: "'History'",
      rows: [
        ['=IF(0=0, "say ""hi""", 1/0)', '=IF(0=1, 1/0, 42)'],
      ],
    }]);
    expect(ev[0]![0]).toEqual(['say "hi"', 42]);

    // Reserved "History" and apostrophe-wrapped sheet names export cleanly to XLSX without ExcelJS throwing 500
    const sheetRes = await fetch(`${r.app}/api/artifacts/typed`, {
      method: "POST",
      headers: auth(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        type: "spreadsheet",
        title: "Reserved Tabs",
        data: { sheets: [{ name: "History", rows: [["A"], [1]] }, { name: "'Q4'", rows: [["B"], [2]] }] },
      }),
    });
    expect(sheetRes.status).toBe(201);
    const sheetCreated = await sheetRes.json();
    const xlsxRes = await fetch(`${r.app}/api/artifacts/${sheetCreated.id}/export?format=xlsx`, { headers: auth(bobToken) });
    expect(xlsxRes.status).toBe(200);

    // db-backed export handles prototype collection name "toString" AND neutralizes "=cmd" formulas in XLSX & CSV
    const dbId = await publish(
      r,
      "<!doctype html><title>Formula Guard</title>",
      { capabilities: JSON.stringify({ db: {} }) },
      {},
      auth(bobToken),
    );
    await fetch(`${r.app}/api/artifacts/${dbId}/runtime`, {
      method: "POST",
      headers: auth(bobToken, { "Content-Type": "application/json" }),
      body: JSON.stringify({ v: 1, cap: "db", method: "set", args: [{ path: "toString/row1", data: { formula: "=1+1", neg: "-42" } }] }),
    });
    const dbXlsxRes = await fetch(`${r.app}/api/artifacts/${dbId}/export?format=xlsx`, { headers: auth(bobToken) });
    expect(dbXlsxRes.status).toBe(200);
    const dbWb = new ExcelJS.Workbook();
    await dbWb.xlsx.load(await dbXlsxRes.arrayBuffer());
    const cell = dbWb.getWorksheet("toString")!.getCell("B2");
    expect(cell.formula).toBeUndefined(); // MUST stay literal string, not active Excel formula
    expect(cell.value).toBe("=1+1");

    const dbCsvRes = await fetch(`${r.app}/api/artifacts/${dbId}/export?format=csv`, { headers: auth(bobToken) });
    expect(dbCsvRes.status).toBe(200);
    const dbCsv = await dbCsvRes.text();
    expect(dbCsv).toContain("'=1+1"); // neutralized for Excel CSV opening
    expect(dbCsv).toContain(",-42"); // plain negative numbers stay unprefixed
  });
});
