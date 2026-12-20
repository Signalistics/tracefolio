// The gallery: the viewer's library by scope, searchable, newest first. Display only: which
// artifacts belong to a scope, and their order, are the API's answer.
import { SESSION_EXPIRED, api, apiResponse, notifySignedOut, signInAgainLink, whenSignedOut } from "./api.js";
import { folderIcon, mountCollectionShareDialog, mountMoveDialog } from "./collections-ui.js";
import { commentCount, fullTime, timeAgo } from "./format.js";
import { mountNav } from "./nav.js";
import { mountTypedCreate } from "./gallery-create.js";
import { mountVideoUpload } from "./gallery-video.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const SEARCH_DELAY_MS = 250;
const DRAG_MIME = "text/x-folio-artifact";
const EMPTY = {
  mine: "Nothing published yet.",
  shared: "Nothing has been shared with you yet.",
  all: "Nothing to show yet.",
  pinned: "Nothing pinned yet. Pin an artifact from its page.",
};

const tabsNav = document.getElementById("folio-tabs");
const tabs = [...document.querySelectorAll("[role=tab]")];
const search = document.getElementById("folio-search");
const cards = document.getElementById("folio-cards");
const status = document.getElementById("folio-status");
const more = document.getElementById("folio-more");
const collectionsSection = document.getElementById("folio-collections-section");
const collectionsGrid = document.getElementById("folio-collections");
const artifactsHeading = document.getElementById("folio-artifacts-heading");
const collectionBar = document.getElementById("folio-collection-bar");
const collectionBack = document.getElementById("folio-collection-back");
const breadcrumbsNav = document.getElementById("folio-breadcrumbs");
const collectionCrumb = document.getElementById("folio-collection-crumb");
const typeFilterGroup = document.getElementById("folio-type-filters");
const sortSelect = document.getElementById("folio-sort");
const tagFilterRow = document.getElementById("folio-tag-filters");
const collectionTitleEl = document.getElementById("folio-collection-title");
const collectionDescEl = document.getElementById("folio-collection-desc");
const collectionInfoEl = document.getElementById("folio-collection-info");
const collectionShareBtn = document.getElementById("folio-collection-share");
const collectionEditBtn = document.getElementById("folio-collection-edit");
const collectionDeleteBtn = document.getElementById("folio-collection-delete");
const newCollectionBtn = document.getElementById("folio-new-collection");
const newCollectionMenuBtn = document.getElementById("folio-new-collection-menu");

function parseCollectionPath() {
  if (!location.pathname.startsWith("/c/")) return null;
  try {
    const raw = location.pathname.slice("/c/".length).replace(/\/+$/, "");
    return raw ? decodeURIComponent(raw) : null;
  } catch {
    return null;
  }
}

const params = new URLSearchParams(location.search);
const askedScope = tabs.some((t) => t.dataset.scope === params.get("scope")) ? params.get("scope") : null;
let scope = askedScope ?? "mine";
let query = params.get("q") ?? "";
let filterType = params.get("type") ?? "";
let filterTag = params.get("tag") ?? "";
let sortOrder = ["updated", "created", "title"].includes(params.get("sort")) ? params.get("sort") : "updated";
if (sortSelect) sortSelect.value = sortOrder;
let activeCollectionId = parseCollectionPath();
let activeCollection = null;
let cursor = null;
let request = 0; // only the newest request may draw, so a slow answer never overwrites a newer one

function thumbPlaceholder() {
  const wrap = document.createElement("div");
  wrap.className = "card-thumb-placeholder";
  wrap.setAttribute("aria-hidden", "true");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ic");
  svg.setAttribute("viewBox", "0 0 24 24");
  const rect = document.createElementNS(SVG_NS, "rect");
  rect.setAttribute("x", "3");
  rect.setAttribute("y", "3");
  rect.setAttribute("width", "18");
  rect.setAttribute("height", "18");
  rect.setAttribute("rx", "2");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M3 9h18M9 21V9");
  svg.append(rect, path);
  wrap.append(svg);
  return wrap;
}

