// The viewer shell: the bar above an untrusted page and the page's view link. The page runs on the
// content origin in a sandboxed iframe (sandbox list filled in by the server), so the shell is the
// only code here that acts as the viewer. Display only: the level, the grants and the versions are
// the API's answer; the API decides every change. Each open view follows the artifact's event stream:
// a new version reloads a view that shows the current one, and db news and a revoke go into the page.
import { SESSION_EXPIRED, api, apiResponse, signInAgainLink, whenSignedOut } from "./api.js";
import { DECLINE_COOLDOWN_MS, GATED_CAPABILITIES, SENSOR_CAPABILITIES, startBridge } from "./bridge.js";
import { folderIcon, mountMoveDialog } from "./collections-ui.js";
import { mountComments } from "./comments.js";
import { isTabId, newTabId } from "./tabid.js";
import { fullTime, shortDate } from "./format.js";
import { mountPicker } from "./picker.js";

// A view link is renewed a minute before it expires, or halfway through a lifetime shorter than
// two minutes, and never more often than twice a second.
const REFRESH_LEAD_MS = 60_000;
const SHORT_LIFETIME_MS = 120_000;
const MIN_REFRESH_MS = 500;
const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout fires at once for anything longer
// How often an open page checks that its view link still stands, so a removed share ends promptly.
const ACCESS_CHECK_MS = 15_000;
// A stream the server or the gateway refused (a 502 while Folio restarts, say) is reopened after a
// wait that doubles from one second to a minute, and starts over once a stream opens.
const STREAM_RETRY_MIN_MS = 1_000;
const STREAM_RETRY_MAX_MS = 60_000;

const $ = (id) => document.getElementById(id);
const frame = $("folio-frame");
const title = $("folio-title");
const versionPicker = $("folio-version");
const collectionButton = $("folio-collection");
const collectionLink = $("folio-collection-link");
const pinButton = $("folio-pin");
const reloadButton = $("folio-reload");
const permissionsButton = $("folio-permissions");
const dictationBar = $("folio-dictation-bar");
const dictationLabel = $("folio-dictation-label");
const dictationStopButton = $("folio-dictation-stop");
const sensorBar = $("folio-sensor-bar");
const sensorLabel = $("folio-sensor-label");
const sensorStopButton = $("folio-sensor-stop");
const shareButton = $("folio-share");
const exportMenu = $("folio-export");
const status = $("folio-status");
const permissionsDialog = $("folio-permissions-dialog");
const permissionsList = $("folio-permissions-list");
const permissionsEmpty = $("folio-permissions-empty");
const permissionsStatus = $("folio-permissions-status");
const shareDialog = $("folio-share-dialog");
const shareCollectionNote = $("folio-share-collection-note");
const grantList = $("folio-grants");
const shareEmpty = $("folio-share-empty");
const shareStatus = $("folio-share-status");
const grantKind = $("folio-grant-kind");
const grantName = $("folio-grant-name");
const grantLevel = $("folio-grant-level");
const linkBar = $("folio-link-bar");
const linkHost = $("folio-link-host");
const linkUrl = $("folio-link-url");
const linkOpen = $("folio-link-open");
const linkDismiss = $("folio-link-dismiss");

// Null for a path that is not valid percent-encoding: no artifact can have that id.
const id = (() => {
  try {
    return decodeURIComponent(location.pathname.slice("/a/".length));
  } catch {
    return null;
  }
})();
const base = `/api/artifacts/${encodeURIComponent(id ?? "")}`;

// This browser tab's id, made once and kept in the shell's own sessionStorage (so a reload of the shell
// and every reload of the page keep it, and a new tab has another): the page's sessionStorage is the
// one the server holds for it. A kept value that is not a tab id is replaced. Where sessionStorage is
// unavailable the id lasts as long as this document.
const tabId = (() => {
  const KEY = "folio-tab";
  try {
    const known = sessionStorage.getItem(KEY);
    if (isTabId(known)) return known;
  } catch {
    // none kept: a new id below, not saved
  }
  const made = newTabId();
  try {
    sessionStorage.setItem(KEY, made);
  } catch {
    // the id is used for this document only
  }
  return made;
})();

let info = null; // GET /api/artifacts/:id
let view = null; // the newest view link: {src, version, expiresAt}
let wanted; // the version the viewer chose; undefined until the first link names the current one
let refreshTimer = 0;
let mintCount = 0;
let mintsInFlight = 0;
let remintedSinceGood = false; // one fresh link per failing load, so a broken link cannot loop
let shownEpoch = null; // the access epoch of the link the frame loaded
let frameLink = null; // the view link the frame was last pointed at: the only one its page may bridge from
let accessTimer = 0;
let closed = false; // signed out or access lost: nothing below may bring the page back
let offeredLink = null; // the outside link the bar is showing: {href, shownAt}
let stream = null; // the open view's event stream: {source, version}
let streamRetryMs = STREAM_RETRY_MIN_MS;
let streamRetryTimer = 0;
let followedBefore = false; // a stream has been opened in this view before (for any version)
let following = true; // the view shows the current version, not one the viewer picked from the list
let comments = null; // the Comments button and panel (comments.js), once the artifact's info is read
// Versions this view's page made itself by a files publish: it is already running them, so their
// news does not reload it.
const publishedHere = new Set();

