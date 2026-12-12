// Export: the one entry the HTTP layer calls. Picks the exporter for a format, mints the view link
// the renderer loads (for the viewer who asked, so the page sees what they see) and names the file.
import type { BunFile } from "bun";
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { getArtifact, getVersion, NotFoundError } from "../domain/artifacts";
import { actingUser } from "../domain/access";
import { ClientGoneError } from "../domain/clientgone";
import type { Viewer } from "../domain/identity";
import { exportBundle } from "./bundle";
import { exportMarkdown } from "./markdown";
import { exportCss, exportCsv, exportDocx, exportJson, exportPptx, exportXlsx, UnsupportedFormatError } from "./office";
import { exportPdf, exportPng, type Paper } from "./pdf";
import { enterExportQueue } from "./queue";
import { renderLink } from "./renderlink";
import { exportSingleFile } from "./singlefile";
import { spoolExport } from "./spool";

export { PAPERS, type Paper } from "./pdf";
export { UnsupportedFormatError } from "./office";
export const FORMATS = ["pdf", "png", "md", "html", "zip", "docx", "pptx", "xlsx", "csv", "json", "css"] as const;
export type Format = (typeof FORMATS)[number];

export type ExportResult = { file: BunFile; contentType: string; filename: string };
type Built = { body: Uint8Array | string; contentType: string; filename: string };

const MAX_SLUG = 60;

// Lower-case ASCII letters, digits and hyphens: safe in a header and in any file system.
export function slug(title: string): string {
  const s = title.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, MAX_SLUG).replace(/-+$/, "");
  return s === "" ? "artifact" : s;
}

type Request = { id: string; version: number; viewer: Viewer; format: Format; paper: Paper; signal?: AbortSignal };

// Every format waits for a slot and keeps it until its file is on disk; the client then reads the
// file at whatever pace it likes, holding no slot and no memory.
export async function exportArtifact(db: Database, cfg: Config, request: Request): Promise<ExportResult> {
  const artifact = getArtifact(db, request.id);
  if (!artifact || !getVersion(db, request.id, request.version)) throw new NotFoundError(request.id);
  const release = await enterExportQueue(request.signal);
  try {
    return await buildToFile(db, cfg, request, artifact.title);
  } finally {
    release(); // collects the working copies, so the body must be out of scope by now
  }
}

async function buildToFile(db: Database, cfg: Config, request: Request, title: string): Promise<ExportResult> {
  const { body, contentType, filename } = await build(db, cfg, request, title);
  if (request.signal?.aborted) throw new ClientGoneError();
  return { file: await spoolExport(cfg.dataDir, body), contentType, filename };
}

async function build(db: Database, cfg: Config, { id, version: n, viewer, format, paper }: Request, title: string): Promise<Built> {
  const name = (extension: string) => `${slug(title)}-v${n}.${extension}`;
  const renderSrc = renderLink(db, cfg, id, n, actingUser(viewer));

  // The page's runtime reads its data as the exporting viewer, read-only.
  const live = { artifactId: id, version: n, viewer };

  switch (format) {
    case "pdf":
      return { body: await exportPdf(db, cfg, renderSrc, live, paper), contentType: "application/pdf", filename: name("pdf") };
    case "png":
      return { body: await exportPng(db, cfg, renderSrc, live), contentType: "image/png", filename: name("png") };
    case "md": {
      const out = await exportMarkdown(db, cfg, id, n, renderSrc, live);
      return out.kind === "md"
        ? { body: out.text, contentType: "text/markdown; charset=utf-8", filename: name("md") }
        : { body: out.bytes, contentType: "application/zip", filename: name("zip") };
    }
    case "html":
      return { body: await exportSingleFile(db, cfg, id, n), contentType: "text/html; charset=utf-8", filename: name("html") };
    case "zip":
      return { body: await exportBundle(db, cfg, id, n), contentType: "application/zip", filename: name("zip") };
    case "docx":
      return {
        body: await exportDocx(db, cfg, id, n, renderSrc, live, title),
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename: name("docx"),
      };
    case "pptx":
      return {
        body: await exportPptx(db, cfg, id, n, title),
        contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        filename: name("pptx"),
      };
    case "xlsx":
      return {
        body: await exportXlsx(db, cfg, id, n, viewer, title),
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename: name("xlsx"),
      };
    case "csv": {
      const out = exportCsv(db, cfg, id, n, viewer);
      return out.kind === "csv"
        ? { body: out.text, contentType: "text/csv; charset=utf-8", filename: name("csv") }
        : { body: out.bytes, contentType: "application/zip", filename: name("zip") };
    }
    case "json":
      return { body: exportJson(db, cfg, id, n, viewer, title), contentType: "application/json; charset=utf-8", filename: name("json") };
    case "css":
      return { body: exportCss(db, cfg, id, n, title), contentType: "text/css; charset=utf-8", filename: name("css") };
  }
}
