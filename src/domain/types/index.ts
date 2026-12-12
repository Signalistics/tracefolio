// Entry point for built-in structured Artifact Types: validates data (or uses starter template),
// renders the self-contained HTML viewer/editor, and prepares the data file + capabilities to store.
import type { FileIn } from "../artifacts";
import { renderDashboardPage } from "./dashboard";
import { renderDesignPage } from "./design";
import { renderDesignSystemPage } from "./design-system";
import { renderDocsPage } from "./docs";
import {
  DATA_FILE_FOR, defaultTypedData, parseDashboardData, parseDesignData, parseDesignSystemData, parseDocsData, parseSlidesData, parseSpreadsheetData,
  type DashboardData, type DesignData, type DesignSystemData, type DocsData, type SlidesData, type SpreadsheetData, type TypedArtifactKind,
} from "./schemas";
import { renderSlidesPage } from "./slides";
import { renderSpreadsheetPage } from "./spreadsheet";

export type BuiltTypedArtifact = {
  type: TypedArtifactKind;
  page: Uint8Array;
  files: FileIn[];
  capabilities: Record<string, unknown>;
  dataPath: string;
};

const enc = new TextEncoder();

export function buildTypedArtifact(
  kind: TypedArtifactKind,
  title: string,
  rawData?: unknown,
): BuiltTypedArtifact {
  const dataPath = DATA_FILE_FOR[kind];
  const baseCaps: Record<string, unknown> = { artifact: {} };

  switch (kind) {
    case "docs": {
      const data: DocsData = rawData === undefined ? (defaultTypedData("docs", title) as DocsData) : parseDocsData(rawData);
      const html = renderDocsPage(title, data);
      return {
        type: "docs",
        page: enc.encode(html),
        files: [{ path: dataPath, contentType: "text/markdown", data: enc.encode(data.markdown) }],
        capabilities: baseCaps,
        dataPath,
      };
    }
    case "slides": {
      const data: SlidesData = rawData === undefined ? (defaultTypedData("slides", title) as SlidesData) : parseSlidesData(rawData);
      const html = renderSlidesPage(title, data);
      return {
        type: "slides",
        page: enc.encode(html),
        files: [{ path: dataPath, contentType: "application/json", data: enc.encode(JSON.stringify(data, null, 2)) }],
        capabilities: baseCaps,
        dataPath,
      };
    }
    case "spreadsheet": {
      const data: SpreadsheetData = rawData === undefined ? (defaultTypedData("spreadsheet", title) as SpreadsheetData) : parseSpreadsheetData(rawData);
      const html = renderSpreadsheetPage(title, data);
      return {
        type: "spreadsheet",
        page: enc.encode(html),
        files: [{ path: dataPath, contentType: "application/json", data: enc.encode(JSON.stringify(data, null, 2)) }],
        capabilities: baseCaps,
        dataPath,
      };
    }
    case "dashboard": {
      const data: DashboardData = rawData === undefined ? (defaultTypedData("dashboard", title) as DashboardData) : parseDashboardData(rawData);
      const html = renderDashboardPage(title, data);
      const capabilities = data.dbCollection ? { ...baseCaps, db: {} } : baseCaps;
      return {
        type: "dashboard",
        page: enc.encode(html),
        files: [{ path: dataPath, contentType: "application/json", data: enc.encode(JSON.stringify(data, null, 2)) }],
        capabilities,
        dataPath,
      };
    }
    case "design": {
      const data: DesignData = rawData === undefined ? (defaultTypedData("design", title) as DesignData) : parseDesignData(rawData);
      const html = renderDesignPage(title, data);
      return {
        type: "design",
        page: enc.encode(html),
        files: [{ path: dataPath, contentType: "application/json", data: enc.encode(JSON.stringify(data, null, 2)) }],
        capabilities: baseCaps,
        dataPath,
      };
    }
    case "design-system": {
      const data: DesignSystemData = rawData === undefined ? (defaultTypedData("design-system", title) as DesignSystemData) : parseDesignSystemData(rawData);
      const html = renderDesignSystemPage(title, data);
      return {
        type: "design-system",
        page: enc.encode(html),
        files: [{ path: dataPath, contentType: "application/json", data: enc.encode(JSON.stringify(data, null, 2)) }],
        capabilities: baseCaps,
        dataPath,
      };
    }
  }
}
