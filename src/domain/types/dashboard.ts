// Built-in Artifact type: "dashboard" — studio KPI cards with sparklines, pure-SVG responsive charts
// (bar, line, area, donut), sortable data tables, category filter pills, optional live db collection
// feed via window.claude.use("db"), and inline JSON editor saving data/dashboard.json.
import { escapeHtml } from "../skeleton";
import { safeInlineJson, type DashboardData } from "./schemas";

export function renderDashboardPage(title: string, data: DashboardData): string {
  const safeTitle = escapeHtml(title);
  const initialJson = safeInlineJson({ title, data, dataPath: "data/dashboard.json" });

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
    --bg: #0c0e13; --surface: #151923; --surface-2: #1d2331; --border: #2a3142;
    --text: #eef2f9; --muted: #93a0b8; --accent: #38bdf8; --up: #34d399; --down: #f87171;
    --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  [data-folio-theme="light"] {
    color-scheme: light;
    --bg: #f4f6fa; --surface: #ffffff; --surface-2: #eef2f7; --border: #d6dde8;
    --text: #151b26; --muted: #5a657a; --accent: #0284c7; --up: #059669; --down: #dc2626;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font: 14px/1.45 var(--font); }
  .wrap { max-width: 1280px; margin: 0 auto; padding: 24px 24px 56px; display: flex; flex-direction: column; gap: 20px; }
  .head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  .head h1 { margin: 0; font-size: 1.55rem; letter-spacing: -0.02em; }
  .head p { margin: 4px 0 0; color: var(--muted); font-size: 13.5px; }
  .filters { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  button {
    appearance: none; border: 1px solid var(--border); border-radius: 999px; padding: 5px 12px;
    background: var(--surface); color: var(--text); font: 500 12.5px/1.3 var(--font); cursor: pointer;
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); background: rgb(56 189 248 / 0.12); }
  button.primary { border-radius: 6px; background: var(--accent); border-color: var(--accent); color: #081018; font-weight: 600; }
  button.rect { border-radius: 6px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; }
  .kpi {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 16px 18px; display: flex; flex-direction: column; gap: 6px;
  }
  .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; }
  .kpi-row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
  .kpi-val { font-size: 1.7rem; font-weight: 700; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
  .kpi-delta { font-size: 12.5px; font-weight: 600; font-family: var(--mono); }
  .kpi-delta.up { color: var(--up); }
  .kpi-delta.down { color: var(--down); }
  .kpi-delta.flat { color: var(--muted); }
  .charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 18px 20px; display: flex; flex-direction: column; gap: 12px; min-width: 0;
  }
  .card h2 { margin: 0; font-size: 15px; font-weight: 600; }
  .chart-svg { width: 100%; height: auto; display: block; overflow: visible; }
  .legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
  .legend-item { display: inline-flex; align-items: center; gap: 6px; }
  .legend-dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  th, td { border-bottom: 1px solid var(--border); padding: 8px 10px; text-align: left; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); cursor: pointer; user-select: none; }
  th:hover { color: var(--text); }
  .editor-box { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .editor-box[hidden] { display: none; }
  .editor-box textarea {
    width: 100%; min-height: 220px; padding: 12px; border: 1px solid var(--border); border-radius: 8px;
    background: var(--surface-2); color: var(--text); font: 12.5px/1.5 var(--mono);
  }
  @media (max-width: 640px) { .charts { grid-template-columns: 1fr; } }
  @media print { .filters, .editor-box, #btn-edit { display: none !important; } }
</style>
</head>
<body>
<div class="wrap">
  <header class="head">
    <div>
      <h1>${safeTitle}</h1>
      <p id="dash-sub"></p>
    </div>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <div id="filters" class="filters"></div>
      <span id="dash-status" style="font-size:12px;color:var(--muted)" role="status"></span>
      <button id="btn-edit" class="rect" type="button" hidden>Edit JSON</button>
    </div>
  </header>
  <section id="editor-box" class="editor-box" hidden>
    <textarea id="json-input" aria-label="Dashboard JSON"></textarea>
    <div style="display:flex;gap:8px;justify-content:flex-end">
      <button id="btn-cancel" class="rect" type="button">Cancel</button>
      <button id="btn-save" class="primary" type="button">Save version</button>
    </div>
  </section>
  <section id="kpis" class="kpis"></section>
  <section id="charts" class="charts"></section>
  <section id="tables" style="display:flex;flex-direction:column;gap:16px"></section>
</div>
<script>
(() => {
  const SVG = "http://www.w3.org/2000/svg";
  const PALETTE = ["#38bdf8", "#a78bfa", "#34d399", "#fb923c", "#f472b6", "#facc15"];
  const initial = ${initialJson};
  let dash = initial.data;
  let activeCategory = "all";
  let liveRows = null;
  let artifactCap = null;

  const subEl = document.getElementById("dash-sub");
  const filtersEl = document.getElementById("filters");
  const kpisEl = document.getElementById("kpis");
  const chartsEl = document.getElementById("charts");
  const tablesEl = document.getElementById("tables");
  const statusEl = document.getElementById("dash-status");
  const btnEdit = document.getElementById("btn-edit");
  const editorBox = document.getElementById("editor-box");
  const jsonInput = document.getElementById("json-input");
  const btnCancel = document.getElementById("btn-cancel");
  const btnSave = document.getElementById("btn-save");

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  function renderSparkline(nums, color) {
    const svg = svgEl("svg", { viewBox: "0 0 120 28", width: 120, height: 28, class: "chart-svg" });
    if (nums.length < 2) return svg;
    const min = Math.min(...nums), max = Math.max(...nums), span = max - min || 1;
    const pts = nums.map((n, i) => ((i / (nums.length - 1)) * 116 + 2).toFixed(1) + "," + (26 - ((n - min) / span) * 22).toFixed(1)).join(" ");
    svg.append(svgEl("polyline", { fill: "none", stroke: color, "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", points: pts }));
    return svg;
  }

  function renderBarOrLineChart(spec) {
    const W = 520, H = 220, padL = 44, padR = 16, padT = 16, padB = 34;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, class: "chart-svg", role: "img", "aria-label": spec.title });
    const allVals = spec.series.flatMap((s) => s.values).filter((v) => typeof v === "number" && Number.isFinite(v));
    const minVal = Math.min(0, ...allVals);
    let maxVal = Math.max(0, ...allVals);
    if (maxVal === minVal) maxVal = minVal + 1;
    const span = maxVal - minVal;
    const yOf = (v) => padT + plotH - ((v - minVal) / span) * plotH;
    const zeroY = yOf(0);
    const ticks = 4;
    for (let t = 0; t <= ticks; t++) {
      const tickVal = minVal + (span * t) / ticks;
      const y = yOf(tickVal);
      svg.append(svgEl("line", { x1: padL, x2: W - padR, y1: y, y2: y, stroke: "currentColor", "stroke-opacity": 0.12 }));
      const lbl = svgEl("text", { x: padL - 6, y: y + 4, "text-anchor": "end", fill: "currentColor", opacity: 0.6, "font-size": 10 });
      lbl.textContent = (Number.isInteger(tickVal) ? String(tickVal) : tickVal.toFixed(1)) + (spec.unit || "");
      svg.append(lbl);
    }
    const n = spec.labels.length;
    const step = plotW / Math.max(1, n);
    const safeColor = (c, idx) => (typeof c === "string" && /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : PALETTE[idx % PALETTE.length]);
    if (spec.kind === "bar") {
      const sCount = spec.series.length;
      const groupW = step * 0.72;
      const barW = Math.max(4, groupW / sCount - 2);
      spec.series.forEach((s, si) => {
        const col = safeColor(s.color, si);
        s.values.slice(0, n).forEach((v, i) => {
          const valY = yOf(v);
          const y = Math.min(valY, zeroY);
          const bh = Math.abs(zeroY - valY);
          const x = padL + i * step + (step - groupW) / 2 + si * (groupW / sCount);
          const rect = svgEl("rect", { x, y, width: barW, height: bh, rx: 3, fill: col });
          const tt = svgEl("title"); tt.textContent = s.name + " · " + spec.labels[i] + ": " + v + (spec.unit || "");
          rect.append(tt);
          svg.append(rect);
        });
      });
    } else {
      spec.series.forEach((s, si) => {
        const col = safeColor(s.color, si);
        const coords = s.values.slice(0, n).map((v, i) => [
          padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW),
          yOf(v),
        ]);
        const poly = coords.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
        if (spec.kind === "area" && coords.length >= 2) {
          const areaPts = poly + " " + coords[coords.length - 1][0].toFixed(1) + "," + zeroY.toFixed(1) + " " + coords[0][0].toFixed(1) + "," + zeroY.toFixed(1);
          svg.append(svgEl("polygon", { points: areaPts, fill: col, "fill-opacity": 0.18 }));
        }
        svg.append(svgEl("polyline", { fill: "none", stroke: col, "stroke-width": 2.4, points: poly }));
        coords.forEach((p, i) => {
          const c = svgEl("circle", { cx: p[0], cy: p[1], r: 3.5, fill: col });
          const tt = svgEl("title"); tt.textContent = s.name + " · " + spec.labels[i] + ": " + s.values[i] + (spec.unit || "");
          c.append(tt);
          svg.append(c);
        });
      });
    }
    spec.labels.forEach((label, i) => {
      const x = spec.kind === "bar" ? padL + i * step + step / 2 : padL + (n === 1 ? plotW / 2 : (i / (n - 1)) * plotW);
      const t = svgEl("text", { x, y: H - 10, "text-anchor": "middle", fill: "currentColor", opacity: 0.65, "font-size": 10.5 });
      t.textContent = label;
      svg.append(t);
    });
    return svg;
  }

  function renderDonutChart(spec) {
    const svg = svgEl("svg", { viewBox: "0 0 260 190", class: "chart-svg", role: "img", "aria-label": spec.title });
    const vals = spec.series[0]?.values || [];
    const rawTotal = vals.reduce((a, b) => a + Math.max(0, b), 0);
    const denom = rawTotal || 1;
    const cx = 95, cy = 95, r = 64, sw = 24, circ = 2 * Math.PI * r;
    let offset = 0;
    vals.forEach((v, i) => {
      const frac = Math.max(0, v) / denom;
      const len = frac * circ;
      const col = PALETTE[i % PALETTE.length];
      const seg = svgEl("circle", {
        cx, cy, r, fill: "none", stroke: col, "stroke-width": sw,
        "stroke-dasharray": len.toFixed(2) + " " + circ.toFixed(2),
        "stroke-dashoffset": (-offset).toFixed(2),
        transform: "rotate(-90 " + cx + " " + cy + ")",
      });
      const tt = svgEl("title"); tt.textContent = (spec.labels[i] || "") + ": " + v + (spec.unit || "");
      seg.append(tt);
      svg.append(seg);
      offset += len;
    });
    const center = svgEl("text", { x: cx, y: cy + 5, "text-anchor": "middle", fill: "currentColor", "font-size": 16, "font-weight": 700 });
    center.textContent = String(Math.round(rawTotal)) + (spec.unit || "");
    svg.append(center);
    return svg;
  }

  function renderTableCard(t) {
    const card = document.createElement("article");
    card.className = "card";
    const h2 = document.createElement("h2"); h2.textContent = t.title; card.append(h2);
    const wrap = document.createElement("div"); wrap.className = "table-wrap";
    const tbl = document.createElement("table");
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    const rows = t.rows.map((r) => [...r]);
    let sortCol = -1, sortDir = 1;

    const tbody = document.createElement("tbody");
    const drawRows = () => {
      tbody.replaceChildren();
      for (const r of rows) {
        const tr = document.createElement("tr");
        for (let c = 0; c < t.columns.length; c++) {
          const td = document.createElement("td");
          const v = r[c];
          td.textContent = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
          tr.append(td);
        }
        tbody.append(tr);
      }
    };

    t.columns.forEach((col, ci) => {
      const th = document.createElement("th");
      th.textContent = col;
      th.addEventListener("click", () => {
        sortDir = sortCol === ci ? -sortDir : 1;
        sortCol = ci;
        rows.sort((a, b) => {
          const av = a[ci] ?? "", bv = b[ci] ?? "";
          if (typeof av === "number" && typeof bv === "number") return (av - bv) * sortDir;
          return String(av).localeCompare(String(bv), undefined, { numeric: true }) * sortDir;
        });
        drawRows();
      });
      htr.append(th);
    });
    thead.append(htr); tbl.append(thead, tbody);
    drawRows();
    wrap.append(tbl); card.append(wrap);
    return card;
  }

  function render() {
    subEl.textContent = dash.subtitle || "";
    const cats = [...new Set([...(dash.charts || []), ...(dash.tables || [])].map((x) => x.category).filter(Boolean))];
    filtersEl.replaceChildren();
    if (cats.length > 0) {
      for (const cat of ["all", ...cats]) {
        const b = document.createElement("button");
        b.type = "button";
        b.setAttribute("aria-pressed", String(activeCategory === cat));
        b.textContent = cat === "all" ? "All" : cat;
        b.addEventListener("click", () => { activeCategory = cat; render(); });
        filtersEl.append(b);
      }
    }

    kpisEl.replaceChildren();
    for (const k of dash.kpis || []) {
      const card = document.createElement("article"); card.className = "kpi";
      const lbl = document.createElement("div"); lbl.className = "kpi-label"; lbl.textContent = k.label;
      const row = document.createElement("div"); row.className = "kpi-row";
      const val = document.createElement("span"); val.className = "kpi-val"; val.textContent = String(k.value);
      row.append(val);
      if (k.delta) {
        const d = document.createElement("span"); d.className = "kpi-delta " + (k.trend || "flat"); d.textContent = k.delta;
        row.append(d);
      }
      card.append(lbl, row);
      if (Array.isArray(k.sparkline) && k.sparkline.length >= 2) {
        const col = k.trend === "down" ? "#f87171" : "#38bdf8";
        card.append(renderSparkline(k.sparkline, col));
      }
      kpisEl.append(card);
    }

    chartsEl.replaceChildren();
    for (const ch of (dash.charts || []).filter((x) => activeCategory === "all" || x.category === activeCategory)) {
      const card = document.createElement("article"); card.className = "card";
      const h2 = document.createElement("h2"); h2.textContent = ch.title; card.append(h2);
      card.append(ch.kind === "donut" ? renderDonutChart(ch) : renderBarOrLineChart(ch));
      const leg = document.createElement("div"); leg.className = "legend";
      const items = ch.kind === "donut"
        ? ch.labels.map((l, i) => ({ name: l + " (" + (ch.series[0]?.values[i] ?? 0) + (ch.unit || "") + ")", color: PALETTE[i % PALETTE.length] }))
        : ch.series.map((s, i) => ({ name: s.name, color: s.color || PALETTE[i % PALETTE.length] }));
      for (const it of items) {
        const span = document.createElement("span"); span.className = "legend-item";
        const dot = document.createElement("span"); dot.className = "legend-dot"; dot.style.background = it.color;
        span.append(dot, document.createTextNode(it.name));
        leg.append(span);
      }
      card.append(leg);
      chartsEl.append(card);
    }

    tablesEl.replaceChildren();
    const shownTables = [...(dash.tables || []).filter((x) => activeCategory === "all" || x.category === activeCategory)];
    if (liveRows !== null && liveRows.length > 0) {
      const cols = [...new Set(liveRows.flatMap((r) => Object.keys(r)))];
      shownTables.unshift({
        title: "Live records (" + dash.dbCollection + ")",
        columns: cols,
        rows: liveRows.map((r) => cols.map((c) => r[c] ?? null)),
      });
    }
    for (const t of shownTables) tablesEl.append(renderTableCard(t));
  }

  btnEdit.addEventListener("click", () => {
    editorBox.hidden = !editorBox.hidden;
    if (!editorBox.hidden) jsonInput.value = JSON.stringify(dash, null, 2);
  });
  btnCancel.addEventListener("click", () => { editorBox.hidden = true; statusEl.textContent = ""; });
  function validDashboardShape(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "Dashboard JSON must be an object";
    if (obj.kpis !== undefined && !Array.isArray(obj.kpis)) return "kpis must be an array";
    if (obj.charts !== undefined && (!Array.isArray(obj.charts) || obj.charts.some((c) => !c || !Array.isArray(c.labels) || !Array.isArray(c.series)))) {
      return "Each chart needs labels and series arrays";
    }
    if (obj.tables !== undefined && (!Array.isArray(obj.tables) || obj.tables.some((t) => !t || !Array.isArray(t.columns) || !Array.isArray(t.rows)))) {
      return "Each table needs columns and rows arrays";
    }
    return null;
  }

  btnSave.addEventListener("click", async () => {
    if (!artifactCap) return;
    let parsed;
    try { parsed = JSON.parse(jsonInput.value); }
    catch { statusEl.textContent = "Invalid JSON"; return; }
    const problem = validDashboardShape(parsed);
    if (problem) { statusEl.textContent = problem; return; }
    btnSave.disabled = true;
    statusEl.textContent = "Saving…";
    try {
      await artifactCap.publish({ [initial.dataPath]: { content: JSON.stringify(parsed, null, 2), contentType: "application/json" } });
      dash = parsed;
      editorBox.hidden = true;
      statusEl.textContent = "Saved new version";
      render();
    } catch (err) {
      statusEl.textContent = err?.message || "Could not save";
    } finally {
      btnSave.disabled = false;
    }
  });

  fetch("./" + initial.dataPath).then((res) => (res.ok ? res.json() : null)).then((fresh) => {
    if (fresh && validDashboardShape(fresh) === null) { dash = fresh; render(); }
  }).catch(() => {});

  render();

  if (window.claude?.use) {
    Promise.all([window.claude.use("user"), window.claude.use("artifact"), dash.dbCollection ? window.claude.use("db") : Promise.resolve(null)])
      .then(async ([user, art, db]) => {
        if (art && user && await user.canEdit()) {
          artifactCap = art;
          btnEdit.hidden = false;
        }
        if (db && dash.dbCollection) {
          db.collection(dash.dbCollection).onSnapshot((snap) => {
            liveRows = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
            render();
          });
        }
      }).catch(() => {});
  }
})();
</script>
</body>
</html>`;
}