let exportVersion = null; // the version Export links target (tracks frameLink + inline publishes)

function publishedByThisView(n) {
  publishedHere.add(n);
  exportVersion = n;
  if (info) renderExport(n);
}

function showStatus(text) {
  status.textContent = text;
  status.hidden = text === "";
}

function showMessage(heading, text, action = null) {
  $("folio-message-title").textContent = heading;
  $("folio-message-text").textContent = text;
  $("folio-message-action").replaceChildren(...(action ? [action] : []));
  $("folio-message").hidden = false;
  frame.hidden = true;
}

// Ends the view: the page is unloaded and no timer brings it back.
function closeView(heading, text, action) {
  closed = true;
  comments?.withdraw();
  unfollow();
  withdrawLink();
  bridge.end();
  if (permissionsDialog.open) permissionsDialog.close();
  moveDialog.close();
  permissionsButton.hidden = true;
  clearTimeout(refreshTimer);
  clearInterval(accessTimer);
  frameLink = null;
  if (frame.hasAttribute("src")) frame.setAttribute("src", "about:blank");
  reloadButton.disabled = true;
  showStatus("");
  showMessage(heading, text, action);
}

whenSignedOut(() => {
  if (closed) return;
  title.textContent = "TraceFolio";
  closeView("Your sign-in expired", "Sign in again to keep going.", signInAgainLink());
});

// ---- view links ----

// Mints a link for the wanted version and schedules its renewal. The lifetime is measured against
// the server's clock (its Date header), so a viewer whose clock is off still renews on time. Null
// when a newer mint has started meanwhile: only the newest becomes the view link.
async function mint() {
  const qs = wanted === undefined ? "" : `?v=${encodeURIComponent(wanted)}`;
  const ticket = ++mintCount;
  mintsInFlight++;
  let data, res;
  try {
    ({ data, res } = await apiResponse(`${base}/view-token${qs}`, { method: "POST" }));
  } finally {
    mintsInFlight--;
  }
  if (ticket !== mintCount) return null;
  // The page asks the server for its storage by the tab id in its address, and receives the viewer's theme.
  const theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  data.src = `${data.src}?tab=${encodeURIComponent(tabId)}&theme=${theme}`;
  view = data;
  wanted = data.version; // "current" becomes a fixed version, so a renewal never jumps to a newer one
  const serverNow = Date.parse(res.headers.get("date") ?? "") || Date.now();
  const lifetime = Date.parse(data.expiresAt) - serverNow;
  const delay = lifetime < SHORT_LIFETIME_MS ? lifetime / 2 : lifetime - REFRESH_LEAD_MS;
  clearTimeout(refreshTimer);
  // The renewed link waits for the next load; the page the viewer is using is left alone.
  refreshTimer = setTimeout(renew, Math.min(Math.max(delay, MIN_REFRESH_MS), MAX_TIMER_MS));
  return data;
}

// A link that could not be made because the viewer has lost access ends the view.
function linkFailed(err) {
  if (closed || err.code === SESSION_EXPIRED) return;
  if (err.status === 404) notFound();
  else showStatus(`Could not renew the view link: ${err.message}`);
}

// The page now in the frame saves its storage before the frame moves on (the bridge waits at most a
// second for it), so the next document's snapshot has everything the page wrote. Every move also waits
// for a read of the artifact's info after an access change that is still on its way (accessRead). A move
// made after another one has started is dropped: the newer one is what the viewer asked for.
let moves = 0;
let accessRead = null; // the info read again after an access change, while it is on its way
async function moveFrame(pick) {
  const mine = ++moves;
  // Cut any active microphone or sensor capture immediately before waiting on flush/navigation.
  bridge.cancelDictation();
  bridge.cancelSensors();
  await bridge.flush();
  await accessRead;
  if (closed || mine !== moves) return;
  bridge.end();
  const link = pick();
  frameLink = link;
  frame.setAttribute("src", link.src);
}