function artifactCountLabel(n) {
  if (n === 0) return "Empty";
  return n === 1 ? "1 artifact" : `${n} artifacts`;
}

function folderCard(col) {
  const el = document.createElement("article");
  el.className = "folder-card";
  el.dataset.collectionId = col.id;

  const head = document.createElement("div");
  head.className = "folder-card-head";

  const iconWrap = document.createElement("span");
  iconWrap.className = "folder-card-icon";
  iconWrap.append(folderIcon("ic"));
  head.append(iconWrap);

  const info = document.createElement("div");
  info.className = "folder-card-info";

  const title = document.createElement("h3");
  title.className = "folder-card-title";
  const link = document.createElement("a");
  link.className = "folder-card-link";
  link.href = `/c/${encodeURIComponent(col.id)}`;
  link.textContent = col.title;
  link.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    openCollection(col.id, { push: true });
  });
  title.append(link);
  info.append(title);

  if (col.description) {
    const desc = document.createElement("p");
    desc.className = "folder-card-desc";
    desc.textContent = col.description;
    info.append(desc);
  }
  head.append(info);

  if (col.thumbnails && col.thumbnails.length > 0) {
    const collage = document.createElement("div");
    collage.className = "folder-collage";
    collage.setAttribute("aria-hidden", "true");
    for (const src of col.thumbnails.slice(0, 4)) {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = "";
      img.src = src;
      collage.append(img);
    }
    head.append(collage);
  }

  el.append(head);

  const foot = document.createElement("div");
  foot.className = "folder-card-foot";

  const meta = document.createElement("span");
  meta.className = "folder-card-meta";
  const countBits = [];
  if (col.childCount > 0) countBits.push(`${col.childCount} ${col.childCount === 1 ? "folder" : "folders"}`);
  countBits.push(artifactCountLabel(col.artifactCount));
  meta.textContent = countBits.join(" · ");
  foot.append(meta);

  const badges = document.createElement("div");
  badges.className = "folder-card-actions";
  if (col.shared || col.level !== "owner") {
    const badge = document.createElement("span");
    badge.className = "folder-badge";
    badge.textContent = col.level === "owner" ? "Shared" : `Shared · ${col.level}`;
    badges.append(badge);
  }
  if (col.canManage) {
    const shareBtn = document.createElement("button");
    shareBtn.type = "button";
    shareBtn.className = "card-action-btn";
    shareBtn.textContent = "Share";
    shareBtn.addEventListener("click", () => void colShareDialog.open(col.id, col.title));
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "card-action-btn";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => openEditCollectionDialog(col));
    badges.append(shareBtn, editBtn);
  }
  foot.append(badges);
  el.append(foot);

  if (col.canAdd) {
    el.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types.includes(DRAG_MIME)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      el.classList.add("is-drop-target");
    });
    el.addEventListener("dragleave", (event) => {
      if (!el.contains(event.relatedTarget)) el.classList.remove("is-drop-target");
    });
    el.addEventListener("drop", async (event) => {
      el.classList.remove("is-drop-target");
      const artifactId = event.dataTransfer?.getData(DRAG_MIME);
      if (!artifactId) return;
      event.preventDefault();
      await quickMoveArtifact(artifactId, col.id);
    });
  }

  return el;
}

