// Domain: schemas, validation, starter templates, CSV parser, CSS token generator, and offline
// spreadsheet formula evaluator for built-in structured Artifact Types:
// docs, slides, spreadsheet, dashboard, design, design-system.
// Pure module with zero HTTP or UI imports. Re-exported from ./schemas/*.
export {
  TYPED_ARTIFACTS,
  type TypedArtifactKind,
  DATA_FILE_FOR,
  isTypedArtifactKind,
  TypedError,
  safeInlineJson,
} from "./schemas/common";
export { type DocsData, parseDocsData } from "./schemas/docs";
export {
  SLIDE_LAYOUTS,
  type SlideLayout,
  SLIDE_THEMES,
  type SlideTheme,
  type SlideColumn,
  type SlideItem,
  type SlidesData,
  parseSlidesData,
} from "./schemas/slides";
export {
  CELL_FORMATS,
  type CellFormat,
  type CellValue,
  type ColumnSpec,
  type SheetData,
  type SpreadsheetData,
  sanitizeExcelSheetName,
  parseSpreadsheetData,
  parseCsvToSheet,
  colIndexToLetter,
  letterToColIndex,
  type EvaluatedValue,
  evaluateWorkbook,
} from "./schemas/spreadsheet";
export {
  CHART_KINDS,
  type ChartKind,
  type KpiCard,
  type ChartSeries,
  type ChartSpec,
  type TableSpec,
  type DashboardData,
  parseDashboardData,
} from "./schemas/dashboard";
export {
  DESIGN_ELEMENT_KINDS,
  type DesignElementKind,
  type DesignElement,
  type DesignArtboard,
  type DesignData,
  parseDesignData,
  type DesignColorToken,
  type DesignTypeToken,
  type DesignScaleToken,
  COMPONENT_TONES,
  type ComponentTone,
  type DesignComponentVariant,
  type DesignComponentSpec,
  type DesignSystemData,
  parseDesignSystemData,
  contrastRatio,
  designSystemToCss,
} from "./schemas/design";
export { defaultTypedData } from "./schemas/defaults";
