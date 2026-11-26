// The account page: who I am, my password and sessions (built-in sign-in only), and my agent tokens.
// Display only: what is shown, and which parts apply, is what /api/account and its routes return.
// The password-again field is checked here only so a typo never reaches the server.
import { SESSION_EXPIRED, api, signInAgainLink, whenSignedOut } from "./api.js";
import { fullTime, timeAgo } from "./format.js";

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
    button.className = "button";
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
    [line(t.name), muted("made ", when(t.createdAt), " · ", t.lastUsedAt ? line("last used ", when(t.lastUsedAt)) : "never used")],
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

async function start() {
  try {
    const me = await api("/api/account");
    document.getElementById("folio-account-name").textContent = me.name;
    document.getElementById("folio-account-display").textContent = me.displayName;
    document.getElementById("folio-account-email").textContent = me.email ?? "—";
    document.getElementById("folio-account-role").textContent = me.role ?? "";
    const builtin = me.mode === "builtin";
    for (const el of document.querySelectorAll("[data-builtin]")) el.hidden = !builtin;
    status.hidden = true;
    await Promise.all([loadTokens(), builtin ? loadSessions() : null]);
  } catch (err) {
    if (err.code === SESSION_EXPIRED) return;
    status.classList.add("error");
    status.textContent = `Could not load your account: ${err.message}`;
    status.hidden = false;
  }
}

start();