// `keepRoom` is the page's `thumbnails`: this install can make them, so a card without its picture yet
// still holds the space and the grid does not jump when it arrives.
function card(item, keepRoom) {
  const el = document.createElement("article");
  el.className = "card";
  el.dataset.artifactId = item.id;

  if (item.canMove) {
    el.draggable = true;
    el.addEventListener("dragstart", (event) => {
      event.dataTransfer?.setData(DRAG_MIME, item.id);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      el.classList.add("is-dragging");
    });
    el.addEventListener("dragend", () => {
      el.classList.remove("is-dragging");
    });
  }

  if (item.thumbnail || keepRoom) {
    const thumb = document.createElement("div");
    thumb.className = "card-thumb";
    if (item.thumbnail) {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = "";
      img.src = item.thumbnail;
      thumb.append(img);
    } else {
      thumb.append(thumbPlaceholder());
    }
    el.append(thumb);
  }

  const body = document.createElement("div");
  body.className = "card-body";

  const title = document.createElement("h2");
  title.className = "card-title";
  const link = document.createElement("a");
  link.className = "card-link";
  link.href = `/a/${encodeURIComponent(item.id)}`;
  link.textContent = item.title;
  title.append(link);
  body.append(title);

  if (item.description) {
    const description = document.createElement("p");
    description.className = "card-description";
    description.textContent = item.description;
    body.append(description);
  }

  if (item.collection && !activeCollectionId) {
    const chip = document.createElement("a");
    chip.className = "card-folder-chip";
    chip.href = `/c/${encodeURIComponent(item.collection.id)}`;
    chip.append(folderIcon("ic ic-sm"), document.createTextNode(item.collection.title));
    chip.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      openCollection(item.collection.id, { push: true });
    });
    body.append(chip);
  }

  if (item.tags && item.tags.length > 0) {
    const tagWrap = document.createElement("div");
    tagWrap.className = "card-tags";
    for (const t of item.tags.slice(0, 5)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tag-chip";
      btn.textContent = `#${t}`;
      btn.setAttribute("aria-pressed", String(filterTag === t));
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        filterTag = filterTag === t ? "" : t;
        cursor = null;
        void load(false);
      });
      tagWrap.append(btn);
    }
    body.append(tagWrap);
  }

  const foot = document.createElement("div");
  foot.className = "card-foot";
  const time = document.createElement("time");
  time.className = "card-time";
  time.dateTime = item.updatedAt;
  time.title = fullTime(item.updatedAt);
  time.textContent = `Updated ${timeAgo(item.updatedAt)}`;
  foot.append(time);

  const footRight = document.createElement("div");
  footRight.className = "card-foot-right";
  // The API gives openComments only to a viewer who may read the comments; the card shows what it gets.
  if (item.openComments > 0) {
    const comments = document.createElement("span");
    comments.className = "card-comments";
    comments.textContent = commentCount(item.openComments);
    footRight.append(comments);
  }
  if (item.canMove || item.canRemoveFromCollection) {
    const moveBtn = document.createElement("button");
    moveBtn.type = "button";
    moveBtn.className = "card-action-btn";
    moveBtn.textContent = item.canMove ? (item.collection ? "Move" : "File") : "Remove";
    moveBtn.title = item.canMove ? "Move to a collection" : "Remove from this collection";
    moveBtn.addEventListener("click", () => {
      moveDialog.open({
        artifactId: item.id,
        title: item.title,
        currentCollectionId: item.collection?.id ?? null,
        canMove: item.canMove,
        canRemoveFromCollection: item.canRemoveFromCollection,
      });
    });
    footRight.append(moveBtn);
  }
  foot.append(footRight);
  body.append(foot);
  el.append(body);
  return el;
}

async function quickMoveArtifact(artifactId, collectionId) {
  try {
    await api(`/api/artifacts/${encodeURIComponent(artifactId)}/collection`, {
      method: "PUT",
      body: { collectionId },
    });
    void load(false);
  } catch (err) {
    if (err.code === SESSION_EXPIRED) return;
    status.textContent = `Could not move artifact: ${err.message}`;
    status.classList.add("error");
  }
}

function remember(push = false) {
  const next = new URLSearchParams();
  if (!activeCollectionId) next.set("scope", scope);
  if (query) next.set("q", query);
  const qs = next.toString();
  const basePath = activeCollectionId ? `/c/${encodeURIComponent(activeCollectionId)}` : "/";
  const url = qs ? `${basePath}?${qs}` : basePath;
  if (push) history.pushState(null, "", url);
  else history.replaceState(null, "", url);
}