function load(link) {
  // A link of another access epoch: who may see what changed, so what this viewer may do with comments may
  // have too. The artifact's info is read (and the comments told) before the frame moves, this move or any
  // made while the read is on its way, so no next document is sent threads its viewer may no longer read.
  if (shownEpoch !== null && link.epoch !== shownEpoch) {
    const read = accessChanged();
    accessRead = read;
    void read.finally(() => {
      if (accessRead === read) accessRead = null;
    });
  }
  shownEpoch = link.epoch;
  exportVersion = link.version;
  versionPicker.value = String(link.version);
  renderExport(link.version);
  follow(link.version);
  void moveFrame(() => link);
}

// Reads the artifact's info again after its access changed, for the comments to follow it (their button,
// panel and pins go with openComments). A failure is left to the checks that report it (a 404 closes the
// view as the link's own refusal does).
async function accessChanged() {
  try {
    const fresh = await api(base);
    if (!closed) {
      info.collection = fresh.collection;
      info.canMove = fresh.canMove;
      info.canRemoveFromCollection = fresh.canRemoveFromCollection;
      renderCollection();
      if (info.grants) renderShareCollectionNote();
      comments?.infoChanged(fresh);
    }
  } catch (err) {
    if (err.status !== 404 && err.code !== SESSION_EXPIRED) console.error("Folio: could not read the artifact's access again", err);
  }
}

// A renewal never competes with a mint already under way (a version switch or a recovery): that
// mint brings a fresh link and schedules the next renewal itself. The page is left alone unless its
// access changed, when its old link no longer loads anything.
function renew() {
  if (mintsInFlight > 0 || closed) return;
  mint().then((link) => {
    if (link && link.epoch !== shownEpoch) load(link);
  }).catch(linkFailed);
}

// Opens a version (undefined: the current one) in the frame.
async function show(version) {
  wanted = version;
  const link = await mint();
  if (link && !closed) load(link);
}

// Asks the content port whether the newest link still stands. It stops standing when the artifact's
// access changes: then a new link is asked for, which is refused to someone who lost access.
async function checkAccess() {
  if (closed || document.hidden || !view) return;
  let code;
  try {
    code = (await fetch(view.src, { method: "HEAD", cache: "no-store", credentials: "omit" })).status;
  } catch {
    return; // the content port is unreachable; the next check tries again
  }
  if (code === 401) renew();
  else if (code === 404) notFound();
}

document.addEventListener("visibilitychange", checkAccess);
window.addEventListener("storage", (event) => {
  if (event.key !== "folio-theme") return;
  const theme = event.newValue === "light" ? "light" : "dark";
  bridge.pushToPage("theme", { theme });
});

// ---- export (plain download links for the version on screen; the server does the work) ----

function renderExport(version) {
  const artType = info?.artifact?.type ?? null;
  const hasDb = Boolean(info?.capabilities?.db);
  const tabular = artType === "spreadsheet" || artType === "dashboard" || hasDb;
  const structured = artType === "docs" || artType === "slides" || artType === "design" || artType === "design-system" || tabular;
  for (const link of exportMenu.querySelectorAll("a[data-format]")) {
    const fmt = link.dataset.format;
    link.href = `${base}/export?format=${fmt}&v=${version}`;
    if (fmt === "pptx") link.hidden = artType !== "slides";
    else if (fmt === "xlsx" || fmt === "csv") link.hidden = !tabular;
    else if (fmt === "css") link.hidden = artType !== "design-system";
    else if (fmt === "json") link.hidden = !structured;
    else if (fmt === "docx") link.hidden = artType === "video";
  }
  exportMenu.hidden = false;
}

// A link starts its download and the menu folds away; so does a click anywhere else.
exportMenu.addEventListener("click", (event) => {
  if (event.target.closest("a")) exportMenu.open = false;
});
document.addEventListener("click", (event) => {
  if (!exportMenu.contains(event.target)) exportMenu.open = false;
});

// The page's own HTTP status is invisible to the shell (another origin, and an iframe fires no
// error event for an HTTP failure), but the content port answers a HEAD of the same link. A 401
// means the link expired or is not valid: mint once, retry.
async function checkLoad() {
  const src = frame.getAttribute("src");
  if (!src || src === "about:blank" || closed) return;
  let code;
  try {
    code = (await fetch(src, { method: "HEAD", cache: "no-store", credentials: "omit" })).status;
  } catch {
    return; // the content port is unreachable; the frame shows the browser's own error
  }
  if (frame.getAttribute("src") !== src) return; // something newer is loading
  if (code !== 401) {
    remintedSinceGood = false;
    return;
  }
  if (remintedSinceGood) {
    showStatus("This page's view link keeps failing. Reload the browser tab to try again.");
    return;
  }
  remintedSinceGood = true;
  try {
    await show(wanted);
  } catch (err) {
    linkFailed(err);
  }
}

frame.addEventListener("load", checkLoad);

// ---- permissions dialog ----

