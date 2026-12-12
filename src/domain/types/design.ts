// Built-in Artifact type: "design" — interactive artboard canvas with artboard switcher, zoom
// controls (50%-200%), toggleable 8px alignment grid, live hover coordinate inspector, and
// inline JSON editor publishing data/design.json via window.claude.use("artifact").
import { escapeHtml } from "../skeleton";
import { safeInlineJson, type DesignData } from "./schemas";

export function renderDesignPage(title: string, data: DesignData): string {
  const safeTitle = escapeHtml(title);
  const initialJson = safeInlineJson({ title, data, dataPath: "data/design.json" });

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
    --bg: #0b0e14; --surface: #141923; --surface-2: #1c2331; --border: #2a3245;
    --text: #eef2f9; --muted: #93a0b8; --accent: #38bdf8;
    --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  [data-folio-theme="light"] {
    color-scheme: light;
    --bg: #eef2f7; --surface: #ffffff; --surface-2: #f4f6fa; --border: #d4dce8;
    --text: #151b26; --muted: #5a657a; --accent: #0284c7;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font: 14px/1.45 var(--font); }
  .shell { display: flex; flex-direction: column; min-height: 100vh; }
  .toolbar {
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    padding: 12px 20px; background: var(--surface); border-bottom: 1px solid var(--border);
  }
  .title-block h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .title-block p { margin: 2px 0 0; font-size: 12.5px; color: var(--muted); }
  .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .tabs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  button, select {
    appearance: none; border: 1px solid var(--border); border-radius: 6px; padding: 5px 10px;
    background: var(--surface-2); color: var(--text); font: 500 12.5px/1.3 var(--font); cursor: pointer;
  }
  button:hover:not(:disabled), select:hover { border-color: var(--accent); }
  button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); background: rgb(56 189 248 / 0.14); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #081018; font-weight: 600; }
  .workspace {
    flex: 1; overflow: auto; padding: 28px; display: flex; flex-direction: column; align-items: flex-start; gap: 16px;
  }
  #canvas-wrap, .editor-box { margin: 0 auto; }
  .board-frame {
    position: relative; box-shadow: 0 24px 60px rgb(0 0 0 / 0.42); border: 1px solid var(--border);
    border-radius: 6px; overflow: hidden; transform-origin: top center; transition: transform 120ms ease;
    flex: none;
  }
  .board-grid {
    position: absolute; inset: 0; pointer-events: none; z-index: 50;
    background-image:
      linear-gradient(to right, rgb(56 189 248 / 0.14) 1px, transparent 1px),
      linear-gradient(to bottom, rgb(56 189 248 / 0.14) 1px, transparent 1px);
    background-size: 8px 8px;
  }
  .board-grid[hidden] { display: none; }
  .el {
    position: absolute; overflow: hidden; user-select: none;
    transition: outline-color 80ms ease; outline: 1px solid transparent;
  }
  .el:hover { outline: 1.5px solid var(--accent); z-index: 20; }
  .el-text { display: flex; align-items: flex-start; line-height: 1.3; }
  .el-button { display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 13.5px; }
  .el-input { display: flex; align-items: center; padding: 0 12px; font-size: 13px; }
  .el-badge { display: flex; align-items: center; justify-content: center; font-size: 11.5px; font-weight: 600; letter-spacing: 0.02em; }
  .el-card { display: flex; flex-direction: column; gap: 8px; padding: 18px 20px; }
  .el-card-title { font-size: 16px; font-weight: 600; }
  .el-card-body { font-size: 13px; opacity: 0.78; line-height: 1.45; }
  .inspector {
    display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
    padding: 8px 20px; background: var(--surface); border-top: 1px solid var(--border);
    font: 12px/1.4 var(--mono); color: var(--muted);
  }
  .editor-box {
    width: min(1000px, 100%); background: var(--surface); border: 1px solid var(--border);
    border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px;
  }
  .editor-box[hidden] { display: none; }
  .editor-box textarea {
    width: 100%; min-height: 240px; padding: 12px; border: 1px solid var(--border); border-radius: 6px;
    background: var(--surface-2); color: var(--text); font: 12.5px/1.5 var(--mono);
  }
  @media print { .toolbar, .inspector, .editor-box { display: none !important; } .workspace { padding: 0; } }
</style>
</head>
<body>
<div class="shell">
  <header class="toolbar">
    <div class="title-block">
      <h1>${safeTitle}</h1>
      <p id="design-sub"></p>
    </div>
    <div class="controls">
      <div id="board-tabs" class="tabs" role="tablist" aria-label="Artboards"></div>
      <select id="zoom-select" aria-label="Zoom">
        <option value="0.5">50%</option>
        <option value="0.75">75%</option>
        <option value="1" selected>100%</option>
        <option value="1.25">125%</option>
        <option value="1.5">150%</option>
        <option value="2">200%</option>
      </select>
      <button id="btn-grid" type="button" aria-pressed="false">8px Grid</button>
      <span id="design-status" style="font-size:12px;color:var(--muted)" role="status"></span>
      <button id="btn-edit" type="button" hidden>Edit JSON</button>
    </div>
  </header>
  <main class="workspace">
    <section id="editor-box" class="editor-box" hidden>
      <textarea id="json-input" aria-label="Design JSON"></textarea>
      <div style="display:flex;gap:8px;justify-content:flex-end">
        <button id="btn-cancel" type="button">Cancel</button>
        <button id="btn-save" class="primary" type="button">Save version</button>
      </div>
    </section>
    <div id="canvas-wrap"></div>
  </main>
  <footer class="inspector">
    <span id="inspect-board"></span>
    <span id="inspect-el">Hover any element to inspect coordinates &amp; style</span>
  </footer>
</div>
<script id="folio-design-init" type="application/json">${initialJson}</script>
<script>
(() => {
  const init = JSON.parse(document.getElementById("folio-design-init").textContent);
  let state = init.data;
  let activeBoard = 0;
  let zoom = 1;
  let showGrid = false;
  let artifactApi = null;

  const subEl = document.getElementById("design-sub");
  const tabsEl = document.getElementById("board-tabs");
  const zoomSelect = document.getElementById("zoom-select");
  const btnGrid = document.getElementById("btn-grid");
  const btnEdit = document.getElementById("btn-edit");
  const btnCancel = document.getElementById("btn-cancel");
  const btnSave = document.getElementById("btn-save");
  const editorBox = document.getElementById("editor-box");
  const jsonInput = document.getElementById("json-input");
  const statusEl = document.getElementById("design-status");
  const canvasWrap = document.getElementById("canvas-wrap");
  const inspectBoard = document.getElementById("inspect-board");
  const inspectEl = document.getElementById("inspect-el");

  const SAFE_HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
  const safeHex = (v, fallback) => (typeof v === "string" && SAFE_HEX.test(v) ? v : fallback);

  function render() {
    subEl.textContent = state.subtitle || "";
    const boards = Array.isArray(state.artboards) ? state.artboards : [];
    if (activeBoard >= boards.length) activeBoard = 0;

    tabsEl.replaceChildren();
    boards.forEach((b, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "tab";
      btn.textContent = b.name;
      btn.setAttribute("aria-pressed", String(idx === activeBoard));
      btn.addEventListener("click", () => { activeBoard = idx; render(); });
      tabsEl.append(btn);
    });

    canvasWrap.replaceChildren();
    const board = boards[activeBoard];
    if (!board) return;

    const elements = Array.isArray(board.elements) ? board.elements : [];
    const bw = Number.isFinite(board.width) && board.width >= 120 ? Math.round(board.width) : 1200;
    const bh = Number.isFinite(board.height) && board.height >= 120 ? Math.round(board.height) : 720;
    inspectBoard.textContent = (board.name || "Artboard") + " (" + bw + " × " + bh + " px · " + elements.length + " elements)";

    const frame = document.createElement("div");
    frame.className = "board-frame";
    frame.style.width = bw + "px";
    frame.style.height = bh + "px";
    frame.style.background = safeHex(board.background, "#111622");
    frame.style.transform = "scale(" + zoom + ")";

    const grid = document.createElement("div");
    grid.className = "board-grid";
    grid.hidden = !showGrid;
    frame.append(grid);

    for (const el of elements) {
      if (!el || typeof el !== "object") continue;
      const kind = typeof el.kind === "string" ? el.kind : "rect";
      const x = Number.isFinite(el.x) ? el.x : 0;
      const y = Number.isFinite(el.y) ? el.y : 0;
      const w = Number.isFinite(el.w) && el.w > 0 ? el.w : 40;
      const h = Number.isFinite(el.h) && el.h > 0 ? el.h : 40;
      const label = typeof el.label === "string" ? el.label : "";
      const bodyText = typeof el.body === "string" ? el.body : "";

      const node = document.createElement("div");
      node.className = "el el-" + kind;
      node.style.left = x + "px";
      node.style.top = y + "px";
      node.style.width = w + "px";
      node.style.height = h + "px";
      if (el.fill) node.style.background = safeHex(el.fill, "transparent");
      if (el.stroke) node.style.border = "1px solid " + safeHex(el.stroke, "transparent");
      if (el.color) node.style.color = safeHex(el.color, "inherit");
      if (kind === "circle") node.style.borderRadius = "50%";
      else if (typeof el.radius === "number") node.style.borderRadius = el.radius + "px";
      if (typeof el.fontSize === "number") node.style.fontSize = el.fontSize + "px";
      if (typeof el.fontWeight === "number") node.style.fontWeight = String(el.fontWeight);
      if (typeof el.opacity === "number") node.style.opacity = String(el.opacity);

      if (kind === "card") {
        if (label) {
          const t = document.createElement("div");
          t.className = "el-card-title";
          t.textContent = label;
          node.append(t);
        }
        if (bodyText) {
          const p = document.createElement("div");
          p.className = "el-card-body";
          p.textContent = bodyText;
          node.append(p);
        }
      } else if (kind === "divider") {
        if (!el.fill) node.style.background = safeHex(el.stroke, "#2a3245");
      } else if (label) {
        node.textContent = label;
      }

      node.addEventListener("mouseenter", () => {
        const parts = [kind, "x:" + x, "y:" + y, w + "×" + h];
        if (el.fill) parts.push("fill:" + el.fill);
        if (typeof el.radius === "number") parts.push("r:" + el.radius);
        if (label) parts.push('"' + label.slice(0, 32) + '"');
        inspectEl.textContent = parts.join(" · ");
      });
      frame.append(node);
    }

    const spacer = document.createElement("div");
    spacer.style.width = Math.round(bw * zoom) + "px";
    spacer.style.height = Math.round(bh * zoom) + "px";
    spacer.style.display = "flex";
    spacer.style.justifyContent = "center";
    spacer.append(frame);
    canvasWrap.append(spacer);
  }

  zoomSelect.addEventListener("change", () => {
    zoom = Number(zoomSelect.value) || 1;
    render();
  });

  btnGrid.addEventListener("click", () => {
    showGrid = !showGrid;
    btnGrid.setAttribute("aria-pressed", String(showGrid));
    render();
  });

  btnEdit.addEventListener("click", () => {
    jsonInput.value = JSON.stringify(state, null, 2);
    editorBox.hidden = false;
  });
  btnCancel.addEventListener("click", () => { editorBox.hidden = true; });
  btnSave.addEventListener("click", async () => {
    if (!artifactApi) return;
    let parsed;
    try {
      parsed = JSON.parse(jsonInput.value);
    } catch (err) {
      statusEl.textContent = "Invalid JSON: " + err.message;
      return;
    }
    if (!parsed || !Array.isArray(parsed.artboards) || parsed.artboards.length === 0 || !parsed.artboards.every((b) => b && typeof b.name === "string" && Array.isArray(b.elements))) {
      statusEl.textContent = 'JSON must include a non-empty "artboards" array where each artboard has a name and elements array';
      return;
    }
    btnSave.disabled = true;
    statusEl.textContent = "Saving…";
    try {
      await artifactApi.publish({ [init.dataPath]: { content: JSON.stringify(parsed, null, 2), contentType: "application/json" } });
      state = parsed;
      editorBox.hidden = true;
      statusEl.textContent = "Saved new version";
      render();
    } catch (err) {
      statusEl.textContent = "Save failed: " + (err?.message || err);
    } finally {
      btnSave.disabled = false;
    }
  });

  async function boot() {
    try {
      const res = await fetch(init.dataPath, { cache: "no-store" });
      if (res.ok) {
        const fresh = await res.json();
        if (fresh && Array.isArray(fresh.artboards)) state = fresh;
      }
    } catch {}
    render();
    if (window.claude?.use) {
      const [user, art] = await Promise.all([window.claude.use("user"), window.claude.use("artifact")]);
      if (art && user && (await user.can("files.write"))) {
        artifactApi = art;
        btnEdit.hidden = false;
      }
    }
  }
  void boot();
})();
</script>
</body>
</html>
`;
}