function renderCollectionHeader(col) {
  activeCollection = col;
  if (!col) {
    collectionBar.hidden = true;
    tabsNav.hidden = false;
    newCollectionBtn.hidden = false;
    document.title = "TraceFolio";
    return;
  }
  collectionBar.hidden = false;
  tabsNav.hidden = true;
  newCollectionBtn.hidden = true;
  collectionCrumb.textContent = col.title;
  collectionTitleEl.textContent = col.title;
  document.title = `${col.title} · TraceFolio`;
  if (col.description) {
    collectionDescEl.textContent = col.description;
    collectionDescEl.hidden = false;
  } else {
    collectionDescEl.textContent = "";
    collectionDescEl.hidden = true;
  }
  const bits = [artifactCountLabel(col.artifactCount)];
  if (col.level !== "owner") bits.push(`Owned by ${col.owner}`, `Your access: ${col.level}`);
  else if (col.shared) bits.push("Shared");
  collectionInfoEl.textContent = bits.join(" · ");
  collectionShareBtn.hidden = !col.canManage;
  collectionEditBtn.hidden = !col.canManage;
  collectionDeleteBtn.hidden = !col.canManage;
  if (breadcrumbsNav && Array.isArray(col.breadcrumbs) && col.breadcrumbs.length > 0) {
    const nodes = [];
    const libLink = document.createElement("a");
    libLink.className = "breadcrumb-link";
    libLink.href = "/";
    libLink.textContent = "← Library";
    libLink.addEventListener("click", (e) => {
      e.preventDefault();
      openLibrary({ push: true });
    });
    nodes.push(libLink);
    col.breadcrumbs.forEach((crumb, idx) => {
      const sep = document.createElement("span");
      sep.className = "breadcrumb-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "/";
      nodes.push(sep);
      if (idx === col.breadcrumbs.length - 1) {
        const cur = document.createElement("span");
        cur.id = "folio-collection-crumb";
        cur.className = "breadcrumb-current";
        cur.textContent = crumb.title;
        nodes.push(cur);
      } else {
        const a = document.createElement("a");
        a.className = "breadcrumb-link";
        a.href = `/c/${encodeURIComponent(crumb.id)}`;
        a.textContent = crumb.title;
        a.addEventListener("click", (e) => {
          e.preventDefault();
          openCollection(crumb.id, { push: true });
        });
        nodes.push(a);
      }
    });
    breadcrumbsNav.replaceChildren(...nodes);
  }
}

function renderTagFilters(availableTags) {
  if (!tagFilterRow) return;
  const list = Array.isArray(availableTags) ? availableTags : [];
  if (list.length === 0 && !filterTag) {
    tagFilterRow.hidden = true;
    tagFilterRow.replaceChildren();
    return;
  }
  const nodes = [];
  if (filterTag && !list.some((t) => t.tag === filterTag)) {
    list.unshift({ tag: filterTag, count: 0 });
  }
  for (const t of list.slice(0, 18)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tag-chip";
    btn.setAttribute("aria-pressed", String(filterTag === t.tag));
    btn.textContent = t.count > 0 ? `#${t.tag} (${t.count})` : `#${t.tag}`;
    btn.addEventListener("click", () => {
      filterTag = filterTag === t.tag ? "" : t.tag;
      cursor = null;
      void load(false);
    });
    nodes.push(btn);
  }
  tagFilterRow.replaceChildren(...nodes);
  tagFilterRow.hidden = false;
}

if (typeFilterGroup) {
  for (const btn of typeFilterGroup.querySelectorAll("[data-type]")) {
    btn.setAttribute("aria-pressed", String((btn.dataset.type ?? "") === filterType));
    btn.addEventListener("click", () => {
      filterType = btn.dataset.type ?? "";
      for (const b of typeFilterGroup.querySelectorAll("[data-type]")) {
        b.setAttribute("aria-pressed", String((b.dataset.type ?? "") === filterType));
      }
      cursor = null;
      void load(false);
    });
  }
}

