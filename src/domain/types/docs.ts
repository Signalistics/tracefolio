// Built-in Artifact type: "docs" — editorial Markdown document viewer with automatic TOC sidebar,
// GFM tables, code blocks, word count/read time, dark/light theme sync, and inline split-pane
// Markdown editor (saving data/doc.md via claude.use("artifact").publish for editors/owners).
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";
import { marked } from "marked";
import { escapeHtml } from "../skeleton";
import { safeInlineJson, type DocsData } from "./schemas";

let purifyInstance: ReturnType<typeof createDOMPurify> | null = null;
function sanitizeHtml(html: string): string {
  if (!purifyInstance) {
    const win = new JSDOM("").window;
    purifyInstance = createDOMPurify(win as unknown as Parameters<typeof createDOMPurify>[0]);
  }
  return purifyInstance.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form", "input", "textarea", "select", "button"],
    FORBID_ATTR: ["onerror", "onload", "onclick", "onmouseover", "style"],
  });
}

function renderMarkdownSsr(md: string): string {
  const raw = marked.parse(md, { gfm: true, breaks: false, async: false }) as string;
  return sanitizeHtml(raw);
}

export function renderDocsPage(title: string, data: DocsData): string {
  const safeTitle = escapeHtml(title);
  const initialHtml = renderMarkdownSsr(data.markdown);
  const initialJson = safeInlineJson({ title, markdown: data.markdown, dataPath: "data/doc.md" });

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
    --bg: #0f1115; --surface: #161922; --surface-2: #1f2430; --border: #2a3040;
    --text: #e8ecf4; --muted: #929cb0; --accent: #38bdf8; --code-bg: #12151d;
    --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  [data-folio-theme="light"] {
    color-scheme: light;
    --bg: #f8f9fb; --surface: #ffffff; --surface-2: #eef1f6; --border: #d8dee8;
    --text: #161b26; --muted: #5a6578; --accent: #0284c7; --code-bg: #f1f4f9;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font: 15px/1.7 var(--font); }
  .toolbar {
    position: sticky; top: 0; z-index: 10; display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px 20px; background: var(--surface); border-bottom: 1px solid var(--border);
  }
  .toolbar-meta { display: flex; align-items: center; gap: 12px; font-size: 12.5px; color: var(--muted); }
  .toolbar-actions { display: flex; align-items: center; gap: 8px; }
  button {
    appearance: none; border: 1px solid var(--border); border-radius: 6px; padding: 5px 12px;
    background: var(--surface-2); color: var(--text); font: 500 12.5px/1.3 var(--font); cursor: pointer;
  }
  button:hover:not(:disabled) { border-color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #081018; font-weight: 600; }
  button:disabled { opacity: 0.45; cursor: default; }
  .layout { display: grid; grid-template-columns: 230px minmax(0, 1fr); max-width: 1180px; margin: 0 auto; gap: 32px; padding: 28px 24px 64px; }
  .layout.no-toc { grid-template-columns: minmax(0, 820px); justify-content: center; }
  .toc { position: sticky; top: 64px; align-self: start; max-height: calc(100vh - 88px); overflow: auto; font-size: 13px; }
  .toc-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 0 0 10px; font-weight: 600; }
  .toc ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
  .toc a { display: block; color: var(--muted); text-decoration: none; padding: 3px 8px; border-radius: 5px; line-height: 1.35; }
  .toc a:hover { color: var(--text); background: var(--surface-2); }
  .toc a.lvl-2 { padding-left: 16px; }
  .toc a.lvl-3 { padding-left: 26px; font-size: 12px; }
  .doc-article {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 36px 44px; min-width: 0;
  }
  .doc-article h1, .doc-article h2, .doc-article h3, .doc-article h4 { line-height: 1.25; margin: 1.5em 0 0.55em; letter-spacing: -0.015em; scroll-margin-top: 72px; }
  .doc-article h1:first-child { margin-top: 0; font-size: 2rem; }
  .doc-article h2 { font-size: 1.4rem; padding-bottom: 0.3em; border-bottom: 1px solid var(--border); }
  .doc-article h3 { font-size: 1.12rem; }
  .doc-article p { margin: 0 0 1em; }
  .doc-article ul, .doc-article ol { margin: 0 0 1em; padding-left: 1.5em; }
  .doc-article li { margin: 0.25em 0; }
  .doc-article blockquote { margin: 1em 0; padding: 10px 16px; border-left: 3px solid var(--accent); background: var(--surface-2); border-radius: 0 6px 6px 0; color: var(--muted); }
  .doc-article code { font-family: var(--mono); font-size: 0.88em; background: var(--code-bg); padding: 2px 5px; border-radius: 4px; }
  .doc-article pre { margin: 1.1em 0; padding: 14px 16px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; overflow-x: auto; }
  .doc-article pre code { background: none; padding: 0; font-size: 13px; }
  .doc-article table { width: 100%; border-collapse: collapse; margin: 1.2em 0; font-size: 14px; }
  .doc-article th, .doc-article td { border: 1px solid var(--border); padding: 8px 12px; text-align: left; }
  .doc-article th { background: var(--surface-2); font-weight: 600; }
  .doc-article hr { border: 0; border-top: 1px solid var(--border); margin: 1.8em 0; }
  .doc-article a { color: var(--accent); }
  .doc-article img { max-width: 100%; border-radius: 8px; }
  .editor-wrap { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; max-width: 1380px; margin: 0 auto; padding: 20px 24px 40px; min-height: calc(100vh - 54px); }
  .editor-wrap[hidden] { display: none; }
  .editor-pane { display: flex; flex-direction: column; gap: 8px; }
  .editor-pane textarea {
    flex: 1 1 auto; min-height: 70vh; width: 100%; resize: vertical; padding: 16px;
    border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text);
    font: 13.5px/1.6 var(--mono); outline: none;
  }
  .editor-pane textarea:focus { border-color: var(--accent); }
  .status-msg { font-size: 12.5px; color: var(--muted); }
  .status-msg.error { color: #f87171; }
  @media (max-width: 860px) {
    .layout { grid-template-columns: 1fr; padding: 16px; }
    .toc { position: static; max-height: none; }
    .doc-article { padding: 22px 18px; }
    .editor-wrap { grid-template-columns: 1fr; }
  }
  @media print {
    .toolbar, .toc, .editor-wrap { display: none !important; }
    .layout { display: block; padding: 0; max-width: none; }
    .doc-article { border: 0; padding: 0; background: #fff; color: #000; }
  }
</style>
</head>
<body>
<header class="toolbar">
  <div class="toolbar-meta">
    <strong id="doc-title">${safeTitle}</strong>
    <span id="doc-stats"></span>
    <span id="doc-status" class="status-msg" role="status"></span>
  </div>
  <div class="toolbar-actions">
    <button id="btn-edit" type="button" hidden>Edit</button>
    <button id="btn-cancel" type="button" hidden>Cancel</button>
    <button id="btn-save" class="primary" type="button" hidden>Save version</button>
  </div>
</header>
<div id="view-layout" class="layout">
  <nav id="doc-toc" class="toc" aria-label="Table of contents">
    <p class="toc-title">On this page</p>
    <ul id="toc-list"></ul>
  </nav>
  <article id="doc-content" class="doc-article">${initialHtml}</article>
</div>
<div id="edit-layout" class="editor-wrap" hidden>
  <div class="editor-pane">
    <textarea id="md-input" aria-label="Markdown source"></textarea>
  </div>
  <article id="md-preview" class="doc-article"></article>
</div>
<script>
(() => {
  const initial = ${initialJson};
  const viewLayout = document.getElementById("view-layout");
  const editLayout = document.getElementById("edit-layout");
  const docContent = document.getElementById("doc-content");
  const tocNav = document.getElementById("doc-toc");
  const tocList = document.getElementById("toc-list");
  const docStats = document.getElementById("doc-stats");
  const docStatus = document.getElementById("doc-status");
  const btnEdit = document.getElementById("btn-edit");
  const btnCancel = document.getElementById("btn-cancel");
  const btnSave = document.getElementById("btn-save");
  const mdInput = document.getElementById("md-input");
  const mdPreview = document.getElementById("md-preview");

  let currentMd = initial.markdown;
  let artifactCap = null;

  function updateStats(md) {
    const words = (md.trim().match(/\\S+/g) || []).length;
    const mins = Math.max(1, Math.round(words / 220));
    docStats.textContent = words + " words · " + mins + " min read";
  }

  function buildToc(root) {
    tocList.replaceChildren();
    const headings = [...root.querySelectorAll("h1, h2, h3")];
    if (headings.length < 2) {
      tocNav.hidden = true;
      viewLayout.classList.add("no-toc");
      return;
    }
    tocNav.hidden = false;
    viewLayout.classList.remove("no-toc");
    headings.forEach((h, i) => {
      if (!h.id) {
        h.id = "sec-" + i + "-" + (h.textContent || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      }
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = "#" + h.id;
      a.className = "lvl-" + h.tagName[1];
      a.textContent = h.textContent || "";
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        h.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      li.append(a);
      tocList.append(li);
    });
  }

  // Lightweight safe DOM Markdown renderer (zero innerHTML) for live preview & v2+ edits.
  function appendInline(parent, text) {
    const re = /(\`[^\`]+\`|\\*\\*[^*]+\\*\\*|__[^_]+__|\\*[^*\\s][^*]*\\*|(?:^|\\s)_[^_\\s][^_]*_(?=[\\s.,;:!?)]|$)|~~[^~]+~~|!?\\[[^\\]]*\\]\\([^)]+\\))/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      let tok = m[0];
      if (/^\\s_/.test(tok)) {
        parent.append(document.createTextNode(tok[0]));
        tok = tok.slice(1);
      }
      if (tok.startsWith("\`")) {
        const el = document.createElement("code"); el.textContent = tok.slice(1, -1); parent.append(el);
      } else if (tok.startsWith("**") || tok.startsWith("__")) {
        const el = document.createElement("strong"); el.textContent = tok.slice(2, -2); parent.append(el);
      } else if (tok.startsWith("~~")) {
        const el = document.createElement("del"); el.textContent = tok.slice(2, -2); parent.append(el);
      } else if (tok.startsWith("*") || tok.startsWith("_")) {
        const el = document.createElement("em"); el.textContent = tok.slice(1, -1); parent.append(el);
      } else if (tok.startsWith("![")) {
        const im = /^!\\[([^\\]]*)\\]\\(([^)]+)\\)$/.exec(tok);
        parent.append(document.createTextNode(im?.[1] || "[image]"));
      } else if (tok.startsWith("[")) {
        const lm = /^\\[([^\\]]+)\\]\\(([^)]+)\\)$/.exec(tok);
        if (lm && /^https?:\\/\\//i.test(lm[2])) {
          const a = document.createElement("a"); a.href = lm[2]; a.textContent = lm[1]; parent.append(a);
        } else {
          parent.append(document.createTextNode(tok));
        }
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  function renderMdSafe(target, md) {
    target.replaceChildren();
    const lines = md.replace(/\\r\\n?/g, "\\n").split("\\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      if (line.startsWith("\`\`\`")) {
        const codeLines = [];
        i++;
        while (i < lines.length && !lines[i].startsWith("\`\`\`")) codeLines.push(lines[i++]);
        i++;
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = codeLines.join("\\n");
        pre.append(code);
        target.append(pre);
        continue;
      }
      const hm = /^(#{1,6})\\s+(.*)$/.exec(line);
      if (hm) {
        const h = document.createElement("h" + hm[1].length);
        appendInline(h, hm[2]);
        target.append(h);
        i++;
        continue;
      }
      if (/^---+$|^\\*\\*\\*+$/.test(line.trim())) {
        target.append(document.createElement("hr"));
        i++;
        continue;
      }
      if (line.startsWith(">")) {
        const bq = document.createElement("blockquote");
        const p = document.createElement("p");
        const qLines = [];
        while (i < lines.length && lines[i].startsWith(">")) qLines.push(lines[i++].replace(/^>\\s?/, ""));
        appendInline(p, qLines.join(" "));
        bq.append(p);
        target.append(bq);
        continue;
      }
      if (line.includes("|") && i + 1 < lines.length && /^\\s*\\|?[\\s:|-]+\\|[\\s:|-]*$/.test(lines[i + 1])) {
        const parseRow = (l) => l.trim().replace(/^\\||\\|$/g, "").split("|").map((c) => c.trim());
        const table = document.createElement("table");
        const thead = document.createElement("thead");
        const htr = document.createElement("tr");
        for (const h of parseRow(line)) { const th = document.createElement("th"); appendInline(th, h); htr.append(th); }
        thead.append(htr); table.append(thead);
        const tbody = document.createElement("tbody");
        i += 2;
        while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
          const tr = document.createElement("tr");
          for (const c of parseRow(lines[i])) { const td = document.createElement("td"); appendInline(td, c); tr.append(td); }
          tbody.append(tr);
          i++;
        }
        table.append(tbody);
        target.append(table);
        continue;
      }
      if (/^\\s*[-*+]\\s+/.test(line)) {
        const ul = document.createElement("ul");
        while (i < lines.length && /^\\s*[-*+]\\s+/.test(lines[i])) {
          const li = document.createElement("li");
          appendInline(li, lines[i++].replace(/^\\s*[-*+]\\s+/, ""));
          ul.append(li);
        }
        target.append(ul);
        continue;
      }
      if (/^\\s*\\d+\\.\\s+/.test(line)) {
        const ol = document.createElement("ol");
        while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) {
          const li = document.createElement("li");
          appendInline(li, lines[i++].replace(/^\\s*\\d+\\.\\s+/, ""));
          ol.append(li);
        }
        target.append(ol);
        continue;
      }
      const pLines = [];
      while (i < lines.length && lines[i].trim() !== "" && !/^(#{1,6}\\s|\`\`\`|>|\\s*[-*+]\\s|\\s*\\d+\\.\\s)/.test(lines[i])) {
        pLines.push(lines[i++]);
      }
      const p = document.createElement("p");
      appendInline(p, pLines.join(" "));
      target.append(p);
    }
  }

  function setEditing(on) {
    viewLayout.hidden = on;
    editLayout.hidden = !on;
    btnEdit.hidden = on || !artifactCap;
    btnCancel.hidden = !on;
    btnSave.hidden = !on;
    if (on) {
      mdInput.value = currentMd;
      renderMdSafe(mdPreview, currentMd);
      mdInput.focus();
    }
  }

  mdInput.addEventListener("input", () => renderMdSafe(mdPreview, mdInput.value));
  btnEdit.addEventListener("click", () => setEditing(true));
  btnCancel.addEventListener("click", () => {
    docStatus.textContent = "";
    docStatus.classList.remove("error");
    setEditing(false);
  });
  btnSave.addEventListener("click", async () => {
    if (!artifactCap) return;
    btnSave.disabled = true;
    docStatus.textContent = "Saving…";
    docStatus.classList.remove("error");
    try {
      const nextMd = mdInput.value;
      await artifactCap.publish({ [initial.dataPath]: { content: nextMd, contentType: "text/markdown" } });
      currentMd = nextMd;
      renderMdSafe(docContent, currentMd);
      buildToc(docContent);
      updateStats(currentMd);
      docStatus.textContent = "Saved new version";
      setEditing(false);
    } catch (err) {
      docStatus.textContent = err?.message || "Could not save";
      docStatus.classList.add("error");
    } finally {
      btnSave.disabled = false;
    }
  });

  // Load latest data/doc.md from this version so edits via artifact.publish or CLI appear immediately.
  fetch("./" + initial.dataPath).then((res) => (res.ok ? res.text() : null)).then((txt) => {
    if (typeof txt === "string" && txt !== currentMd) {
      currentMd = txt;
      renderMdSafe(docContent, currentMd);
      buildToc(docContent);
      updateStats(currentMd);
    }
  }).catch(() => {});

  buildToc(docContent);
  updateStats(currentMd);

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
