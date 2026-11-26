// The welcome page, for a setup, invite or reset link. The link's token is in the address after the #,
// so the browser never sends it in a request line or a log; this script reads it and sends it only in
// the body of a POST. It asks the server what the link is for (which uses nothing up), shows the fields
// for that, and sends them. Every message shown is the server's own, but one: the password-again field
// is checked here only, so a typo never reaches the server.

const token = location.hash.slice(1);
const lede = document.getElementById("folio-welcome-lede");
const form = document.getElementById("folio-welcome");
const nameField = document.getElementById("folio-welcome-name");
const displayField = document.getElementById("folio-welcome-display");
const passwordField = document.getElementById("folio-welcome-password");
const confirmField = document.getElementById("folio-welcome-confirm");
const error = document.getElementById("folio-welcome-error");
const submit = form.querySelector("button[type=submit]");
let linkKind = null; // what /api/welcome/check said the link is for

// {ok, status, data}: data is the success body, or the server's error object ({code, message}) or null.
async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data: res.ok ? data : data && data.error ? data.error : null };
}

function showError(message) {
  error.textContent = message;
  error.hidden = false;
}

// The link cannot be used: say so where the form was.
function showRefusal(message) {
  form.hidden = true;
  lede.textContent = message;
  lede.classList.add("error");
}

function showForm(link) {
  linkKind = link.kind;
  const setup = link.kind === "setup";
  for (const el of form.querySelectorAll("[data-setup]")) el.hidden = !setup;
  nameField.required = setup;
  lede.textContent = setup
    ? "Welcome. Create the first account; it will be the administrator."
    : `${link.kind === "reset" ? "Choose a new password" : "Choose a password"} for ${link.name}.`;
  form.hidden = false;
  (setup ? nameField : passwordField).focus();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.hidden = true;
  if (passwordField.value !== confirmField.value) {
    showError("The two passwords are not the same.");
    return;
  }
  submit.disabled = true;
  try {
    const body = { token, password: passwordField.value };
    if (linkKind === "setup") {
      body.name = nameField.value;
      if (displayField.value !== "") body.displayName = displayField.value;
    }
    const result = await post("/api/welcome", body);
    if (result.ok) {
      location.replace("/");
      return;
    }
    if (result.data && result.data.code === "link_invalid") showRefusal(result.data.message);
    else showError(result.data ? result.data.message : `Could not continue (${result.status})`);
  } catch {
    showError("TraceFolio could not be reached; try again");
  } finally {
    submit.disabled = false;
  }
});

async function start() {
  if (token === "") {
    showRefusal("This page needs the whole link you were given, including the part after the #.");
    return;
  }
  try {
    const result = await post("/api/welcome/check", { token });
    if (result.ok) showForm(result.data);
    else showRefusal(result.data ? result.data.message : `Could not check the link (${result.status})`);
  } catch {
    showRefusal("TraceFolio could not be reached; reload to try again");
  }
}

start();