if (sortSelect) {
  sortSelect.addEventListener("change", () => {
    sortOrder = sortSelect.value;
    cursor = null;
    void load(false);
  });
}

async function load(append) {
  const mine = ++request;
  more.disabled = true;
  if (!append) status.textContent = "Loading…";

  if (activeCollectionId) {
    const qs = new URLSearchParams({ collection: activeCollectionId });
    if (query) qs.set("q", query);
    if (filterType) qs.set("type", filterType);
    if (filterTag) qs.set("tag", filterTag);
    if (sortOrder !== "updated") qs.set("sort", sortOrder);
    if (append && cursor) qs.set("cursor", cursor);
    try {
      const childColQs = new URLSearchParams({ scope: "all", parent: activeCollectionId });
      if (query) childColQs.set("q", query);
      const [colRes, childColRes, page] = await Promise.all([
        append ? Promise.resolve(null) : api(`/api/collections/${encodeURIComponent(activeCollectionId)}`),
        append ? Promise.resolve(null) : api(`/api/collections?${childColQs}`),
        api(`/api/artifacts?${qs}`),
      ]);
      if (mine !== request) return;
      if (colRes) renderCollectionHeader(colRes.collection);
      if (childColRes) {
        const subCols = childColRes.collections ?? [];
        collectionsSection.hidden = subCols.length === 0;
        collectionsGrid.replaceChildren(...subCols.map((c) => folderCard(c, childColRes.thumbnails)));
        artifactsHeading.hidden = subCols.length === 0;
      }
      renderTagFilters(page.availableTags);
      if (!append) cards.replaceChildren();
      cards.append(...page.items.map((item) => card(item, page.thumbnails)));
      cursor = page.next;
      more.hidden = cursor === null;
      status.textContent = cards.childElementCount === 0 && collectionsSection.hidden
        ? (query || filterType || filterTag ? "Nothing in this collection matches your filters." : "This collection is empty. Create a new artifact or move one here.")
        : "";
      status.classList.remove("error");
    } catch (err) {
      if (mine !== request || err.code === SESSION_EXPIRED) return;
      if (err.status === 404) {
        renderCollectionHeader(null);
        collectionBar.hidden = false;
        tabsNav.hidden = true;
        newCollectionBtn.hidden = true;
        collectionCrumb.textContent = "Not found";
        collectionTitleEl.textContent = "Collection not found";
        collectionDescEl.hidden = true;
        collectionInfoEl.textContent = "";
        collectionShareBtn.hidden = true;
        collectionEditBtn.hidden = true;
        collectionDeleteBtn.hidden = true;
        cards.replaceChildren();
        more.hidden = true;
        status.textContent = "This collection does not exist, or you do not have access to it.";
        status.classList.add("error");
        return;
      }
      status.textContent = `Could not load collection: ${err.message}`;
      status.classList.add("error");
    } finally {
      if (mine === request) more.disabled = false;
    }
    return;
  }

  renderCollectionHeader(null);
  const qs = new URLSearchParams({ scope });
  if (query) qs.set("q", query);
  else if (scope !== "pinned" && !filterType && !filterTag) qs.set("unfiled", "1");
  if (filterType) qs.set("type", filterType);
  if (filterTag) qs.set("tag", filterTag);
  if (sortOrder !== "updated") qs.set("sort", sortOrder);
  if (append && cursor) qs.set("cursor", cursor);
  try {
    const colQs = new URLSearchParams({ scope });
    if (!query) colQs.set("parent", "root");
    if (query) colQs.set("q", query);
    const [colRes, page] = await Promise.all([
      append || scope === "pinned" || filterType || filterTag ? Promise.resolve(null) : api(`/api/collections?${colQs}`),
      api(`/api/artifacts?${qs}`),
    ]);
    if (mine !== request) return;
    renderTagFilters(page.availableTags);
    if (!append) {
      const cols = colRes?.collections ?? [];
      collectionsGrid.replaceChildren(...cols.map(folderCard));
      collectionsSection.hidden = cols.length === 0;
      cards.replaceChildren();
    }
    cards.append(...page.items.map((item) => card(item, page.thumbnails)));
    cursor = page.next;
    more.hidden = cursor === null;
    const hasCols = !collectionsSection.hidden && collectionsGrid.childElementCount > 0;
    const hasCards = cards.childElementCount > 0;
    artifactsHeading.hidden = !(hasCols && hasCards);
    if (!hasCols && !hasCards) {
      status.textContent = query ? `Nothing matches “${query}”.` : EMPTY[scope];
    } else {
      status.textContent = "";
    }
    status.classList.remove("error");
  } catch (err) {
    if (mine !== request || err.code === SESSION_EXPIRED) return;
    status.textContent = `Could not load the library: ${err.message}`;
    status.classList.add("error");
  } finally {
    if (mine === request) more.disabled = false;
  }
}

