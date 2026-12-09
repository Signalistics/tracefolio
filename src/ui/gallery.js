// The gallery: the viewer's library by scope, searchable, newest first. Display only: which
// artifacts belong to a scope, and their order, are the API's answer.
import { SESSION_EXPIRED, api, signInAgainLink, whenSignedOut } from "./api.js";
import { commentCount, fullTime, timeAgo } from "./format.js";
import { mountNav } from "./nav.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const SEARCH_DELAY_MS = 250;
const EMPTY = {
  mine: "Nothing published yet.",
  shared: "Nothing has been shared with you yet.",
  all: "Nothing to show yet.",
  pinned: "Nothing pinned yet. Pin an artifact from its page.",
};

const tabs = [...document.querySelectorAll("[role=tab]")];
const search = document.getElementById("folio-search");
const cards = document.getElementById("folio-cards");
const status = document.getElementById("folio-status");
const more = document.getElementById("folio-more");

const params = new URLSearchParams(location.search);
const askedScope = tabs.some((t) => t.dataset.scope === params.get("scope")) ? params.get("scope") : null;
let scope = askedScope ?? "mine";
let query = params.get("q") ?? "";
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

// `keepRoom` is the page's `thumbnails`: this install can make them, so a card without its picture yet
// still holds the space and the grid does not jump when it arrives.
function card(item, keepRoom) {
  const a = document.createElement("a");
  a.className = "card";
  a.href = `/a/${encodeURIComponent(item.id)}`;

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
    a.append(thumb);
  }

  const body = document.createElement("div");
  body.className = "card-body";

  const title = document.createElement("h2");
  title.className = "card-title";
  title.textContent = item.title;
  body.append(title);

  if (item.description) {
    const description = document.createElement("p");
    description.className = "card-description";
    description.textContent = item.description;
    body.append(description);
  }

  const foot = document.createElement("div");
  foot.className = "card-foot";
  const time = document.createElement("time");
  time.className = "card-time";
  time.dateTime = item.updatedAt;
  time.title = fullTime(item.updatedAt);
  time.textContent = `Updated ${timeAgo(item.updatedAt)}`;
  foot.append(time);
  // The API gives openComments only to a viewer who may read the comments; the card shows what it gets.
  if (item.openComments > 0) {
    const comments = document.createElement("span");
    comments.className = "card-comments";
    comments.textContent = commentCount(item.openComments);
    foot.append(comments);
  }
  body.append(foot);
  a.append(body);
  return a;
}

function remember() {
  const next = new URLSearchParams();
  next.set("scope", scope); // named once chosen: the tab it opens on by itself can differ
  if (query) next.set("q", query);
  const qs = next.toString();
  history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
}

async function load(append) {
  const mine = ++request;
  const qs = new URLSearchParams({ scope });
  if (query) qs.set("q", query);
  if (append && cursor) qs.set("cursor", cursor);
  more.disabled = true;
  if (!append) status.textContent = "Loading…";
  try {
    const page = await api(`/api/artifacts?${qs}`);
    if (mine !== request) return;
    if (!append) cards.replaceChildren();
    cards.append(...page.items.map((item) => card(item, page.thumbnails)));
    cursor = page.next;
    more.hidden = cursor === null;
    status.textContent = cards.childElementCount === 0 ? (query ? `Nothing matches “${query}”.` : EMPTY[scope]) : "";
    status.classList.remove("error");
  } catch (err) {
    if (mine !== request || err.code === SESSION_EXPIRED) return;
    status.textContent = `Could not load the library: ${err.message}`;
    status.classList.add("error");
  } finally {
    if (mine === request) more.disabled = false;
  }
}

function showTab(next) {
  scope = next;
  for (const t of tabs) t.setAttribute("aria-selected", String(t.dataset.scope === scope));
  load(false);
}

for (const t of tabs) {
  t.addEventListener("click", () => {
    showTab(t.dataset.scope);
    remember();
  });
}

whenSignedOut(() => {
  request++; // whatever is still loading must not draw over this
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

// A link that names a tab opens it; otherwise the API says which tab this viewer starts on.
async function openingScope() {
  if (askedScope !== null) return askedScope;
  try {
    return (await api("/api/default-scope")).scope;
  } catch {
    return "mine";
  }
}

openingScope().then(showTab);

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
