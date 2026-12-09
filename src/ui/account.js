// The account page: who I am, my password and sessions (built-in sign-in only), updates (admins only),
// and my agent tokens. Display only: what is shown, and which parts apply, is what /api/account and
// its routes return; the Updates section shows /api/updates's state as given.
// The password-again field is checked here only so a typo never reaches the server.
import { SESSION_EXPIRED, api, signInAgainLink, whenSignedOut } from "./api.js";
import { wireCopy } from "./dom.js";
import { fullTime, shortDate, timeAgo } from "./format.js";
import { mountNav } from "./nav.js";

const status = document.getElementById("folio-account-status");
const passwordForm = document.getElementById("folio-password-form");
const currentField = document.getElementById("folio-password-current");
const newField = document.getElementById("folio-password-new");
const confirmField = document.getElementById("folio-password-confirm");
const passwordError = document.getElementById("folio-password-error");
const passwordDone = document.getElementById("folio-password-done");
const sessionList = document.getElementById("folio-sessions");
const sessionsError = document.getElementById("folio-sessions-error");
const tokenList = document.getElementById("folio-tokens");
const tokenForm = document.getElementById("folio-token-add");
const tokenName = document.getElementById("folio-token-name");
const tokenError = document.getElementById("folio-token-error");
const tokenNew = document.getElementById("folio-token-new");
const tokenValue = document.getElementById("folio-token-value");
const accountPanes = document.getElementById("folio-account-panes");
const themeSection = document.getElementById("folio-theme-section");
const systemPanes = document.getElementById("folio-system-panes");
const tabAccount = document.getElementById("folio-tab-account");
const tabTheme = document.getElementById("folio-tab-theme");
const tabSystem = document.getElementById("folio-tab-system");
const navAccount = document.getElementById("folio-nav-account");
const navTheme = document.getElementById("folio-nav-theme");
const navSystem = document.getElementById("folio-nav-system");

let viewerIsAdmin = null; // null until /api/account answers

function markCurrent(el, on) {
  if (!el) return;
  if (on) el.setAttribute("aria-current", "page");
  else el.removeAttribute("aria-current");
}

function syncSettingsSection() {
  const hash = location.hash;
  const wantsSystem = hash === "#system" || hash === "#folio-updates";
  const section = hash === "#theme"
    ? "theme"
    : wantsSystem && viewerIsAdmin !== false
      ? "system"
      : "account";
  accountPanes.hidden = section !== "account";
  themeSection.hidden = section !== "theme";
  systemPanes.hidden = section !== "system";
  markCurrent(tabAccount, section === "account");
  markCurrent(tabTheme, section === "theme");
  markCurrent(tabSystem, section === "system");
  markCurrent(navAccount, section === "account");
  markCurrent(navTheme, section === "theme");
  markCurrent(navSystem, section === "system");
}

syncSettingsSection();
window.addEventListener("hashchange", syncSettingsSection);
for (const link of [tabAccount, navAccount]) {
  link?.addEventListener("click", (event) => {
    if (location.pathname === "/account" && location.hash !== "") {
      event.preventDefault();
      history.replaceState(null, "", "/account");
      syncSettingsSection();
    }
  });
}

wireCopy(document.getElementById("folio-token-copy"), tokenValue);

function show(el, message) {
  el.textContent = message;
  el.hidden = false;
}

function when(iso) {
  const time = document.createElement("time");
  time.dateTime = iso;
  time.title = fullTime(iso);
  time.textContent = timeAgo(iso);
  return time;
}

// One row of a list: its text parts, then an action button.
function row(parts, actionLabel, action) {
  const li = document.createElement("li");
  li.className = "row";
  const text = document.createElement("div");
  text.className = "row-text";
  text.append(...parts);
  li.append(text);
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button small plain danger";
    button.textContent = actionLabel;
    button.addEventListener("click", () => action(button));
    li.append(button);
  }
  return li;
}

function line(...parts) {
  const span = document.createElement("span");
  span.append(...parts);
  return span;
}

function muted(...parts) {
  const span = line(...parts);
  span.className = "muted";
  return span;
}

// ---- sessions ----