function openCollection(id, { push = false } = {}) {
  activeCollectionId = id;
  activeCollection = null;
  query = "";
  search.value = "";
  cursor = null;
  remember(push);
  void load(false);
}

function openLibrary({ push = false } = {}) {
  activeCollectionId = null;
  activeCollection = null;
  query = "";
  search.value = "";
  cursor = null;
  for (const t of tabs) t.setAttribute("aria-selected", String(t.dataset.scope === scope));
  remember(push);
  void load(false);
}

function showTab(next) {
  activeCollectionId = null;
  activeCollection = null;
  scope = next;
  for (const t of tabs) t.setAttribute("aria-selected", String(t.dataset.scope === scope));
  void load(false);
}

for (const t of tabs) {
  t.addEventListener("click", () => {
    showTab(t.dataset.scope);
    remember();
  });
}

collectionBack.addEventListener("click", (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  openLibrary({ push: true });
});

// Dragging an artifact card onto "← Library" while inside a collection unfiles it.
collectionBack.addEventListener("dragover", (event) => {
  if (!activeCollectionId || !event.dataTransfer?.types.includes(DRAG_MIME)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  collectionBack.classList.add("is-drop-target");
});
collectionBack.addEventListener("dragleave", () => {
  collectionBack.classList.remove("is-drop-target");
});
collectionBack.addEventListener("drop", async (event) => {
  collectionBack.classList.remove("is-drop-target");
  const artifactId = event.dataTransfer?.getData(DRAG_MIME);
  if (!artifactId) return;
  event.preventDefault();
  await quickMoveArtifact(artifactId, null);
});

window.addEventListener("popstate", () => {
  activeCollectionId = parseCollectionPath();
  activeCollection = null;
  const sp = new URLSearchParams(location.search);
  const s = sp.get("scope");
  if (s && tabs.some((t) => t.dataset.scope === s)) scope = s;
  query = sp.get("q") ?? "";
  search.value = query;
  for (const t of tabs) t.setAttribute("aria-selected", String(t.dataset.scope === scope));
  void load(false);
});

whenSignedOut(() => {
  request++; // whatever is still loading must not draw over this
  if (activeUpload) {
    activeUpload.cancelled = true;
    activeUpload.controller.abort();
    activeUpload = null;
    setVideoUploading(false);
  }
  if (videoDialog?.open) videoDialog.close();
  if (typedCreateController) {
    typedCreateController.abort();
    typedCreateController = null;
  }
  const openTypedDialog = document.getElementById("folio-typed-dialog");
  if (openTypedDialog?.open) openTypedDialog.close();
  const openNewMenu = document.getElementById("folio-new-menu");
  if (openNewMenu?.open) openNewMenu.open = false;
  colDialog?.close();
  colDelDialog?.close();
  colShareDialog.close();
  moveDialog.close();
  collectionsGrid.replaceChildren();
  collectionsSection.hidden = true;
  artifactsHeading.hidden = true;
  cards.replaceChildren();
  more.hidden = true;
  status.classList.add("error");
  status.replaceChildren("Your sign-in expired. ", signInAgainLink());
});

let searchTimer = 0;
search.value = query;
search.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    query = search.value.trim();
    remember();
    load(false);
  }, SEARCH_DELAY_MS);
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable) return;
  event.preventDefault();
  search.focus();
  search.select();
});

