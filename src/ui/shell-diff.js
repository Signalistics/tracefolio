// Viewer shell: version diff dialog (compares any two versions via GET /api/artifacts/:id/diff).
import { api } from "./api.js";

export function mountDiffDialog({ base, diffButton, diffDialog, diffFrom, diffTo, diffSummary, diffBody, diffStatus, diffClose, getVersions }) {
  function fillSelect(select, versions, selected) {
    select.replaceChildren(
      ...versions.map((v) => {
        const opt = document.createElement("option");
        opt.value = String(v.n);
        opt.textContent = v.label ? `v${v.n} — ${v.label}` : `v${v.n}`;
        if (v.n === selected) opt.selected = true;
        return opt;
      }),
    );
  }

  function renderFile(file) {
    const section = document.createElement("section");
    section.className = "diff-file";
    const head = document.createElement("header");
    head.className = "diff-file-head";
    const pathEl = document.createElement("span");
    pathEl.className = "diff-file-path mono";
    pathEl.textContent = file.path;
    const badge = document.createElement("span");
    badge.className = `diff-status diff-status-${file.status}`;
    badge.textContent = file.status === "modified"
      ? `+${file.additions} −${file.deletions}`
      : file.status === "added"
        ? `added (+${file.additions})`
        : file.status === "removed"
          ? `removed (−${file.deletions})`
          : file.status === "too_large"
            ? "too large to diff"
            : "binary file";
    head.append(pathEl, badge);
    section.append(head);

    if (file.hunks && file.hunks.length > 0) {
      const pre = document.createElement("pre");
      pre.className = "diff-code mono";
      file.hunks.forEach((hunk, idx) => {
        if (idx > 0) {
          const sep = document.createElement("div");
          sep.className = "diff-line diff-sep";
          sep.textContent = "⋯";
          pre.append(sep);
        }
        for (const line of hunk) {
          const row = document.createElement("div");
          row.className = `diff-line diff-${line.kind}`;
          const gutter = document.createElement("span");
          gutter.className = "diff-gutter";
          gutter.textContent = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
          const ln = document.createElement("span");
          ln.className = "diff-ln";
          const n = line.kind === "del" ? line.oldLine : line.newLine ?? line.oldLine;
          ln.textContent = n === undefined ? "" : String(n);
          const text = document.createElement("span");
          text.className = "diff-text";
          text.textContent = line.text;
          row.append(gutter, ln, text);
          pre.append(row);
        }
      });
      section.append(pre);
    }
    if (file.truncated) {
      const note = document.createElement("p");
      note.className = "diff-note muted";
      note.textContent = "Diff truncated at 2,500 lines.";
      section.append(note);
    }
    return section;
  }

  async function loadDiff() {
    const from = Number(diffFrom.value);
    const to = Number(diffTo.value);
    if (!Number.isInteger(from) || !Number.isInteger(to)) return;
    diffStatus.textContent = "Loading diff…";
    diffStatus.classList.remove("error");
    diffSummary.textContent = "";
    diffBody.replaceChildren();
    try {
      const data = await api(`${base}/diff?from=${from}&to=${to}`);
      diffStatus.textContent = "";
      const s = data.summary;
      diffSummary.textContent = data.files.length === 0
        ? "No changes between these versions."
        : `${data.files.length} file${data.files.length === 1 ? "" : "s"} changed · +${s.additions} −${s.deletions}`;
      diffBody.replaceChildren(...data.files.map(renderFile));
    } catch (err) {
      diffStatus.textContent = err.message || "Could not load diff.";
      diffStatus.classList.add("error");
    }
  }

  async function openDiffDialog() {
    const versions = getVersions();
    if (!versions || versions.length < 2) return;
    const latest = versions[0].n;
    const prev = versions[1].n;
    fillSelect(diffFrom, versions, prev);
    fillSelect(diffTo, versions, latest);
    if (!diffDialog.open) diffDialog.showModal();
    await loadDiff();
  }

  diffButton.addEventListener("click", () => void openDiffDialog());
  diffClose.addEventListener("click", () => diffDialog.close());
  diffFrom.addEventListener("change", () => void loadDiff());
  diffTo.addEventListener("change", () => void loadDiff());

  return { openDiffDialog };
}
