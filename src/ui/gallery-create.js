// Gallery: New structured artifact modal (docs, slides, spreadsheet, dashboard, design, design-system).
import { SESSION_EXPIRED, api } from "./api.js";

export function mountTypedCreate({ getActiveCollection }) {
  // ---- New structured artifact modal (Docs, Slides, Spreadsheet, Dashboard) ----

  const newMenu = document.getElementById("folio-new-menu");
  const typedDialog = document.getElementById("folio-typed-dialog");
  const typedForm = document.getElementById("folio-typed-form");
  const typedHeading = document.getElementById("folio-typed-heading");
  const typedHint = document.getElementById("folio-typed-hint");
  const typedTitleInput = document.getElementById("folio-typed-title");
  const typedDescInput = document.getElementById("folio-typed-description");
  const typedFileInput = document.getElementById("folio-typed-file");
  const typedStatus = document.getElementById("folio-typed-status");
  const typedCancel = document.getElementById("folio-typed-cancel");
  const typedSubmit = document.getElementById("folio-typed-submit");

  const TYPED_META = {
    docs: { heading: "New document", accept: ".md,.markdown,.txt,text/markdown,text/plain", hint: "Starts from a clean Markdown template, or import a .md file. Exports to Word (.docx), PDF, and Markdown." },
    slides: { heading: "New slide deck", accept: ".json,application/json", hint: "Starts from a 16:9 starter deck, or import a slides .json file. Exports to PowerPoint (.pptx) and PDF." },
    spreadsheet: { heading: "New spreadsheet", accept: ".csv,.json,text/csv,application/json", hint: "Starts from a formula-enabled workbook, or import a .csv or .json file. Exports to Excel (.xlsx) and CSV." },
    dashboard: { heading: "New dashboard", accept: ".json,application/json", hint: "Starts from a KPI & SVG chart template, or import a dashboard .json file. Exports to Excel, CSV, JSON, and PDF." },
    design: { heading: "New design mockup", accept: ".json,application/json", hint: "Starts from desktop & mobile artboards with an 8px grid and hover inspector, or import a design .json file." },
    "design-system": { heading: "New design system", accept: ".json,application/json", hint: "Starts from a token explorer with live WCAG contrast badges and components, or import a .json file. Exports to CSS tokens and JSON." },
  };

  let pendingType = "docs";
  let typedCreateController = null;
  const MAX_TYPED_IMPORT_BYTES = 5 * 1024 * 1024;

  document.addEventListener("click", (event) => {
    if (newMenu && !newMenu.contains(event.target)) newMenu.open = false;
  });

  function abortTypedCreate() {
    if (typedCreateController) {
      typedCreateController.abort();
      typedCreateController = null;
    }
  }

  for (const btn of document.querySelectorAll("[data-new-type]")) {
    btn.addEventListener("click", () => {
      const kind = btn.dataset.newType;
      if (!Object.hasOwn(TYPED_META, kind)) return;
      newMenu.open = false;
      pendingType = kind;
      const meta = TYPED_META[kind];
      typedHeading.textContent = meta.heading;
      typedHint.textContent = meta.hint;
      typedFileInput.accept = meta.accept;
      typedForm.reset();
      typedStatus.textContent = "";
      typedStatus.classList.remove("error");
      typedSubmit.disabled = false;
      typedDialog.showModal();
      typedTitleInput.focus();
    });
  }

  typedCancel.addEventListener("click", () => {
    abortTypedCreate();
    typedDialog.close();
  });
  typedDialog.addEventListener("close", () => {
    abortTypedCreate();
    typedSubmit.disabled = false;
  });

  typedFileInput.addEventListener("change", () => {
    const file = typedFileInput.files?.[0];
    if (file && !typedTitleInput.value.trim()) {
      typedTitleInput.value = file.name.replace(/\.[^.]+$/, "");
    }
  });

  typedForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (typedCreateController) return;
    const titleVal = typedTitleInput.value.trim();
    if (!titleVal) {
      typedStatus.textContent = "Enter a title first.";
      typedStatus.classList.add("error");
      return;
    }
    const descVal = typedDescInput.value.trim();
    const file = typedFileInput.files?.[0];
    if (file && file.size > MAX_TYPED_IMPORT_BYTES) {
      typedStatus.textContent = "Imported file is too large (max 5 MB).";
      typedStatus.classList.add("error");
      return;
    }
    const controller = new AbortController();
    typedCreateController = controller;
    typedSubmit.disabled = true;
    typedStatus.classList.remove("error");
    typedStatus.textContent = "Creating…";
    try {
      let data;
      if (file) {
        let text;
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new Error("The imported file must be UTF-8 text.");
        }
        if (controller.signal.aborted) return;
        if (pendingType === "docs") {
          data = { markdown: text };
        } else if (pendingType === "spreadsheet" && /\.csv$/i.test(file.name)) {
          data = { csv: text, name: file.name.replace(/\.csv$/i, "") || "Sheet1" };
        } else {
          try {
            data = JSON.parse(text);
          } catch {
            throw new Error("The imported file must be valid JSON.");
          }
        }
      }
      const created = await api("/api/artifacts/typed", {
        method: "POST",
        body: {
          type: pendingType,
          title: titleVal,
          ...(descVal ? { description: descVal } : {}),
          ...(data !== undefined ? { data } : {}),
          ...(getActiveCollection()?.canAdd ? { collectionId: getActiveCollection().id } : {}),
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      typedCreateController = null;
      location.href = `/a/${encodeURIComponent(created.id)}`;
    } catch (err) {
      if (controller.signal.aborted || err?.name === "AbortError") return;
      if (err?.code === SESSION_EXPIRED) {
        if (typedDialog.open) typedDialog.close();
        return;
      }
      typedStatus.textContent = err?.message || "Could not create artifact.";
      typedStatus.classList.add("error");
      typedSubmit.disabled = false;
    } finally {
      if (typedCreateController === controller) typedCreateController = null;
    }
  });

}
