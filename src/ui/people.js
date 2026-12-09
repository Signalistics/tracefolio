// The people page, for admins: everyone with an account, adding a person (which hands out their
// invite link), and changing a person's role, groups or whether they are disabled, or making a reset
// link. Display only: who may do this, and every rule (the last admin, names), is the server's; its
// messages are shown as they are.
import { SESSION_EXPIRED, api, signInAgainLink, whenSignedOut } from "./api.js";
import { el, wireCopy } from "./dom.js";
import { mountNav } from "./nav.js";

const status = document.getElementById("folio-people-status");
const list = document.getElementById("folio-people-list");
const toggleAdd = document.getElementById("folio-people-toggle");
const drawer = document.getElementById("folio-people-drawer");
const cancelAdd = document.getElementById("folio-people-cancel");
const addForm = document.getElementById("folio-people-add");
const nameField = document.getElementById("folio-people-name");
const displayField = document.getElementById("folio-people-display");
const emailField = document.getElementById("folio-people-email");
const roleField = document.getElementById("folio-people-role");
const addError = document.getElementById("folio-people-error");
const linkBox = document.getElementById("folio-people-link");
const linkNote = document.getElementById("folio-people-link-note");
const linkUrl = document.getElementById("folio-people-link-url");

wireCopy(document.getElementById("folio-people-link-copy"), linkUrl);

const ROLES = [["member", "Member"], ["admin", "Admin"]];

function showStatus(message, isError) {
  status.textContent = message;
  status.classList.toggle("error", isError);
  status.hidden = message === "";
}

function showLink(note, link) {
  linkNote.textContent = note;
  linkUrl.value = link;
  linkBox.hidden = false;
  linkUrl.select();
}

toggleAdd.addEventListener("click", () => {
  drawer.hidden = !drawer.hidden;
  addError.hidden = true;
  if (!drawer.hidden) nameField.focus();
});

cancelAdd.addEventListener("click", () => {
  addForm.reset();
  addError.hidden = true;
  drawer.hidden = true;
});

// Sends one change and redraws the list; a refusal shows the server's message.
async function change(control, request, savedMessage = "") {
  control.disabled = true;
  try {
    const result = await request();
    showStatus(savedMessage, false);
    await load();
    return result;
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) showStatus(err.message, true);
    control.disabled = false;
    return null;
  }
}

const patch = (name, body) => api(`/api/people/${encodeURIComponent(name)}`, { method: "PATCH", body });

function person(p) {
  const li = el("li", "row");
  const text = el("div", "row-text");
  const title = el("div", "row-title");
  title.append(el("span", "", p.displayName === p.name ? p.name : `${p.displayName} (${p.name})`));
  if (p.disabled) title.append(el("span", "badge", "disabled"));
  text.append(title);
  const facts = [p.email, p.hasPassword ? null : "no password yet"].filter(Boolean);
  if (facts.length > 0) text.append(el("span", "muted", facts.join(" · ")));
  li.append(text);

  const controls = el("div", "row-controls");
  const role = el("select", "field");
  role.setAttribute("aria-label", `Role of ${p.name}`);
  for (const [value, label] of ROLES) {
    const option = el("option", "", label);
    option.value = value;
    option.selected = value === p.role;
    role.append(option);
  }
  role.addEventListener("change", () => change(role, () => patch(p.name, { role: role.value }), `Saved role for ${p.name}.`).then((r) => {
    if (r === null) role.value = p.role;
  }));

  const groups = el("input", "field");
  groups.value = p.groups.join(", ");
  groups.placeholder = "groups, comma separated";
  groups.setAttribute("aria-label", `Groups of ${p.name}`);
  groups.addEventListener("change", () => {
    const names = groups.value.split(",").map((g) => g.trim()).filter((g) => g !== "");
    change(groups, () => patch(p.name, { groups: names }), `Saved groups for ${p.name}.`);
  });

  const toggle = el("button", "button small plain", p.disabled ? "Enable" : "Disable");
  toggle.type = "button";
  toggle.addEventListener("click", () => change(toggle, () => patch(p.name, { disabled: !p.disabled })));

  const reset = el("button", "button small plain", "Reset link");
  reset.type = "button";
  reset.addEventListener("click", async () => {
    const result = await change(reset, () => api(`/api/people/${encodeURIComponent(p.name)}/reset`, { method: "POST" }));
    if (result) showLink(`Give ${p.name} this link. It sets a new password, works once and expires in 7 days.`, result.link);
  });

  controls.append(role, groups, toggle, reset);
  li.append(controls);
  return li;
}

async function load() {
  const { people } = await api("/api/people");
  list.replaceChildren(...people.map(person));
}

addForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  addError.hidden = true;
  const submit = addForm.querySelector("button[type=submit]");
  submit.disabled = true;
  try {
    const body = { name: nameField.value, role: roleField.value };
    if (displayField.value !== "") body.displayName = displayField.value;
    if (emailField.value !== "") body.email = emailField.value;
    const { link } = await api("/api/people", { method: "POST", body });
    showLink(`Give ${body.name} this link. It sets their password, works once and expires in 7 days.`, link);
    addForm.reset();
    drawer.hidden = true;
    await load();
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) {
      addError.textContent = err.message;
      addError.hidden = false;
    }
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
  onSignOutError: (err) => showStatus(`Could not sign out: ${err.message}`, true),
});

load().then(() => showStatus("", false), (err) => {
  if (err.code !== SESSION_EXPIRED) showStatus(err.message, true);
});
