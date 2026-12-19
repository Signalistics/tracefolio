// Dashboard structured artifact schema and validator.
import { isObject } from "../../values";
import { bad, optStr, optStrList } from "./common";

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