function permissionMeta(entry) {
  const d = entry.detail;
  if (entry.capability === "sample") {
    if (!d?.configured) return "No default model configured (Settings → Models)";
    if (d.remote) return `${d.model} via ${d.provider} (remote — prompts leave this machine)`;
    if (d.anyRemote) return `${d.model} via ${d.provider} (local default; other tiers remote)`;
    return `${d.model} via ${d.provider} (local)`;
  }
  if (entry.capability === "tts") {
    if (!d?.configured) return "No speech model configured (Settings → Models)";
    if (d.remote) return `${d.model} via ${d.provider} (remote — text leaves this machine)`;
    return `${d.model} via ${d.provider} (local)`;
  }
  if (entry.capability === "dictation") {
    if (!d?.configured) return "No transcription model configured (Settings → Models)";
    if (d.remote) return `${d.model} via ${d.provider} (remote — audio leaves this machine)`;
    return `${d.model} via ${d.provider} (local)`;
  }
  if (entry.capability === "camera") return "Local browser camera";
  if (entry.capability === "screen") return "Local browser screen/window capture";
  if (entry.capability === "location") return "Local browser geolocation";
  if (entry.capability === "motion") return "Local device motion & orientation sensors";
  if (entry.capability === "files") {
    const target = d?.root ? (d.path ? `${d.root}/${d.path}` : d.root) : "(none)";
    if (!d?.configured) return `Folder alias "${target}" not configured (FOLIO_FILES_ROOTS)`;
    return `Read-only folder "${target}"`;
  }
  if (entry.capability === "mcp") {
    const list = Array.isArray(d?.servers) ? d.servers : [];
    const summary = list.map((s) => `${s.name} (${s.tools.join(", ")})`).join("; ");
    if (!d?.configured) return summary ? `${summary} — not configured (FOLIO_MCP_SERVERS)` : "No MCP server configured";
    return d.anyRemote ? `${summary} (includes remote server)` : summary;
  }
  return "";
}

function renderPermissionRow(entry) {
  const li = document.createElement("li");
  li.className = "perm-row";
  const infoBox = document.createElement("div");
  infoBox.className = "perm-info";
  const name = document.createElement("span");
  name.className = "perm-name";
  name.textContent = entry.capability === "sample"
    ? "AI model access (sample)"
    : entry.capability === "tts"
      ? "Text-to-speech (tts)"
      : entry.capability === "dictation"
        ? "Dictation & microphone (dictation)"
        : entry.capability === "camera"
          ? "Camera (camera)"
          : entry.capability === "screen"
            ? "Screen capture (screen)"
            : entry.capability === "location"
              ? "Location (location)"
              : entry.capability === "motion"
                ? "Motion & orientation (motion)"
                : entry.capability === "files"
                  ? "Read-only folder access (files)"
                  : entry.capability === "mcp"
                    ? "MCP tool broker (mcp)"
                    : entry.capability;
  const meta = document.createElement("span");
  meta.className = "perm-meta";
  meta.textContent = permissionMeta(entry);
  infoBox.append(name, meta);

  const actions = document.createElement("div");
  actions.className = "perm-actions";
  for (const [state, label] of [["granted", "Allow"], ["prompt", "Ask"], ["denied", "Deny"]]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "button small";
    btn.textContent = label;
    btn.setAttribute("aria-pressed", String(entry.state === state));
    btn.addEventListener("click", () => updatePermission(entry.capability, state));
    actions.append(btn);
  }
  li.append(infoBox, actions);
  return li;
}

async function refreshPermissionsDialog() {
  if (!frameLink) return;
  permissionsStatus.textContent = "";
  permissionsStatus.classList.remove("error");
  try {
    const { permissions } = await api(`${base}/permissions?v=${frameLink.version}`);
    permissionsEmpty.hidden = permissions.length > 0;
    permissionsList.replaceChildren(...permissions.map(renderPermissionRow));
  } catch (err) {
    permissionsStatus.textContent = err.message;
    permissionsStatus.classList.add("error");
  }
}

async function updatePermission(cap, state) {
  permissionsStatus.textContent = "Saving…";
  permissionsStatus.classList.remove("error");
  try {
    await api(`${base}/permissions/${encodeURIComponent(cap)}`, { method: "PUT", body: { state } });
    bridge.onConsentEvent({ capability: cap, state });
    await refreshPermissionsDialog();
    permissionsStatus.textContent = "Saved";
  } catch (err) {
    permissionsStatus.textContent = err.message;
    permissionsStatus.classList.add("error");
  }
}

async function openPermissionsDialog() {
  await refreshPermissionsDialog();
  if (!permissionsDialog.open) permissionsDialog.showModal();
  return new Promise((resolve) => {
    permissionsDialog.addEventListener("close", () => resolve(), { once: true });
  });
}

