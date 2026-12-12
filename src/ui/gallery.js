// The gallery: the viewer's library by scope, searchable, newest first. Display only: which
// artifacts belong to a scope, and their order, are the API's answer.
import { SESSION_EXPIRED, api, apiResponse, notifySignedOut, signInAgainLink, whenSignedOut } from "./api.js";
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

// ---- upload video modal (resumable chunked upload) ----

const uploadVideoButton = document.getElementById("folio-upload-video");
const videoDialog = document.getElementById("folio-video-dialog");
const videoForm = document.getElementById("folio-video-form");
const videoFileInput = document.getElementById("folio-video-file");
const videoTitleInput = document.getElementById("folio-video-title");
const videoDescInput = document.getElementById("folio-video-description");
const videoProgressWrap = document.getElementById("folio-video-progress-wrap");
const videoProgressBar = document.getElementById("folio-video-progress");
const videoProgressText = document.getElementById("folio-video-progress-text");
const videoStatus = document.getElementById("folio-video-status");
const videoCancelButton = document.getElementById("folio-video-cancel");
const videoSubmitButton = document.getElementById("folio-video-submit");

const VIDEO_EXT_MIME = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  "3gp": "video/3gpp",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  ts: "video/mp2t",
};

function inferVideoType(file) {
  if (file.type && file.type.startsWith("video/")) return file.type.split(";")[0].trim();
  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  return VIDEO_EXT_MIME[ext] ?? "video/mp4";
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

let activeUpload = null;

function resetVideoDialog() {
  videoForm.reset();
  videoProgressWrap.hidden = true;
  videoProgressBar.value = 0;
  videoProgressText.textContent = "0%";
  videoStatus.textContent = "";
  videoStatus.classList.remove("error");
  videoFileInput.disabled = false;
  videoTitleInput.disabled = false;
  videoDescInput.disabled = false;
  videoSubmitButton.disabled = false;
}

function setVideoUploading(busy) {
  videoFileInput.disabled = busy;
  videoTitleInput.disabled = busy;
  videoDescInput.disabled = busy;
  videoSubmitButton.disabled = busy;
}

async function abortActiveUpload() {
  const current = activeUpload;
  if (!current) return;
  activeUpload = null;
  current.cancelled = true;
  current.controller.abort();
  if (current.artifactId && current.uploadId) {
    const artBase = `/api/artifacts/${encodeURIComponent(current.artifactId)}`;
    await api(`${artBase}/uploads/${encodeURIComponent(current.uploadId)}`, { method: "DELETE" }).catch(() => {});
    await api(artBase, { method: "DELETE" }).catch(() => {});
  }
}

uploadVideoButton.addEventListener("click", () => {
  resetVideoDialog();
  videoDialog.showModal();
});

videoCancelButton.addEventListener("click", async () => {
  await abortActiveUpload();
  videoDialog.close();
});

videoDialog.addEventListener("cancel", (event) => {
  if (activeUpload) {
    event.preventDefault();
    void abortActiveUpload().then(() => videoDialog.close());
  }
});

async function queryServerOffset(artBase, uploadId, signal) {
  const res = await fetch(`${artBase}/uploads/${encodeURIComponent(uploadId)}`, {
    method: "HEAD",
    credentials: "same-origin",
    redirect: "manual",
    signal,
  });
  if (res.type === "opaqueredirect" || res.status === 401) {
    notifySignedOut();
    return { signedOut: true, offset: null };
  }
  if (!res.ok) return { signedOut: false, offset: null };
  const raw = res.headers.get("upload-offset");
  const parsed = raw === null ? NaN : Number(raw);
  return { signedOut: false, offset: Number.isInteger(parsed) && parsed >= 0 ? parsed : null };
}

videoForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (activeUpload) return;
  const file = videoFileInput.files?.[0];
  if (!file) {
    videoStatus.textContent = "Choose a video file first.";
    videoStatus.classList.add("error");
    return;
  }
  if (file.size === 0) {
    videoStatus.textContent = "That file is empty.";
    videoStatus.classList.add("error");
    return;
  }

  const controller = new AbortController();
  const state = { artifactId: null, uploadId: null, controller, cancelled: false };
  activeUpload = state;
  setVideoUploading(true);
  videoStatus.classList.remove("error");
  videoStatus.textContent = "Starting upload…";
  videoProgressWrap.hidden = false;
  videoProgressBar.value = 0;
  videoProgressText.textContent = `0% (0 B / ${formatBytes(file.size)})`;

  try {
    const titleVal = videoTitleInput.value.trim();
    const descVal = videoDescInput.value.trim();
    const created = await api("/api/artifacts/video", {
      method: "POST",
      body: {
        filename: file.name,
        contentType: inferVideoType(file),
        size: file.size,
        ...(titleVal ? { title: titleVal } : {}),
        ...(descVal ? { description: descVal } : {}),
      },
      signal: controller.signal,
    });
    if (state.cancelled) {
      const orphanBase = `/api/artifacts/${encodeURIComponent(created.artifact.id)}`;
      await api(`${orphanBase}/uploads/${encodeURIComponent(created.upload.id)}`, { method: "DELETE" }).catch(() => {});
      await api(orphanBase, { method: "DELETE" }).catch(() => {});
      return;
    }

    state.artifactId = created.artifact.id;
    state.uploadId = created.upload.id;
    const artBase = `/api/artifacts/${encodeURIComponent(created.artifact.id)}`;
    const chunkBytes = created.upload.chunkBytes || 8 * 1024 * 1024;
    let offset = created.upload.offset || 0;
    let retries = 0;

    videoStatus.textContent = "Uploading…";

    while (offset < file.size) {
      if (state.cancelled) return;
      const end = Math.min(offset + chunkBytes, file.size);
      const chunk = file.slice(offset, end);
      try {
        const { data } = await apiResponse(
          `${artBase}/uploads/${encodeURIComponent(state.uploadId)}?offset=${offset}`,
          {
            method: "PUT",
            body: chunk,
            headers: { "Content-Type": "application/octet-stream" },
            signal: controller.signal,
          },
        );
        retries = 0;
        if (data.done) {
          offset = file.size;
        } else {
          offset = data.upload.offset;
        }
        const pct = Math.min(100, Math.round((offset / file.size) * 100));
        videoProgressBar.value = pct;
        videoProgressText.textContent = `${pct}% (${formatBytes(offset)} / ${formatBytes(file.size)})`;
        if (data.done) {
          activeUpload = null;
          videoStatus.textContent = "Opening video review…";
          location.href = `/a/${encodeURIComponent(created.artifact.id)}`;
          return;
        }
      } catch (err) {
        if (state.cancelled || err?.name === "AbortError" || err?.code === SESSION_EXPIRED) return;
        const retryable = err?.status === undefined || err.status === 0 || err.status >= 500 || err.code === "offset_mismatch" || err.code === "busy";
        if (!retryable || retries >= 5) throw err;
        retries++;
        videoStatus.textContent = `Connection interrupted — resuming (attempt ${retries}/5)…`;
        await new Promise((r) => setTimeout(r, Math.min(500 * retries, 3000)));
        if (state.cancelled) return;
        try {
          const check = await queryServerOffset(artBase, state.uploadId, controller.signal);
          if (check.signedOut) return;
          if (check.offset !== null) offset = check.offset;
        } catch (headErr) {
          if (state.cancelled || headErr?.name === "AbortError") return;
          // Network still unreachable: let the next loop attempt retry until the retry cap is hit.
        }
      }
    }
  } catch (err) {
    if (state.cancelled || err?.name === "AbortError" || err?.code === SESSION_EXPIRED) return;
    videoStatus.textContent = err?.message || "Upload failed.";
    videoStatus.classList.add("error");
    if (state.artifactId && state.uploadId) {
      const artBase = `/api/artifacts/${encodeURIComponent(state.artifactId)}`;
      await api(`${artBase}/uploads/${encodeURIComponent(state.uploadId)}`, { method: "DELETE" }).catch(() => {});
      await api(artBase, { method: "DELETE" }).catch(() => {});
    }
    activeUpload = null;
    setVideoUploading(false);
  }
});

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
