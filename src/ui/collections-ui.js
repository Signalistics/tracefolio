// Shared UI helpers for collections across the gallery and viewer shell:
// folder icon, Move-to-collection dialog (with inline quick-create), and Collection Share dialog.
// Display only: the server decides who may move, add, or share.
import { SESSION_EXPIRED, api } from "./api.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export function folderIcon(cls = "ic") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", cls);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z");
  svg.append(path);
  return svg;
}

export function principalLabel(principal) {
  if (principal === "everyone") return "Everyone";
  const idx = principal.indexOf(":");
  if (idx === -1) return principal;
  const kind = principal.slice(0, idx);
  const name = principal.slice(idx + 1);
  return kind === "group" ? `${name} (group)` : name;
}

// Mounts a "Move to collection" dialog shared by the gallery and viewer shell.
export function mountMoveDialog(dialog, { onMoved } = {}) {
  const heading = dialog.querySelector("[data-move-heading]");
  const lead = dialog.querySelector("[data-move-lead]");
  const list = dialog.querySelector("[data-move-list]");
  const createForm = dialog.querySelector("[data-move-create-form]");
  const createInput = dialog.querySelector("[data-move-create-title]");
  const createButton = dialog.querySelector("[data-move-create-submit]");
  const status = dialog.querySelector("[data-move-status]");
  const closeButton = dialog.querySelector("[data-move-close]");

  let target = null; // { artifactId, title, currentCollectionId, canMove, canRemoveFromCollection }
  let busy = false;

  const setStatus = (text, isError = false) => {
    status.textContent = text;
    status.classList.toggle("error", isError);
  };

  closeButton.addEventListener("click", () => dialog.close());

  async function pick(collectionId) {
    if (!target || busy) return;
    busy = true;
    setStatus("Saving…");
    try {
      const res = await api(`/api/artifacts/${encodeURIComponent(target.artifactId)}/collection`, {
        method: "PUT",
        body: { collectionId },
      });
      dialog.close();
      onMoved?.(target.artifactId, res.collection);
    } catch (err) {
      if (err.code === SESSION_EXPIRED) {
        dialog.close();
        return;
      }
      setStatus(err.message || "Could not move artifact.", true);
    } finally {
      busy = false;
    }
  }

  function optionButton(label, meta, collectionId, active) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "move-option";
    btn.setAttribute("aria-pressed", String(active));
    const left = document.createElement("span");
    left.className = "move-option-main";
    if (collectionId !== null) left.append(folderIcon("ic ic-sm"));
    const titleSpan = document.createElement("span");
    titleSpan.className = "move-option-title";
    titleSpan.textContent = label;
    left.append(titleSpan);
    btn.append(left);
    if (meta) {
      const right = document.createElement("span");
      right.className = "move-option-meta";
      right.textContent = meta;
      btn.append(right);
    }
    btn.addEventListener("click", () => void pick(collectionId));
    return btn;
  }

  async function renderOptions() {
    list.replaceChildren();
    setStatus("Loading collections…");
    createForm.hidden = !target.canMove;
    if (!target.canMove) {
      // Collection owner unfiling another person's artifact from their collection.
      setStatus("");
      list.append(optionButton("Remove from this collection", "Unfile", null, false));
      return;
    }
    try {
      const data = await api("/api/collections?scope=all&addable=1");
      setStatus("");
      list.replaceChildren();
      list.append(optionButton("No collection (unfiled)", target.currentCollectionId === null ? "Current" : "", null, target.currentCollectionId === null));
      for (const col of data.collections) {
        const isCurrent = col.id === target.currentCollectionId;
        const meta = isCurrent ? "Current" : col.level === "owner" ? `${col.artifactCount}` : `Shared · ${col.artifactCount}`;
        list.append(optionButton(col.title, meta, col.id, isCurrent));
      }
    } catch (err) {
      if (err.code === SESSION_EXPIRED) {
        dialog.close();
        return;
      }
      setStatus(`Could not load collections: ${err.message}`, true);
    }
  }

  createForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!target || !target.canMove || busy) return;
    const title = createInput.value.trim();
    if (!title) {
      setStatus("Enter a collection name first.", true);
      return;
    }
    busy = true;
    createButton.disabled = true;
    setStatus("Creating collection…");
    try {
      const created = await api("/api/collections", { method: "POST", body: { title } });
      const res = await api(`/api/artifacts/${encodeURIComponent(target.artifactId)}/collection`, {
        method: "PUT",
        body: { collectionId: created.collection.id },
      });
      createInput.value = "";
      dialog.close();
      onMoved?.(target.artifactId, res.collection, created.collection);
    } catch (err) {
      if (err.code === SESSION_EXPIRED) {
        dialog.close();
        return;
      }
      setStatus(err.message || "Could not create collection.", true);
    } finally {
      busy = false;
      createButton.disabled = false;
    }
  });

  return {
    open(opts) {
      target = opts;
      heading.textContent = opts.canMove ? "Move to collection" : "Remove from collection";
      lead.textContent = opts.title;
      createInput.value = "";
      dialog.showModal();
      void renderOptions();
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}

// Mounts a Collection Share dialog (owner only) matching the Viewer's Share dialog UX.
export function mountCollectionShareDialog(dialog, { onSaved } = {}) {
  const heading = dialog.querySelector("[data-cshare-heading]");
  const empty = dialog.querySelector("[data-cshare-empty]");
  const grantList = dialog.querySelector("[data-cshare-grants]");
  const grantKind = dialog.querySelector("[data-cshare-kind]");
  const grantName = dialog.querySelector("[data-cshare-name]");
  const grantLevel = dialog.querySelector("[data-cshare-level]");
  const addButton = dialog.querySelector("[data-cshare-add]");
  const status = dialog.querySelector("[data-cshare-status]");
  const closeButton = dialog.querySelector("[data-cshare-close]");

  let colId = null;
  let grants = [];
  let grantLevels = ["view", "comment", "interact", "admin"];

  function fillLevels(select) {
    select.replaceChildren(
      ...grantLevels.map((level) => {
        const option = document.createElement("option");
        option.value = level;
        option.textContent = level;
        return option;
      }),
    );
  }

  function renderGrants() {
    grantList.replaceChildren(
      ...grants.map((grant, index) => {
        const li = document.createElement("li");
        li.className = "grant";
        const name = document.createElement("span");
        name.className = "grant-name";
        name.textContent = principalLabel(grant.principal);
        const select = document.createElement("select");
        select.className = "field";
        select.setAttribute("aria-label", `Access for ${name.textContent}`);
        fillLevels(select);
        select.value = grant.level;
        select.addEventListener("change", () =>
          void save(grants.map((g, i) => (i === index ? { principal: g.principal, level: select.value } : g))));
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "button";
        remove.textContent = "Remove";
        remove.addEventListener("click", () => void save(grants.filter((_, i) => i !== index)));
        li.append(name, select, remove);
        return li;
      }),
    );
    empty.hidden = grants.length > 0;
  }

  async function save(nextGrants) {
    if (!colId) return false;
    status.textContent = "Saving…";
    status.classList.remove("error");
    try {
      const res = await api(`/api/collections/${encodeURIComponent(colId)}/grants`, {
        method: "PUT",
        body: { grants: nextGrants },
      });
      grants = res.grants;
      status.textContent = "Saved";
      renderGrants();
      onSaved?.(colId, grants);
      return true;
    } catch (err) {
      if (err.code === SESSION_EXPIRED) {
        dialog.close();
        return false;
      }
      status.textContent = err.message;
      status.classList.add("error");
      renderGrants();
      return false;
    }
  }

  grantKind.addEventListener("change", () => {
    grantName.hidden = grantKind.value === "everyone";
  });

  addButton.addEventListener("click", async () => {
    const kind = grantKind.value;
    const principal = kind === "everyone" ? "everyone" : `${kind}:${grantName.value.trim()}`;
    if (await save([...grants, { principal, level: grantLevel.value }])) grantName.value = "";
  });

  closeButton.addEventListener("click", () => dialog.close());

  return {
    async open(id, title) {
      colId = id;
      heading.textContent = `Share “${title}”`;
      grantName.value = "";
      grantKind.value = "user";
      grantName.hidden = false;
      status.textContent = "Loading…";
      status.classList.remove("error");
      grants = [];
      grantList.replaceChildren();
      empty.hidden = true;
      dialog.showModal();
      try {
        const data = await api(`/api/collections/${encodeURIComponent(id)}`);
        grants = data.grants ?? [];
        if (Array.isArray(data.grantLevels)) grantLevels = data.grantLevels;
        fillLevels(grantLevel);
        renderGrants();
        status.textContent = "";
      } catch (err) {
        if (err.code === SESSION_EXPIRED) {
          dialog.close();
          return;
        }
        status.textContent = err.message;
        status.classList.add("error");
      }
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}