permissionsButton.addEventListener("click", () => void openPermissionsDialog());
$("folio-permissions-close").addEventListener("click", () => permissionsDialog.close());

// The page's capabilities: its calls go through the shell, which alone acts as the viewer.
const bridge = startBridge(frame, base, () => frameLink, {
  onPublished: publishedByThisView,
  onMoveToLive: moveToLive,
  declineCooldownMs: DECLINE_COOLDOWN_MS,
  onComments: (method, args) => comments?.fromPage(method, args),
  onInit: (init) => {
    const hasGated = GATED_CAPABILITIES.some((c) => init.serve.includes(c));
    permissionsButton.hidden = !hasGated;
    if (!hasGated && permissionsDialog.open) permissionsDialog.close();
    else if (hasGated && permissionsDialog.open) void refreshPermissionsDialog();
  },
  onManagePermissions: () => openPermissionsDialog(),
  onConsentChanged: () => {
    if (permissionsDialog.open) void refreshPermissionsDialog();
  },
  onDictationState: (state) => {
    if (state === "recording") {
      dictationBar.hidden = false;
      dictationBar.classList.remove("transcribing");
      dictationLabel.textContent = "Listening…";
      dictationStopButton.disabled = false;
    } else if (state === "transcribing") {
      dictationBar.hidden = false;
      dictationBar.classList.add("transcribing");
      dictationLabel.textContent = "Transcribing…";
      dictationStopButton.disabled = true;
    } else {
      dictationBar.hidden = true;
      dictationBar.classList.remove("transcribing");
      dictationStopButton.disabled = false;
    }
  },
  onSensorsChanged: (activeLabels) => {
    if (activeLabels.length === 0) {
      sensorBar.hidden = true;
    } else {
      sensorLabel.textContent = `${activeLabels.join(" · ")} active`;
      sensorBar.hidden = false;
    }
  },
});

dictationStopButton.addEventListener("click", () => {
  bridge.stopDictation();
});

sensorStopButton.addEventListener("click", () => {
  bridge.stopSensors();
});

window.addEventListener("pagehide", () => {
  bridge.end();
});

// ---- live updates ----

// One stream per open view, opened for the version in the frame: its db news is what the rules in force
// (the current version's) let this viewer read, and the bridge hands it only to a document of that
// version. A view moving to another version gets a new stream.
// `reopened`: the view had a stream for this version that failed, so even its first open follows a gap.
function follow(version, reopened = false) {
  if (closed || stream?.version === version) return;
  const moved = followedBefore; // this stream replaces one for another version
  followedBefore = true;
  unfollow();
  const source = new EventSource(`${base}/events?v=${encodeURIComponent(version)}`);
  stream = { source, version };
  source.addEventListener("version", (event) => newVersion(JSON.parse(event.data).n));
  source.addEventListener("db", (event) => bridge.push("db", JSON.parse(event.data), version));
  source.addEventListener("asset", (event) => bridge.pushToPage("asset", JSON.parse(event.data)));
  // Comments, and a model's answer as it arrives, are the shell's alone: the page never hears these.
  source.addEventListener("comments", (event) => comments?.event(JSON.parse(event.data)));
  source.addEventListener("comment-text", (event) => comments?.text(JSON.parse(event.data)));
  source.addEventListener("consent", (event) => {
    const info = JSON.parse(event.data);
    bridge.onConsentEvent(info);
    if (permissionsDialog.open) void refreshPermissionsDialog();
  });
  // The page hears it at once; the shell's access check (checkAccess) takes the frame down.
  source.addEventListener("revoked", () => {
    bridge.push("revoked", null, version);
    unfollow();
  });
  // Every open after the first (the browser's own reconnect, or the shell's retry) follows a gap in which
  // news may have been missed (Folio or the gateway restarting, a dropped connection). A view that moved
  // to this version may have missed comment news while it had no stream, so it reads its comments again.
  let opens = reopened ? 1 : 0;
  source.addEventListener("open", () => {
    streamRetryMs = STREAM_RETRY_MIN_MS;
    if (opens++ > 0) catchUp(version);
    else if (moved) comments?.resync();
  });
  // The browser retries a dropped connection itself, but gives up for good on a response that is not
  // a stream. Then the shell retries, and asks whether the view still stands: a viewer who lost
  // access gets the view closed (which ends the retries) instead of a stream.
  source.addEventListener("error", () => {
    if (source.readyState !== EventSource.CLOSED || stream?.source !== source) return;
    stream = null;
    streamRetryTimer = setTimeout(() => {
      if (frameLink) follow(frameLink.version, frameLink.version === version);
    }, streamRetryMs);
    streamRetryMs = Math.min(streamRetryMs * 2, STREAM_RETRY_MAX_MS);
    checkAccess();
  });
}