async function loadSessions() {
  const { sessions } = await api("/api/account/sessions");
  sessionList.replaceChildren(...sessions.map((s) => row(
    [line(s.agent || "Unknown browser", s.current ? " (this browser)" : ""), muted(s.address, " · signed in ", when(s.createdAt), " · last used ", when(s.lastUsedAt))],
    "End",
    s.current ? null : async (button) => {
      button.disabled = true;
      sessionsError.hidden = true;
      try {
        await api(`/api/account/sessions/${encodeURIComponent(s.id)}`, { method: "DELETE" });
        await loadSessions();
      } catch (err) {
        if (err.code !== SESSION_EXPIRED) show(sessionsError, err.message);
        button.disabled = false;
      }
    },
  )));
}

// ---- tokens ----

async function loadTokens() {
  const { tokens } = await api("/api/account/tokens");
  tokenList.replaceChildren(...tokens.map((t) => row(
    [Object.assign(line(t.name), { className: "mono" }), muted("made ", when(t.createdAt), " · ", t.lastUsedAt ? line("last used ", when(t.lastUsedAt)) : "never used")],
    "Revoke",
    async (button) => {
      button.disabled = true;
      tokenError.hidden = true;
      try {
        await api(`/api/account/tokens/${encodeURIComponent(t.name)}`, { method: "DELETE" });
        await loadTokens();
      } catch (err) {
        if (err.code !== SESSION_EXPIRED) show(tokenError, err.message);
        button.disabled = false;
      }
    },
  )));
  if (tokens.length === 0) tokenList.replaceChildren(row([muted("No tokens yet.")]));
}

tokenForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  tokenError.hidden = true;
  tokenNew.hidden = true;
  const submit = tokenForm.querySelector("button[type=submit]");
  submit.disabled = true;
  try {
    const { token } = await api("/api/account/tokens", { method: "POST", body: { name: tokenName.value } });
    tokenValue.value = token;
    tokenNew.hidden = false;
    tokenValue.select();
    tokenName.value = "";
    await loadTokens();
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) show(tokenError, err.message);
  } finally {
    submit.disabled = false;
  }
});

// ---- updates ----

const updates = {
  section: document.getElementById("folio-updates"),
  current: document.getElementById("folio-updates-current"),
  latest: document.getElementById("folio-updates-latest"),
  checked: document.getElementById("folio-updates-checked"),
  state: document.getElementById("folio-updates-state"),
  notes: document.getElementById("folio-updates-notes"),
  check: document.getElementById("folio-updates-check"),
  apply: document.getElementById("folio-updates-apply"),
  confirm: document.getElementById("folio-updates-confirm"),
  confirmText: document.getElementById("folio-updates-confirm-text"),
  confirmGo: document.getElementById("folio-updates-confirm-go"),
  confirmCancel: document.getElementById("folio-updates-confirm-cancel"),
  result: document.getElementById("folio-updates-result"),
  error: document.getElementById("folio-updates-error"),
  weekly: document.getElementById("folio-updates-weekly"),
};
let offered = null; // the version the Update button installs: the latest, as the server last said

const QUIET_STATES = { up_to_date: "Up to date.", no_releases: "No release has been published yet.", not_checked: "Not checked yet." };

function stateText(s) {
  const parts = [];
  if (s.state === "restart_needed") parts.push(`TraceFolio ${s.installedVersion} is installed. Restart TraceFolio to finish.`);
  if (s.failure) parts.push(`The update to ${s.failure.to} failed: ${s.failure.error}`);
  if (s.lastError) parts.push(`The last check failed: ${s.lastError}`);
  if (s.available) parts.push(`TraceFolio ${s.latest.version} is available.`);
  else if (QUIET_STATES[s.state]) parts.push(QUIET_STATES[s.state]);
  return parts.join(" ");
}

function renderUpdates(s) {
  updates.current.textContent = s.current;
  if (s.latest) {
    const link = document.createElement("a");
    link.href = s.latest.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "What’s new";
    updates.latest.replaceChildren(s.latest.version, s.latest.publishedAt ? ` · ${shortDate(s.latest.publishedAt)}` : "", " · ", link);
  } else {
    updates.latest.textContent = "—";
  }
  updates.checked.replaceChildren(s.lastCheckedAt ? when(s.lastCheckedAt) : "never");
  updates.state.textContent = stateText(s);
  updates.notes.textContent = s.latest ? s.latest.notes : "";
  updates.notes.hidden = updates.notes.textContent === "";
  offered = s.available ? s.latest.version : null;
  updates.apply.hidden = offered === null;
  updates.apply.textContent = offered === null ? "" : `Update to ${offered}`;
  if (offered === null) updates.confirm.hidden = true;
  updates.weekly.checked = s.checksEnabled;
}

