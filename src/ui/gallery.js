// The gallery: the viewer's library by scope, searchable, newest first. Display only: which
// artifacts belong to a scope, and their order, are the API's answer.
import { SESSION_EXPIRED, api, signInAgainLink, whenSignedOut } from "./api.js";
import { fullTime, timeAgo } from "./format.js";
import { mountPicker } from "./picker.js";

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

const commentCount = (n) => (n === 1 ? "1 comment" : `${n} comments`);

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
    }
    a.append(thumb);
  }

  const top = document.createElement("div");
  top.className = "card-top";
  const title = document.createElement("h2");
  title.className = "card-title";
  title.textContent = item.title;
  top.append(title);
  if (item.icon) {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = item.icon;
    top.append(badge);
  }
  a.append(top);

  if (item.description) {
    const description = document.createElement("p");
    description.className = "card-description";
    description.textContent = item.description;
    a.append(description);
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
  a.append(foot);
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

// The header's links: People only when the API says this viewer may manage people, Sign out only with
// built-in sign-in (behind a gateway, the gateway signs people out).
const peopleLink = document.getElementById("folio-nav-people");
const signout = document.getElementById("folio-signout");

signout.addEventListener("click", async () => {
  signout.disabled = true;
  try {
    await api("/api/signout", { method: "POST" });
    location.assign("/signin");
  } catch (err) {
    signout.disabled = false;
    if (err.code === SESSION_EXPIRED) return;
    status.textContent = `Could not sign out: ${err.message}`;
    status.classList.add("error");
  }
});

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

// The model picker in the header, shown when there is a model to pick (picker.js).
mountPicker(document.getElementById("folio-picker"));

api("/api/account").then((me) => {
  peopleLink.hidden = !me.canManagePeople;
  signout.hidden = me.mode !== "builtin";
  showNotice(me.updateNotice);
}, (err) => {
  // The header keeps its Account link, which shows the reason; the library's own load reports the server.
  if (err.code !== SESSION_EXPIRED) console.error("could not load the account for the header:", err);
});