// After a gap in the stream: the version is checked as news of one would be, and the page re-reads its
// live data (a listener whose data did not change tells its page nothing).
function catchUp(version) {
  bridge.push("resync", null, version);
  comments?.resync();
  newVersion();
}

function unfollow() {
  clearTimeout(streamRetryTimer);
  stream?.source.close();
  stream = null;
}

// The list learns of the new version. A view on the current version moves to it, unless this view
// made it itself; a view the viewer pinned to an older version stays where it is. With none `heard`
// (after a gap in the stream), the new version is whichever is current now.
async function newVersion(heard) {
  let fresh;
  try {
    fresh = await api(base);
    await bridge.settled(); // a files publish from this page that made n says so when its answer comes
  } catch (err) {
    if (err.status === 404 || err.code === SESSION_EXPIRED) return; // shown by their own checks
    console.error("Folio: could not read the new version", err);
    showStatus(`Could not load ${heard === undefined ? "the latest version" : `v${heard}`}: ${err.message}`);
    return;
  }
  if (closed) return;
  const n = heard ?? fresh.artifact.currentVersion;
  info.artifact = fresh.artifact;
  info.versions = fresh.versions;
  info.capabilities = fresh.capabilities;
  comments?.infoChanged(fresh);
  renderTitle();
  renderVersions();
  const shownVersion = publishedHere.has(n) ? n : (exportVersion ?? frameLink?.version ?? wanted);
  if (shownVersion !== undefined && shownVersion !== null) renderExport(shownVersion);
  versionPicker.value = String(shownVersion ?? frameLink?.version ?? wanted);
  if (!fresh.capabilities?.dictation) {
    bridge.cancelDictation({ code: "unavailable", message: "the current version of this page no longer declares dictation" });
  }
  if (!fresh.capabilities?.mcp) {
    bridge.cancelMcp();
  }
  for (const cap of SENSOR_CAPABILITIES) {
    if (!fresh.capabilities?.[cap]) {
      bridge.cancelSensor(cap, { code: "unavailable", message: `the current version of this page no longer declares ${cap}` });
    }
  }
  if (permissionsDialog.open) void refreshPermissionsDialog();
  // `wanted === n`: the view is already showing n, or on its way to it (the news and the page's own
  // publish both ask for the move).
  if (!following || publishedHere.has(n) || n !== info.artifact.currentVersion || wanted === n) return;
  remintedSinceGood = false;
  show(n).then(() => showInAddress(n), linkFailed);
}

// After the page's own html publish, or one that conflicted, its view moves to the live version, n,
// even from a version the viewer had picked.
function moveToLive(n) {
  if (closed) return;
  following = true;
  newVersion(n);
}

// ---- links the page hands over ----

// A page cannot open a link itself: in its sandbox the new tab would inherit the sandbox, and in the
// frame the link would be blocked. So it asks the shell, and only the frame's own messages are heard,
// only for http(s). The browser's activation can't tell whose click it was (a click on this toolbar
// counts, and a page can take the focus whenever it likes), so a link that leaves Folio opens only
// from a click on Open in the shell's own bar, showing the address that will open.
const OPEN_NEW_TAB = "noopener,noreferrer";
const LINK_ARM_MS = 400; // a click already on its way when the bar appears must not land on Open
const FOLIO_PAGE = /^\/a\/[0-9A-Za-z]{22}$/; // an artifact id; nothing else in the address can carry data

function isFolioPage(url) {
  return url.origin === location.origin && FOLIO_PAGE.test(url.pathname) && url.search === "" && url.hash === "" &&
    url.username === "" && url.password === "";
}

// The first link stays until the viewer answers, so a page cannot change it under the click.
function offerLink(url) {
  if (offeredLink !== null || closed) return;
  offeredLink = { href: url.href, shownAt: performance.now() };
  linkHost.textContent = url.host; // what the parser says, so user@ tricks and look-alikes (as xn--) show plainly
  linkUrl.textContent = url.href;
  linkBar.hidden = false;
  linkBar.focus({ preventScroll: true }); // the next Tab reaches Open; Enter alone does nothing
}

function withdrawLink() {
  offeredLink = null;
  linkBar.hidden = true;
}

function answerLink() {
  withdrawLink();
  frame.focus({ preventScroll: true });
}

linkOpen.addEventListener("click", (event) => {
  if (offeredLink === null || event.timeStamp - offeredLink.shownAt < LINK_ARM_MS) return;
  const { href } = offeredLink;
  answerLink();
  window.open(href, "_blank", OPEN_NEW_TAB);
});

linkDismiss.addEventListener("click", answerLink);