more.addEventListener("click", () => load(true));

// The update notice: shown when the API gives this viewer one (only admins get it).
const notice = document.getElementById("folio-update-notice");
const dismissButton = document.getElementById("folio-update-dismiss");

function showNotice(update) {
  if (update === null) return;
  document.getElementById("folio-update-text").textContent = `TraceFolio ${update.version} is available (this install runs ${update.current})`;
  document.getElementById("folio-update-notes").href = update.url;
  dismissButton.onclick = async () => {
    dismissButton.disabled = true;
    try {
      await api("/api/updates/dismiss", { method: "POST", body: { version: update.version } });
      notice.hidden = true;
    } catch (err) {
      dismissButton.disabled = false;
      if (err.code === SESSION_EXPIRED) return;
      status.textContent = `Could not dismiss the update notice: ${err.message}`;
      status.classList.add("error");
    }
  };
  notice.hidden = false;
}

mountNav({
  onAccount: (me) => showNotice(me.updateNotice),
  onSignOutError: (err) => {
    status.textContent = `Could not sign out: ${err.message}`;
    status.classList.add("error");
  },
});

mountVideoUpload({ getActiveCollection: () => activeCollection });
mountTypedCreate({ getActiveCollection: () => activeCollection });

// ---- Collections dialogs (create/edit, delete, share, move artifact) ----

const colDialog = document.getElementById("folio-collection-dialog");
const colDialogHeading = document.getElementById("folio-col-dialog-heading");
const colForm = document.getElementById("folio-col-form");
const colTitleInput = document.getElementById("folio-col-title");
const colDescInput = document.getElementById("folio-col-description");
const colStatus = document.getElementById("folio-col-status");
const colCancel = document.getElementById("folio-col-cancel");
const colSubmit = document.getElementById("folio-col-submit");

const colDelDialog = document.getElementById("folio-collection-delete-dialog");
const colDelText = document.getElementById("folio-col-del-text");
const colDelStatus = document.getElementById("folio-col-del-status");
const colDelCancel = document.getElementById("folio-col-del-cancel");
const colDelConfirm = document.getElementById("folio-col-del-confirm");

const colShareDialog = mountCollectionShareDialog(document.getElementById("folio-collection-share-dialog"), {
  onSaved: () => void load(false),
});

const moveDialog = mountMoveDialog(document.getElementById("folio-move-dialog"), {
  onMoved: () => void load(false),
});

let editingCollectionId = null;
let deletingCollection = null;

function openCreateCollectionDialog() {
  editingCollectionId = null;
  colDialogHeading.textContent = "New collection";
  colSubmit.textContent = "Create";
  colForm.reset();
  colStatus.textContent = "";
  colStatus.classList.remove("error");
  colSubmit.disabled = false;
  colDialog.showModal();
  colTitleInput.focus();
}

function openEditCollectionDialog(col) {
  editingCollectionId = col.id;
  colDialogHeading.textContent = "Edit collection";
  colSubmit.textContent = "Save";
  colTitleInput.value = col.title;
  colDescInput.value = col.description ?? "";
  colStatus.textContent = "";
  colStatus.classList.remove("error");
  colSubmit.disabled = false;
  colDialog.showModal();
  colTitleInput.focus();
}

