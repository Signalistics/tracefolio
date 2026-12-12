// Built-in Artifact type: "design-system" — living token explorer with color swatches, automatic
// WCAG AA/AAA contrast badges, click-to-copy CSS variables, typography scale, spacing & radius
// bars, component showcase, and inline JSON editor publishing data/design-system.json.
import { escapeHtml } from "../skeleton";
import { safeInlineJson, type DesignSystemData } from "./schemas";

export function renderDesignSystemPage(title: string, data: DesignSystemData): string {
  const safeTitle = escapeHtml(title);
  const initialJson = safeInlineJson({ title, data, dataPath: "data/design-system.json" });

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
    --text: #eef2f9; --muted: #93a0b8; --accent: #38bdf8; --ok: #34d399; --warn: #fbbf24; --bad: #f87171;
    --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  [data-folio-theme="light"] {
    color-scheme: light;
    --bg: #f4f6fa; --surface: #ffffff; --surface-2: #eef2f7; --border: #d6dde8;
    --text: #151b26; --muted: #5a657a; --accent: #0284c7; --ok: #059669; --warn: #b45309; --bad: #dc2626;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font: 14px/1.5 var(--font); }
  .wrap { max-width: 1180px; margin: 0 auto; padding: 28px 24px 64px; display: flex; flex-direction: column; gap: 32px; }
  .head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  .head h1 { margin: 0; font-size: 1.65rem; letter-spacing: -0.02em; }
  .head p { margin: 4px 0 0; color: var(--muted); font-size: 13.5px; }
  .section-title { margin: 0 0 14px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); font-weight: 700; }
  button {
    appearance: none; border: 1px solid var(--border); border-radius: 6px; padding: 6px 12px;
    background: var(--surface); color: var(--text); font: 500 13px/1.3 var(--font); cursor: pointer;
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #081018; font-weight: 600; }
  .swatches { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; }
  .swatch {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; overflow: hidden;
    display: flex; flex-direction: column;
  }
  .swatch-chip { height: 84px; position: relative; display: flex; align-items: flex-end; justify-content: flex-end; padding: 8px; }
  .swatch-hex {
    font: 600 11.5px/1 var(--mono); padding: 4px 7px; border-radius: 5px;
    background: rgb(0 0 0 / 0.55); color: #ffffff; backdrop-filter: blur(4px);
  }
  .swatch-body { padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; }
  .swatch-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .swatch-name { font-weight: 600; font-size: 14px; }
  .copy-btn {
    font: 500 11.5px/1.2 var(--mono); padding: 3px 7px; border-radius: 4px;
    background: var(--surface-2); border: 1px solid var(--border); color: var(--muted);
  }
  .swatch-role { font-size: 12px; color: var(--muted); }
  .wcag-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
  .wcag-pill {
    font: 600 11px/1.2 var(--mono); padding: 2px 6px; border-radius: 4px;
    border: 1px solid var(--border); background: var(--surface-2);
  }
  .wcag-pill.pass { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 45%, transparent); }
  .wcag-pill.warn { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
  .wcag-pill.fail { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 45%, transparent); }
  .type-list { display: flex; flex-direction: column; gap: 10px; }
  .type-row {
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
    padding: 14px 18px; display: grid; grid-template-columns: 180px 1fr; gap: 16px; align-items: center;
  }
  .type-meta { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--muted); font-family: var(--mono); }
  .type-meta strong { font-family: var(--font); font-size: 13.5px; color: var(--text); }
  .scales { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 18px; }
  .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px; display: flex; flex-direction: column; gap: 12px; }
  .scale-row { display: grid; grid-template-columns: 90px 1fr 56px; align-items: center; gap: 12px; font-size: 12.5px; }
  .scale-bar { height: 14px; background: var(--accent); border-radius: 4px; min-width: 4px; }
  .radius-grid { display: flex; flex-wrap: wrap; gap: 14px; }
  .radius-item { display: flex; flex-direction: column; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
  .radius-box { width: 56px; height: 56px; background: var(--surface-2); border: 2px solid var(--accent); }
  .comp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
  .comp-desc { margin: 0; font-size: 12.5px; color: var(--muted); }
  .comp-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .demo-btn { padding: 7px 14px; border-radius: 8px; font-weight: 600; font-size: 13px; border: 1px solid var(--border); }
  .demo-btn.primary { background: var(--accent); border-color: var(--accent); color: #081018; }
  .demo-btn.secondary { background: var(--surface-2); color: var(--text); }
  .demo-btn.ghost { background: transparent; border-color: transparent; color: var(--text); }
  .demo-btn.danger { background: var(--bad); border-color: var(--bad); color: #ffffff; }
  .demo-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .editor-box { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .editor-box[hidden] { display: none; }
  .editor-box textarea {
    width: 100%; min-height: 240px; padding: 12px; border: 1px solid var(--border); border-radius: 8px;
    background: var(--surface-2); color: var(--text); font: 12.5px/1.5 var(--mono);
  }
  @media (max-width: 640px) { .type-row { grid-template-columns: 1fr; } }
  @media print { #btn-edit, .editor-box, .copy-btn { display: none !important; } }
</style>
</head>
<body>
<div class="wrap">
  <header class="head">
    <div>
      <h1>${safeTitle}</h1>
      <p id="ds-sub"></p>
    </div>
    <div style="display:flex;align-items:center;gap:10px">
      <span id="ds-status" style="font-size:12px;color:var(--muted)" role="status"></span>
      <button id="btn-edit" type="button" hidden>Edit JSON</button>
    </div>
  </header>
  <section id="editor-box" class="editor-box" hidden>
    <textarea id="json-input" aria-label="Design System JSON"></textarea>
    <div style="display:flex;gap:8px;justify-content:flex-end">
      <button id="btn-cancel" type="button">Cancel</button>
      <button id="btn-save" class="primary" type="button">Save version</button>
    </div>
  </section>
  <div id="ds-content"></div>
</div>
<script id="folio-ds-init" type="application/json">${initialJson}</script>
<script>
(() => {
  const init = JSON.parse(document.getElementById("folio-ds-init").textContent);
  let state = init.data;
  let artifactApi = null;

  const subEl = document.getElementById("ds-sub");
  const statusEl = document.getElementById("ds-status");
  const contentEl = document.getElementById("ds-content");
  const btnEdit = document.getElementById("btn-edit");
  const btnCancel = document.getElementById("btn-cancel");
  const btnSave = document.getElementById("btn-save");
  const editorBox = document.getElementById("editor-box");
  const jsonInput = document.getElementById("json-input");

  const SAFE_HEX6 = /^#[0-9a-fA-F]{6}$/;
  const SAFE_HEX3 = /^#[0-9a-fA-F]{3}$/;

  function normalizeHex(raw) {
    if (typeof raw !== "string") return "#888888";
    if (SAFE_HEX6.test(raw)) return raw.toLowerCase();
    if (SAFE_HEX3.test(raw)) {
      return ("#" + raw[1] + raw[1] + raw[2] + raw[2] + raw[3] + raw[3]).toLowerCase();
    }
    return "#888888";
  }

  function contrastRatio(hexA, hexB) {
    const lum = (hex) => {
      const c = hex.slice(1);
      const rgb = [0, 2, 4].map((i) => {
        const v = parseInt(c.slice(i, i + 2), 16) / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    };
    const l1 = lum(hexA), l2 = lum(hexB);
    return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
  }

  function wcagBadge(label, ratio) {
    const span = document.createElement("span");
    const grade = ratio >= 7 ? "AAA" : ratio >= 4.5 ? "AA" : ratio >= 3 ? "AA Large" : "Fail";
    const cls = ratio >= 4.5 ? "pass" : ratio >= 3 ? "warn" : "fail";
    span.className = "wcag-pill " + cls;
    span.textContent = label + " " + ratio.toFixed(1) + ":1 " + grade;
    return span;
  }

  function copyToken(token) {
    const text = "var(" + token + ")";
    const done = (msg) => {
      statusEl.textContent = msg;
      setTimeout(() => { if (statusEl.textContent === msg) statusEl.textContent = ""; }, 1800);
    };
    const fallbackCopy = () => {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.append(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        done(ok ? "Copied " + text : text);
      } catch {
        done(text);
      }
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => done("Copied " + text), fallbackCopy);
    } else {
      fallbackCopy();
    }
  }

  function render() {
    subEl.textContent = state.subtitle || "";
    contentEl.replaceChildren();

    if (Array.isArray(state.colors) && state.colors.length > 0) {
      const sec = document.createElement("section");
      const h = document.createElement("h2");
      h.className = "section-title";
      h.textContent = "Colors & WCAG Contrast";
      const grid = document.createElement("div");
      grid.className = "swatches";
      for (const c of state.colors) {
        if (!c || typeof c !== "object") continue;
        const hex = normalizeHex(c.hex);
        const token = typeof c.token === "string" && c.token ? c.token : "--color-token";
        const card = document.createElement("div");
        card.className = "swatch";
        const chip = document.createElement("div");
        chip.className = "swatch-chip";
        chip.style.background = hex;
        const hexTag = document.createElement("span");
        hexTag.className = "swatch-hex";
        hexTag.textContent = hex.toUpperCase();
        chip.append(hexTag);

        const body = document.createElement("div");
        body.className = "swatch-body";
        const top = document.createElement("div");
        top.className = "swatch-head";
        const nm = document.createElement("span");
        nm.className = "swatch-name";
        nm.textContent = typeof c.name === "string" ? c.name : "Color";
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "copy-btn";
        copy.textContent = token;
        copy.title = "Copy var(" + token + ")";
        copy.addEventListener("click", () => copyToken(token));
        top.append(nm, copy);
        body.append(top);
        if (c.role) {
          const role = document.createElement("div");
          role.className = "swatch-role";
          role.textContent = c.role;
          body.append(role);
        }
        const wcag = document.createElement("div");
        wcag.className = "wcag-row";
        wcag.append(wcagBadge("vs White", contrastRatio(hex, "#ffffff")));
        wcag.append(wcagBadge("vs Black", contrastRatio(hex, "#000000")));
        body.append(wcag);
        card.append(chip, body);
        grid.append(card);
      }
      sec.append(h, grid);
      contentEl.append(sec);
    }

    if (Array.isArray(state.typography) && state.typography.length > 0) {
      const sec = document.createElement("section");
      sec.style.marginTop = "28px";
      const h = document.createElement("h2");
      h.className = "section-title";
      h.textContent = "Typography Scale";
      const list = document.createElement("div");
      list.className = "type-list";
      for (const t of state.typography) {
        const row = document.createElement("div");
        row.className = "type-row";
        const meta = document.createElement("div");
        meta.className = "type-meta";
        const nm = document.createElement("strong");
        nm.textContent = t.name;
        const spec = document.createElement("span");
        spec.textContent = t.size + "px · w" + (t.weight || 400) + (t.lineHeight ? " · lh " + t.lineHeight : "");
        meta.append(nm, spec);
        if (t.token) {
          const tok = document.createElement("span");
          tok.textContent = t.token;
          meta.append(tok);
        }
        if (t.family) {
          const fam = document.createElement("span");
          fam.textContent = t.family;
          meta.append(fam);
        }
        const sample = document.createElement("div");
        sample.textContent = t.sample || "The quick brown fox jumps over the lazy dog.";
        sample.style.fontSize = t.size + "px";
        if (t.weight) sample.style.fontWeight = String(t.weight);
        if (t.lineHeight) sample.style.lineHeight = String(t.lineHeight);
        if (t.family) sample.style.fontFamily = t.family;
        row.append(meta, sample);
        list.append(row);
      }
      sec.append(h, list);
      contentEl.append(sec);
    }

    if ((state.spacing?.length || 0) > 0 || (state.radii?.length || 0) > 0) {
      const sec = document.createElement("section");
      sec.style.marginTop = "28px";
      const h = document.createElement("h2");
      h.className = "section-title";
      h.textContent = "Spacing & Radii";
      const scales = document.createElement("div");
      scales.className = "scales";

      if (state.spacing?.length > 0) {
        const panel = document.createElement("div");
        panel.className = "panel";
        const maxPx = Math.max(1, ...state.spacing.map((s) => s.px));
        for (const s of state.spacing) {
          const row = document.createElement("div");
          row.className = "scale-row";
          const lbl = document.createElement("span");
          lbl.style.fontFamily = "var(--mono)";
          lbl.textContent = s.token || s.name;
          const barWrap = document.createElement("div");
          const bar = document.createElement("div");
          bar.className = "scale-bar";
          bar.style.width = Math.max(4, Math.round((s.px / maxPx) * 100)) + "%";
          barWrap.append(bar);
          const px = document.createElement("span");
          px.style.fontFamily = "var(--mono)";
          px.style.color = "var(--muted)";
          px.style.textAlign = "right";
          px.textContent = s.px + "px";
          row.append(lbl, barWrap, px);
          panel.append(row);
        }
        scales.append(panel);
      }

      if (state.radii?.length > 0) {
        const panel = document.createElement("div");
        panel.className = "panel";
        const rg = document.createElement("div");
        rg.className = "radius-grid";
        for (const r of state.radii) {
          const item = document.createElement("div");
          item.className = "radius-item";
          const box = document.createElement("div");
          box.className = "radius-box";
          box.style.borderRadius = r.px + "px";
          const nm = document.createElement("span");
          nm.textContent = r.name + " (" + r.px + "px)";
          item.append(box, nm);
          rg.append(item);
        }
        panel.append(rg);
        scales.append(panel);
      }
      sec.append(h, scales);
      contentEl.append(sec);
    }

    if (Array.isArray(state.components) && state.components.length > 0) {
      const sec = document.createElement("section");
      sec.style.marginTop = "28px";
      const h = document.createElement("h2");
      h.className = "section-title";
      h.textContent = "Component Showcase";
      const grid = document.createElement("div");
      grid.className = "comp-grid";
      for (const comp of state.components) {
        if (!comp || typeof comp !== "object") continue;
        const card = document.createElement("div");
        card.className = "panel";
        const titleEl = document.createElement("strong");
        titleEl.textContent = typeof comp.name === "string" ? comp.name : "Component";
        card.append(titleEl);
        if (comp.description) {
          const d = document.createElement("p");
          d.className = "comp-desc";
          d.textContent = comp.description;
          card.append(d);
        }
        const row = document.createElement("div");
        row.className = "comp-row";
        for (const v of Array.isArray(comp.variants) ? comp.variants : []) {
          if (!v || typeof v !== "object") continue;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "demo-btn " + (v.tone || "secondary");
          btn.textContent = typeof v.label === "string" ? v.label : "Variant";
          if (v.disabled) btn.disabled = true;
          row.append(btn);
        }
        card.append(row);
        grid.append(card);
      }
      sec.append(h, grid);
      contentEl.append(sec);
    }
  }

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
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      statusEl.textContent = "Design system data must be a JSON object";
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
        if (fresh && typeof fresh === "object") state = fresh;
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