window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || event.data?.type !== "folio:open" || typeof event.data.url !== "string") return;
  let url;
  try {
    url = new URL(event.data.url);
  } catch {
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  // A click in the frame counts for its parent too. Checked here as well as by the browser's popup
  // blocker, which a browser can have switched off.
  if (navigator.userActivation && !navigator.userActivation.isActive) return;
  if (!isFolioPage(url)) {
    offerLink(url);
    return;
  }
  // A link to another Folio page carries nothing out, so it opens at once, for input that went to the frame.
  if (document.activeElement === frame) window.open(`${location.origin}${url.pathname}`, "_blank", OPEN_NEW_TAB);
});

reloadButton.addEventListener("click", () => {
  if (closed) return;
  remintedSinceGood = false;
  showStatus("");
  void moveFrame(() => view); // the newest link when the page has saved
});

// ---- versions ----

function renderVersions() {
  versionPicker.replaceChildren(
    ...info.versions.map((v) => {
      const option = document.createElement("option");
      option.value = String(v.n);
      const parts = [v.n === info.artifact.currentVersion ? `v${v.n} (current)` : `v${v.n}`];
      if (v.label) parts.push(v.label);
      parts.push(shortDate(v.createdAt));
      option.title = `${fullTime(v.createdAt)} by ${v.author}`;
      option.textContent = parts.join(" · ");
      return option;
    }),
  );
  versionPicker.disabled = info.versions.length < 2;
}

// The address names a version only when it is not the current one, so a reload follows the current one.
function showInAddress(n) {
  const url = new URL(location.href);
  if (n === info.artifact.currentVersion) url.searchParams.delete("v");
  else url.searchParams.set("v", String(n));
  history.replaceState(null, "", url);
}

versionPicker.addEventListener("change", async () => {
  const n = Number(versionPicker.value);
  remintedSinceGood = false;
  // Decided before the link is asked for, so news of a newer version meanwhile cannot undo the pick.
  const wasFollowing = following;
  following = n === info.artifact.currentVersion;
  try {
    await show(n);
    showInAddress(n);
    showStatus("");
  } catch (err) {
    following = wasFollowing;
    showStatus(`Could not open v${n}: ${err.message}`);
  }
});

// ---- collection ----

const moveDialog = mountMoveDialog($("folio-move-dialog"), {
  onMoved: (_artifactId, col) => {
    if (!info) return;
    info.collection = col ? { ...col, url: `/c/${encodeURIComponent(col.id)}`, shared: false } : null;
    renderCollection();
    if (info.grants) {
      void api(base).then((fresh) => {
        if (closed || !info) return;
        info.collection = fresh.collection;
        renderCollection();
        renderShareCollectionNote();
      }).catch(() => {});
    }
    renew();
  },
});

function renderCollection() {
  if (!info) return;
  if (info.canMove) {
    collectionLink.hidden = true;
    collectionButton.hidden = false;
    collectionButton.replaceChildren(
      folderIcon("ic ic-sm"),
      document.createTextNode(info.collection ? info.collection.title : "Add to collection"),
    );
    collectionButton.title = info.collection ? `In collection “${info.collection.title}” — click to move` : "Add to a collection";
  } else if (info.collection) {
    collectionButton.hidden = true;
    collectionLink.hidden = false;
    collectionLink.href = `/c/${encodeURIComponent(info.collection.id)}`;
    collectionLink.replaceChildren(folderIcon("ic ic-sm"), document.createTextNode(info.collection.title));
    collectionLink.title = `Open collection “${info.collection.title}”`;
  } else {
    collectionButton.hidden = true;
    collectionLink.hidden = true;
  }
}

collectionButton.addEventListener("click", () => {
  if (!info || !info.canMove) return;
  moveDialog.open({
    artifactId: info.artifact.id,
    title: info.artifact.title,
    currentCollectionId: info.collection?.id ?? null,
    canMove: info.canMove,
    canRemoveFromCollection: info.canRemoveFromCollection,
  });
});

function renderShareCollectionNote() {
  if (!info?.collection) {
    shareCollectionNote.hidden = true;
    shareCollectionNote.replaceChildren();
    return;
  }
  shareCollectionNote.hidden = false;
  const link = document.createElement("a");
  link.href = `/c/${encodeURIComponent(info.collection.id)}`;
  link.textContent = info.collection.title;
  shareCollectionNote.replaceChildren(
    "In collection ",
    link,
    info.collection.shared
      ? " — people shared on that collection also inherit access here."
      : " — share the collection to share every artifact inside it.",
  );
}

// ---- pin ----

function renderPin() {
  pinButton.setAttribute("aria-pressed", String(info.pinned));
  pinButton.textContent = info.pinned ? "Pinned" : "Pin";
}