function openDeleteCollectionDialog(col) {
  deletingCollection = col;
  const count = col.artifactCount ?? 0;
  colDelText.textContent = count > 0
    ? `Delete “${col.title}”? The ${count} ${count === 1 ? "artifact" : "artifacts"} inside will not be deleted — ${count === 1 ? "it" : "they"} will move back to the library.`
    : `Delete the empty collection “${col.title}”?`;
  colDelStatus.textContent = "";
  colDelStatus.classList.remove("error");
  colDelConfirm.disabled = false;
  colDelDialog.showModal();
}

newCollectionBtn.addEventListener("click", openCreateCollectionDialog);
newCollectionMenuBtn.addEventListener("click", () => {
  newMenu.open = false;
  openCreateCollectionDialog();
});
colCancel.addEventListener("click", () => colDialog.close());

colForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const titleVal = colTitleInput.value.trim();
  if (!titleVal) {
    colStatus.textContent = "Enter a collection name.";
    colStatus.classList.add("error");
    return;
  }
  const descVal = colDescInput.value.trim();
  colSubmit.disabled = true;
  colStatus.textContent = editingCollectionId ? "Saving…" : "Creating…";
  colStatus.classList.remove("error");
  try {
    if (editingCollectionId) {
      await api(`/api/collections/${encodeURIComponent(editingCollectionId)}`, {
        method: "PATCH",
        body: { title: titleVal, description: descVal || null },
      });
      colDialog.close();
      void load(false);
    } else {
      await api("/api/collections", {
        method: "POST",
        body: {
          title: titleVal,
          ...(descVal ? { description: descVal } : {}),
          ...(activeCollectionId ? { parentId: activeCollectionId } : {}),
        },
      });
      colDialog.close();
      if (activeCollectionId) {
        void load(false);
      } else {
        if (scope !== "mine" && scope !== "all") {
          scope = "mine";
          for (const t of tabs) t.setAttribute("aria-selected", String(t.dataset.scope === scope));
          remember();
        }
        void load(false);
      }
    }
  } catch (err) {
    if (err.code === SESSION_EXPIRED) {
      colDialog.close();
      return;
    }
    colStatus.textContent = err.message || "Could not save collection.";
    colStatus.classList.add("error");
  } finally {
    colSubmit.disabled = false;
  }
});

collectionShareBtn.addEventListener("click", () => {
  if (activeCollection) void colShareDialog.open(activeCollection.id, activeCollection.title);
});
collectionEditBtn.addEventListener("click", () => {
  if (activeCollection) openEditCollectionDialog(activeCollection);
});
collectionDeleteBtn.addEventListener("click", () => {
  if (activeCollection) openDeleteCollectionDialog(activeCollection);
});

colDelCancel.addEventListener("click", () => colDelDialog.close());
colDelConfirm.addEventListener("click", async () => {
  if (!deletingCollection) return;
  colDelConfirm.disabled = true;
  colDelStatus.textContent = "Deleting…";
  colDelStatus.classList.remove("error");
  try {
    await api(`/api/collections/${encodeURIComponent(deletingCollection.id)}`, { method: "DELETE" });
    const wasActive = activeCollectionId === deletingCollection.id;
    colDelDialog.close();
    if (wasActive) openLibrary({ push: true });
    else void load(false);
  } catch (err) {
    if (err.code === SESSION_EXPIRED) {
      colDelDialog.close();
      return;
    }
    colDelStatus.textContent = err.message || "Could not delete collection.";
    colDelStatus.classList.add("error");
  } finally {
    colDelConfirm.disabled = false;
  }
});

// A link that names a tab opens it; otherwise the API says which tab this viewer starts on.
async function openingScope() {
  if (askedScope !== null) return askedScope;
  try {
    return (await api("/api/default-scope")).scope;
  } catch {
    return "mine";
  }
}

if (activeCollectionId) {
  void load(false);
} else {
  openingScope().then(showTab);
}
