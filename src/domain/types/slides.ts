// Built-in Artifact type: "slides" — 16:9 interactive presentation deck with keyboard navigation,
// grid overview (G), speaker notes (N), fullscreen (F), print-per-slide PDF CSS, and inline slide
// editor (saving data/slides.json via claude.use("artifact").publish for editors/owners).
import { escapeHtml } from "../skeleton";
import { safeInlineJson, type SlidesData } from "./schemas";

export function renderSlidesPage(title: string, data: SlidesData): string {
  const safeTitle = escapeHtml(title);
  const initialJson = safeInlineJson({ title, data, dataPath: "data/slides.json" });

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
    --bg: #0b0d12; --surface: #141821; --surface-2: #1d2330; --border: #2a3142;
    --text: #eef2f9; --muted: #93a0b8; --accent: #38bdf8;
    --slide-bg: #121620; --slide-fg: #f3f6fc; --slide-muted: #9aa7bf; --slide-accent: #38bdf8;
    --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  [data-folio-theme="light"] {
    color-scheme: light;
    --bg: #ebeff5; --surface: #ffffff; --surface-2: #f1f4f9; --border: #d5dce7;
    --text: #151a24; --muted: #5a657a; --accent: #0284c7;
    --slide-bg: #ffffff; --slide-fg: #141923; --slide-muted: #5a657a; --slide-accent: #0284c7;
  }
  [data-deck-theme="editorial"] {
    --slide-bg: #faf8f4; --slide-fg: #1b1a17; --slide-muted: #5e5a52; --slide-accent: #c2410c;
  }
  [data-deck-theme="cobalt"] {
    --slide-bg: #0c1a38; --slide-fg: #f4f7ff; --slide-muted: #9bb4e0; --slide-accent: #60a5fa;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 14px/1.5 var(--font); }
  .deck-shell { display: flex; flex-direction: column; height: 100vh; }
  .stage { flex: 1 1 auto; min-height: 0; display: grid; place-items: center; padding: 20px; overflow: hidden; }
  .slide {
    width: min(100%, calc((100vh - 150px) * 16 / 9)); aspect-ratio: 16 / 9;
    background: var(--slide-bg); color: var(--slide-fg); border: 1px solid var(--border);
    border-radius: 14px; padding: clamp(24px, 4.2vw, 56px); box-shadow: 0 18px 48px rgb(0 0 0 / 0.35);
    display: flex; flex-direction: column; justify-content: center; overflow: hidden; position: relative;
  }
  .slide-num { position: absolute; right: 24px; bottom: 16px; font-size: 12px; color: var(--slide-muted); font-family: var(--mono); }
  .slide h1 { margin: 0 0 0.35em; font-size: clamp(24px, 3.6vw, 48px); line-height: 1.12; letter-spacing: -0.025em; }
  .slide h2 { margin: 0 0 0.55em; font-size: clamp(20px, 2.6vw, 34px); line-height: 1.18; letter-spacing: -0.02em; }
  .slide .subtitle { margin: 0; font-size: clamp(14px, 1.5vw, 22px); color: var(--slide-muted); max-width: 44ch; }
  .slide.layout-title { justify-content: center; align-items: flex-start; border-left: 6px solid var(--slide-accent); }
  .slide.layout-section { justify-content: center; align-items: center; text-align: center; }
  .slide.layout-section h1 { color: var(--slide-accent); }
  .slide ul { margin: 0; padding-left: 1.3em; display: flex; flex-direction: column; gap: 0.55em; font-size: clamp(14px, 1.55vw, 22px); }
  .slide .body-text { margin: 0.4em 0 0; font-size: clamp(14px, 1.45vw, 20px); color: var(--slide-muted); white-space: pre-wrap; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: clamp(18px, 3vw, 40px); align-items: start; }
  .col h3 { margin: 0 0 0.5em; font-size: clamp(15px, 1.6vw, 22px); color: var(--slide-accent); }
  .slide blockquote { margin: 0; padding: 0 0 0 24px; border-left: 4px solid var(--slide-accent); font-size: clamp(18px, 2.3vw, 32px); line-height: 1.35; font-style: italic; }
  .slide .attrib { margin: 16px 0 0 28px; font-size: clamp(13px, 1.3vw, 18px); color: var(--slide-muted); font-style: normal; }
  .slide pre { margin: 0; padding: 18px 20px; background: rgb(0 0 0 / 0.35); border: 1px solid var(--border); border-radius: 10px; overflow: auto; font: clamp(11px, 1.15vw, 15px)/1.5 var(--mono); color: #e2e8f0; }
  .notes { flex: none; padding: 10px 20px; background: var(--surface); border-top: 1px solid var(--border); font-size: 13px; color: var(--muted); max-height: 120px; overflow: auto; }
  .notes[hidden] { display: none; }
  .controls {
    flex: none; display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px 18px; background: var(--surface); border-top: 1px solid var(--border); flex-wrap: wrap;
  }
  .btn-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  button, select, input, textarea {
    font: inherit; color: var(--text); background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px;
  }
  button { padding: 4px 10px; font-size: 12.5px; font-weight: 500; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #081018; font-weight: 600; }
  button:disabled { opacity: 0.45; cursor: default; }
  .counter { font-family: var(--mono); font-size: 12.5px; color: var(--muted); min-width: 64px; text-align: center; }
  .grid-view {
    flex: 1 1 auto; overflow: auto; padding: 24px;
    display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 16px; align-content: start;
  }
  .grid-view[hidden] { display: none; }
  .thumb {
    text-align: left; padding: 14px; border-radius: 10px; background: var(--slide-bg); color: var(--slide-fg);
    border: 2px solid var(--border); aspect-ratio: 16 / 9; display: flex; flex-direction: column; justify-content: space-between; overflow: hidden;
  }
  .thumb.active { border-color: var(--accent); }
  .thumb strong { font-size: 14px; line-height: 1.25; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .thumb span { font-size: 11px; color: var(--slide-muted); font-family: var(--mono); }
  .editor-drawer {
    flex: none; background: var(--surface); border-top: 1px solid var(--border);
    padding: 12px 18px; display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; max-height: 40vh; overflow: auto;
  }
  .editor-drawer[hidden] { display: none; }
  .ed-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
  .ed-field input, .ed-field select, .ed-field textarea { padding: 6px 8px; font-size: 13px; }
  .print-all { display: none; }
  @media print {
    @page { size: landscape; margin: 0.4in; }
    .deck-shell { display: none !important; }
    .print-all { display: block; }
    .print-all .slide { width: 100%; height: auto; aspect-ratio: 16 / 9; page-break-after: always; break-after: page; box-shadow: none; margin-bottom: 16px; }
    .print-all .slide:last-child { page-break-after: auto; break-after: auto; }
  }
</style>
</head>
<body>
<div class="deck-shell">
  <div id="stage" class="stage"><section id="active-slide" class="slide"></section></div>
  <div id="grid-view" class="grid-view" hidden></div>
  <aside id="notes-bar" class="notes" hidden></aside>
  <section id="editor-drawer" class="editor-drawer" hidden>
    <label class="ed-field">Layout
      <select id="ed-layout">
        <option value="title">Title</option>
        <option value="bullets">Bullets</option>
        <option value="two-column">Two columns</option>
        <option value="quote">Quote</option>
        <option value="code">Code</option>
        <option value="section">Section divider</option>
      </select>
    </label>
    <label class="ed-field">Title<input id="ed-title" type="text"></label>
    <label class="ed-field">Subtitle / Attribution<input id="ed-subtitle" type="text"></label>
    <label class="ed-field">Bullets (one per line) / Code / Quote<textarea id="ed-content" rows="4"></textarea></label>
    <label class="ed-field">Speaker notes<textarea id="ed-notes" rows="3"></textarea></label>
    <div class="btn-group" style="align-self:end">
      <button id="ed-add" type="button">+ Add slide</button>
      <button id="ed-del" type="button">Delete slide</button>
      <button id="ed-save" class="primary" type="button">Save version</button>
    </div>
  </section>
  <footer class="controls">
    <div class="btn-group">
      <button id="btn-prev" type="button" title="Previous (Left)">Prev</button>
      <span id="counter" class="counter">1 / 1</span>
      <button id="btn-next" type="button" title="Next (Right / Space)">Next</button>
    </div>
    <div class="btn-group">
      <span id="deck-status" style="font-size:12px;color:var(--muted)" role="status"></span>
      <button id="btn-grid" type="button" aria-pressed="false" title="Overview (G)">Grid</button>
      <button id="btn-notes" type="button" aria-pressed="false" title="Speaker notes (N)">Notes</button>
      <button id="btn-edit" type="button" aria-pressed="false" hidden>Edit</button>
      <button id="btn-fs" type="button" title="Fullscreen (F)">Fullscreen</button>
    </div>
  </footer>
</div>
<div id="print-all" class="print-all"></div>
<script>
(() => {
  const initial = ${initialJson};
  let deck = initial.data;
  let index = 0;
  let showGrid = false;
  let showNotes = false;
  let editing = false;
  let dirty = false;
  let artifactCap = null;

  const stage = document.getElementById("stage");
  const activeSlide = document.getElementById("active-slide");
  const gridView = document.getElementById("grid-view");
  const notesBar = document.getElementById("notes-bar");
  const printAll = document.getElementById("print-all");
  const counter = document.getElementById("counter");
  const deckStatus = document.getElementById("deck-status");
  const btnPrev = document.getElementById("btn-prev");
  const btnNext = document.getElementById("btn-next");
  const btnGrid = document.getElementById("btn-grid");
  const btnNotes = document.getElementById("btn-notes");
  const btnEdit = document.getElementById("btn-edit");
  const btnFs = document.getElementById("btn-fs");
  const editorDrawer = document.getElementById("editor-drawer");
  const edLayout = document.getElementById("ed-layout");
  const edTitle = document.getElementById("ed-title");
  const edSubtitle = document.getElementById("ed-subtitle");
  const edContent = document.getElementById("ed-content");
  const edNotes = document.getElementById("ed-notes");
  const edAdd = document.getElementById("ed-add");
  const edDel = document.getElementById("ed-del");
  const edSave = document.getElementById("ed-save");

  function drawSlide(el, s, num, total) {
    el.className = "slide layout-" + (s.layout || "bullets");
    el.replaceChildren();
    if (s.layout === "title" || s.layout === "section") {
      const h1 = document.createElement("h1"); h1.textContent = s.title || ""; el.append(h1);
      if (s.subtitle) { const p = document.createElement("p"); p.className = "subtitle"; p.textContent = s.subtitle; el.append(p); }
    } else if (s.layout === "quote") {
      if (s.title) { const h2 = document.createElement("h2"); h2.textContent = s.title; el.append(h2); }
      const bq = document.createElement("blockquote"); bq.textContent = s.quote?.text || s.body || ""; el.append(bq);
      if (s.quote?.attribution || s.subtitle) {
        const at = document.createElement("p"); at.className = "attrib"; at.textContent = "— " + (s.quote?.attribution || s.subtitle); el.append(at);
      }
    } else if (s.layout === "code") {
      if (s.title) { const h2 = document.createElement("h2"); h2.textContent = s.title; el.append(h2); }
      const pre = document.createElement("pre");
      const code = document.createElement("code"); code.textContent = s.code?.content || s.body || "";
      pre.append(code); el.append(pre);
    } else if (s.layout === "two-column") {
      if (s.title) { const h2 = document.createElement("h2"); h2.textContent = s.title; el.append(h2); }
      const cols = document.createElement("div"); cols.className = "cols";
      for (const side of [s.left || {}, s.right || {}]) {
        const col = document.createElement("div"); col.className = "col";
        if (side.heading) { const h3 = document.createElement("h3"); h3.textContent = side.heading; col.append(h3); }
        if (Array.isArray(side.bullets) && side.bullets.length) {
          const ul = document.createElement("ul");
          for (const b of side.bullets) { const li = document.createElement("li"); li.textContent = b; ul.append(li); }
          col.append(ul);
        }
        if (side.body) { const p = document.createElement("p"); p.className = "body-text"; p.textContent = side.body; col.append(p); }
        cols.append(col);
      }
      el.append(cols);
    } else {
      if (s.title) { const h2 = document.createElement("h2"); h2.textContent = s.title; el.append(h2); }
      if (Array.isArray(s.bullets) && s.bullets.length) {
        const ul = document.createElement("ul");
        for (const b of s.bullets) { const li = document.createElement("li"); li.textContent = b; ul.append(li); }
        el.append(ul);
      }
      if (s.body) { const p = document.createElement("p"); p.className = "body-text"; p.textContent = s.body; el.append(p); }
    }
    const numEl = document.createElement("span"); numEl.className = "slide-num"; numEl.textContent = num + " / " + total;
    el.append(numEl);
  }

  function syncEditorFields() {
    const s = deck.slides[index];
    if (!s) return;
    edLayout.value = s.layout || "bullets";
    edTitle.value = s.title || "";
    edSubtitle.value = s.layout === "quote" ? (s.quote?.attribution || "") : (s.subtitle || "");
    if (s.layout === "code") edContent.value = s.code?.content || "";
    else if (s.layout === "quote") edContent.value = s.quote?.text || "";
    else if (s.layout === "two-column") {
      const l = (s.left?.bullets || (s.left?.body ? [s.left.body] : [])).join("\\n");
      const r = (s.right?.bullets || (s.right?.body ? [s.right.body] : [])).join("\\n");
      edContent.value = l + "\\n---\\n" + r;
    } else edContent.value = (s.bullets || []).join("\\n");
    edNotes.value = s.notes || "";
    edDel.disabled = deck.slides.length <= 1;
  }

  function applyEditorFields() {
    const s = deck.slides[index];
    if (!s) return;
    dirty = true;
    s.title = edTitle.value;
    s.notes = edNotes.value || undefined;
    if (s.layout === "title" || s.layout === "section") {
      s.subtitle = edSubtitle.value || undefined;
    } else if (s.layout === "code") {
      s.code = { ...(s.code || {}), content: edContent.value };
    } else if (s.layout === "quote") {
      s.quote = { text: edContent.value, attribution: edSubtitle.value || undefined };
    } else if (s.layout === "two-column") {
      const parts = edContent.value.split(/^---$/m);
      const lLines = (parts[0] || "").split("\\n").map((x) => x.trim()).filter(Boolean);
      const rLines = (parts[1] || "").split("\\n").map((x) => x.trim()).filter(Boolean);
      s.left = { ...(s.left || {}), heading: s.left?.heading || "Left", bullets: lLines };
      s.right = { ...(s.right || {}), heading: s.right?.heading || "Right", bullets: rLines };
    } else {
      s.bullets = edContent.value.split("\\n").map((x) => x.trim()).filter(Boolean);
    }
    render(false);
  }

  function rebuildPrint() {
    printAll.replaceChildren();
    deck.slides.forEach((sl, i) => {
      const sec = document.createElement("section");
      drawSlide(sec, sl, i + 1, deck.slides.length);
      printAll.append(sec);
    });
  }

  function render(withPrint = true) {
    document.documentElement.dataset.deckTheme = deck.theme || "obsidian";
    index = Math.max(0, Math.min(deck.slides.length - 1, index));
    const s = deck.slides[index];
    drawSlide(activeSlide, s, index + 1, deck.slides.length);
    counter.textContent = (index + 1) + " / " + deck.slides.length;
    btnPrev.disabled = index === 0;
    btnNext.disabled = index >= deck.slides.length - 1;
    notesBar.hidden = !showNotes;
    notesBar.textContent = s.notes ? "Notes: " + s.notes : "No speaker notes for this slide.";
    stage.hidden = showGrid;
    gridView.hidden = !showGrid;
    btnGrid.setAttribute("aria-pressed", String(showGrid));
    btnNotes.setAttribute("aria-pressed", String(showNotes));
    btnEdit.setAttribute("aria-pressed", String(editing));
    editorDrawer.hidden = !editing;

    if (showGrid) {
      gridView.replaceChildren();
      deck.slides.forEach((sl, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "thumb" + (i === index ? " active" : "");
        const st = document.createElement("strong"); st.textContent = sl.title || "(Untitled)";
        const sp = document.createElement("span"); sp.textContent = "#" + (i + 1) + " · " + sl.layout;
        b.append(st, sp);
        b.addEventListener("click", () => { index = i; showGrid = false; render(); if (editing) syncEditorFields(); });
        gridView.append(b);
      });
    }

    if (withPrint) rebuildPrint();
  }

  window.addEventListener("beforeprint", rebuildPrint);

  btnPrev.addEventListener("click", () => { if (index > 0) { index--; render(); if (editing) syncEditorFields(); } });
  btnNext.addEventListener("click", () => { if (index < deck.slides.length - 1) { index++; render(); if (editing) syncEditorFields(); } });
  btnGrid.addEventListener("click", () => { showGrid = !showGrid; render(); });
  btnNotes.addEventListener("click", () => { showNotes = !showNotes; render(); });
  btnFs.addEventListener("click", () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void document.documentElement.requestFullscreen?.().catch(() => {});
  });
  btnEdit.addEventListener("click", () => {
    editing = !editing;
    if (editing) syncEditorFields();
    render();
  });

  edLayout.addEventListener("change", () => {
    const s = deck.slides[index];
    if (!s) return;
    dirty = true;
    s.layout = edLayout.value;
    syncEditorFields();
    render(false);
  });
  for (const el of [edTitle, edSubtitle, edContent, edNotes]) {
    el.addEventListener("input", applyEditorFields);
  }
  edAdd.addEventListener("click", () => {
    dirty = true;
    deck.slides.splice(index + 1, 0, { layout: "bullets", title: "New Slide", bullets: ["Key point"] });
    index++;
    syncEditorFields();
    render(true);
  });
  edDel.addEventListener("click", () => {
    if (deck.slides.length <= 1) return;
    dirty = true;
    deck.slides.splice(index, 1);
    index = Math.min(index, deck.slides.length - 1);
    syncEditorFields();
    render(true);
  });
  edSave.addEventListener("click", async () => {
    if (!artifactCap) return;
    edSave.disabled = true;
    deckStatus.textContent = "Saving…";
    try {
      await artifactCap.publish({ [initial.dataPath]: { content: JSON.stringify(deck, null, 2), contentType: "application/json" } });
      dirty = false;
      rebuildPrint();
      deckStatus.textContent = "Saved new version";
    } catch (err) {
      deckStatus.textContent = err?.message || "Could not save";
    } finally {
      edSave.disabled = false;
    }
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (ev.key === "ArrowRight" || ev.key === "PageDown" || (ev.key === " " && tag !== "BUTTON")) {
      ev.preventDefault(); btnNext.click();
    } else if (ev.key === "ArrowLeft" || ev.key === "PageUp") {
      ev.preventDefault(); btnPrev.click();
    } else if (ev.key === "Home") {
      ev.preventDefault(); index = 0; render(); if (editing) syncEditorFields();
    } else if (ev.key === "End") {
      ev.preventDefault(); index = deck.slides.length - 1; render(); if (editing) syncEditorFields();
    } else if (ev.key === "g" || ev.key === "G") {
      ev.preventDefault(); btnGrid.click();
    } else if (ev.key === "n" || ev.key === "N") {
      ev.preventDefault(); btnNotes.click();
    } else if (ev.key === "f" || ev.key === "F") {
      ev.preventDefault(); btnFs.click();
    }
  });

  fetch("./" + initial.dataPath).then((res) => (res.ok ? res.json() : null)).then((fresh) => {
    if (fresh && Array.isArray(fresh.slides) && fresh.slides.length > 0 && !dirty) {
      deck = fresh;
      render(true);
    }
  }).catch(() => {});

  render();

  if (window.claude?.use) {
    Promise.all([window.claude.use("user"), window.claude.use("artifact")]).then(async ([user, art]) => {
      if (art && user && await user.canEdit()) {
        artifactCap = art;
        btnEdit.hidden = false;
      }
    }).catch(() => {});
  }
})();
</script>
</body>
</html>`;
}