pinButton.addEventListener("click", async () => {
  pinButton.disabled = true;
  try {
    info.pinned = (await api(`${base}/pin`, { method: info.pinned ? "DELETE" : "POST" })).pinned;
    renderPin();
  } catch (err) {
    showStatus(`Could not change the pin: ${err.message}`);
  } finally {
    pinButton.disabled = false;
  }
});

// ---- share (owner only: the API sends grants to the owner and nobody else) ----

function principalLabel(principal) {
  if (principal === "everyone") return "Everyone";
  const [kind, name] = principal.split(":");
  return kind === "group" ? `${name} (group)` : name;
}

function fillLevels(select) {
  select.replaceChildren(
    ...info.grantLevels.map((level) => {
      const option = document.createElement("option");
      option.value = level;
      option.textContent = level;
      return option;
    }),
  );
}

function levelSelect(value, label) {
  const select = document.createElement("select");
  select.className = "field";
  select.setAttribute("aria-label", label);
  fillLevels(select);
  select.value = value;
  return select;
}

function grantRow(grant, index) {
  const li = document.createElement("li");
  li.className = "grant";
  const name = document.createElement("span");
  name.className = "grant-name";
  name.textContent = principalLabel(grant.principal);
  const level = levelSelect(grant.level, `Access for ${name.textContent}`);
  level.addEventListener("change", () =>
    saveGrants(info.grants.map((g, i) => (i === index ? { principal: g.principal, level: level.value } : g))));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "button";
  remove.textContent = "Remove";
  remove.addEventListener("click", () => saveGrants(info.grants.filter((_, i) => i !== index)));
  li.append(name, level, remove);
  return li;
}

function renderGrants() {
  renderShareCollectionNote();
  grantList.replaceChildren(...info.grants.map(grantRow));
  shareEmpty.hidden = info.grants.length > 0;
}

async function saveGrants(grants) {
  shareStatus.textContent = "Saving…";
  shareStatus.classList.remove("error");
  try {
    info.grants = (await api(`${base}/grants`, { method: "PUT", body: { grants } })).grants;
    shareStatus.textContent = "Saved";
    renderGrants();
    renew(); // the change ended the links already out, this page's included
    return true;
  } catch (err) {
    shareStatus.textContent = err.message;
    shareStatus.classList.add("error");
    renderGrants(); // back to what the server holds
    return false;
  }
}

function setUpShare() {
  shareButton.hidden = false;
  fillLevels(grantLevel);
  renderGrants();
  shareButton.addEventListener("click", () => {
    shareStatus.textContent = "";
    shareDialog.showModal();
  });
  $("folio-share-close").addEventListener("click", () => shareDialog.close());
  grantKind.addEventListener("change", () => {
    grantName.hidden = grantKind.value === "everyone";
  });
  $("folio-grant-add").addEventListener("click", async () => {
    const kind = grantKind.value;
    const principal = kind === "everyone" ? "everyone" : `${kind}:${grantName.value.trim()}`;
    if (await saveGrants([...info.grants, { principal, level: grantLevel.value }])) grantName.value = "";
  });
}

// ---- start ----

function renderTitle() {
  document.title = `${info.artifact.title} · TraceFolio`;
  title.textContent = info.artifact.title;
  title.title = info.artifact.title;
}

function notFound() {
  title.textContent = "Not found";
  closeView("Not found", "This artifact does not exist, or you do not have access to it.");
}

async function start() {
  if (id === null) return notFound();
  try {
    info = await api(base);
  } catch (err) {
    if (err.code === SESSION_EXPIRED) return;
    if (err.status === 404) return notFound();
    title.textContent = "TraceFolio";
    showMessage("Could not open this artifact", err.message);
    return;
  }
  renderTitle();
  renderVersions();
  renderCollection();
  renderPin();
  pinButton.disabled = false;
  if (info.grants) setUpShare();
  comments = mountComments({
    base,
    pushToPage: bridge.pushToPage,
    versionOnScreen: () => frameLink?.version ?? null,
    latestVersion: () => info?.artifact?.currentVersion ?? null,
    showVersion: (n) => {
      if (closed || !info) return;
      following = n === info.artifact.currentVersion;
      remintedSinceGood = false;
      show(n).then(() => showInAddress(n), linkFailed);
    },
  });
  comments.infoChanged(info);
  const asked = new URLSearchParams(location.search).get("v");
  following = asked === null || Number(asked) === info.artifact.currentVersion;
  try {
    await show(asked ?? undefined);
    reloadButton.disabled = false;
    accessTimer = setInterval(checkAccess, ACCESS_CHECK_MS);
  } catch (err) {
    if (err.code === SESSION_EXPIRED) return;
    if (err.status === 404) return notFound();
    showMessage("Could not open this version", err.message);
  }
}

start();
// The model picker in the bar, shown when there is a model to pick (picker.js).
mountPicker($("folio-picker"));