async function loadUpdates() {
  renderUpdates(await api("/api/updates"));
  updates.section.hidden = false;
  if (location.hash === "#folio-updates") updates.section.scrollIntoView();
}

function clearUpdateMessages() {
  updates.result.hidden = true;
  updates.error.hidden = true;
}

async function updateRequest(button, request) {
  button.disabled = true;
  clearUpdateMessages();
  try {
    renderUpdates(await request());
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) show(updates.error, err.message);
  } finally {
    button.disabled = false;
  }
}

updates.check.addEventListener("click", () => updateRequest(updates.check, () => api("/api/updates/check", { method: "POST" })));

updates.weekly.addEventListener("change", async () => {
  const wanted = updates.weekly.checked;
  await updateRequest(updates.weekly, () => api("/api/updates/settings", { method: "PUT", body: { checksEnabled: wanted } }));
  if (!updates.error.hidden) updates.weekly.checked = !wanted;
});

updates.apply.addEventListener("click", () => {
  clearUpdateMessages();
  updates.confirmText.textContent = `Install TraceFolio ${offered}? A copy of the database is made first, then TraceFolio is updated. ` +
    "It restarts itself when started by systemd; otherwise restart it soon after.";
  updates.confirmGo.textContent = `Install ${offered}`;
  updates.confirm.hidden = false;
  updates.confirmGo.focus();
});

updates.confirmCancel.addEventListener("click", () => {
  updates.confirm.hidden = true;
  updates.apply.focus();
});

updates.confirmGo.addEventListener("click", async () => {
  const version = offered;
  updates.confirmGo.disabled = true;
  updates.apply.disabled = true;
  try {
    const done = await api("/api/updates/apply", { method: "POST", body: { version } });
    updates.confirm.hidden = true;
    updates.apply.hidden = true;
    const next = done.restarting
      ? "TraceFolio is restarting; reload this page in a moment."
      : "Restart TraceFolio soon to finish: until then its pages mix the old version with the new one.";
    show(updates.result, `Updated from ${done.from} to ${done.to}. The database copy is ${done.backup}. ${next}`);
  } catch (err) {
    updates.confirm.hidden = true;
    if (err.code === SESSION_EXPIRED) return;
    show(updates.error, err.message);
    await loadUpdates().catch((reload) => console.error("could not reload the update state:", reload));
  } finally {
    updates.confirmGo.disabled = false;
    updates.apply.disabled = false;
  }
});

// ---- password ----

passwordForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  passwordError.hidden = true;
  passwordDone.hidden = true;
  if (newField.value !== confirmField.value) {
    show(passwordError, "The two new passwords are not the same.");
    return;
  }
  const submit = passwordForm.querySelector("button[type=submit]");
  submit.disabled = true;
  try {
    await api("/api/account/password", { method: "POST", body: { current: currentField.value, password: newField.value } });
    passwordForm.reset();
    passwordDone.hidden = false;
    await loadSessions();
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) show(passwordError, err.message);
  } finally {
    submit.disabled = false;
  }
});

whenSignedOut(() => {
  status.classList.add("error");
  status.replaceChildren("Your sign-in expired. ", signInAgainLink());
  status.hidden = false;
});

mountNav({
  onAccount: async (me) => {
    try {
      viewerIsAdmin = me.isAdmin;
      syncSettingsSection();
      document.getElementById("folio-account-name").textContent = me.name;
      document.getElementById("folio-account-display").textContent = me.displayName;
      document.getElementById("folio-account-email").textContent = me.email ?? "—";
      document.getElementById("folio-account-role").textContent = me.role ?? "";
      const builtin = me.mode === "builtin";
      for (const el of document.querySelectorAll("[data-builtin]")) el.hidden = !builtin;
      status.hidden = true;
      await Promise.all([loadTokens(), builtin ? loadSessions() : null, me.isAdmin ? loadUpdates() : null]);
    } catch (err) {
      if (err.code === SESSION_EXPIRED) return;
      status.classList.add("error");
      status.textContent = `Could not load your account: ${err.message}`;
      status.hidden = false;
    }
  },
  onAccountError: (err) => {
    status.classList.add("error");
    status.textContent = `Could not load your account: ${err.message}`;
    status.hidden = false;
  },
  onSignOutError: (err) => {
    status.classList.add("error");
    status.textContent = `Could not sign out: ${err.message}`;
    status.hidden = false;
  },
});
