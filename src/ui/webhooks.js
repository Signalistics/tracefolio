// Admin-only Webhooks settings page: create, edit, enable/disable, rotate signing secret, send a
// test ping, and inspect recent deliveries. Display only; the server enforces all validation rules.
import { SESSION_EXPIRED, api, signInAgainLink, whenSignedOut } from "./api.js";
import { el } from "./dom.js";
import { mountNav } from "./nav.js";

const $ = (id) => document.getElementById(id);
const status = $("folio-webhooks-status");
const secretBox = $("folio-webhook-secret");
const secretNote = $("folio-webhook-secret-note");
const secretValue = $("folio-webhook-secret-value");
const secretCopy = $("folio-webhook-secret-copy");
const secretHide = $("folio-webhook-secret-hide");
const section = $("folio-webhooks-section");
const policyNote = $("folio-webhooks-policy");
const list = $("folio-webhooks-list");
const note = $("folio-webhook-note");
const toggleBtn = $("folio-webhook-toggle");
const drawer = $("folio-webhook-drawer");
const form = $("folio-webhook-form");
const formTitle = $("folio-webhook-form-title");
const nameInput = $("folio-webhook-name");
const urlInput = $("folio-webhook-url");
const eventsGrid = $("folio-webhook-events");
const enabledInput = $("folio-webhook-enabled");
const formError = $("folio-webhook-error");
const cancelBtn = $("folio-webhook-cancel");
const deliveriesSection = $("folio-deliveries-section");
const deliveriesSub = $("folio-deliveries-sub");
const deliveriesList = $("folio-deliveries-list");
const deliveriesRefresh = $("folio-deliveries-refresh");
const deliveriesClose = $("folio-deliveries-close");

let state = null; // GET /api/webhooks
let editingId = null;
let selectedWebhookId = null;

function say(node, message) {
  node.textContent = message;
  node.hidden = message === "";
}

function showSecret(webhookName, secret, rotated = false) {
  secretNote.textContent = rotated
    ? `New signing secret for "${webhookName}". Copy it now — it will not be shown again.`
    : `Signing secret for "${webhookName}". Copy it now — it will not be shown again.`;
  secretValue.value = secret;
  secretBox.hidden = false;
  secretCopy.textContent = "Copy";
}

function renderEventCheckboxes(selected) {
  eventsGrid.textContent = "";
  const chosen = new Set(selected);
  const options = ["*", ...(state?.events ?? [])];
  for (const ev of options) {
    const label = el("label", "checkbox-row webhook-event-opt");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = ev;
    cb.checked = chosen.has(ev);
    cb.addEventListener("change", () => {
      if (ev === "*" && cb.checked) {
        for (const other of eventsGrid.querySelectorAll("input[type=checkbox]")) {
          if (other !== cb) other.checked = false;
        }
      } else if (ev !== "*" && cb.checked) {
        const star = eventsGrid.querySelector('input[value="*"]');
        if (star) star.checked = false;
      }
    });
    label.append(cb, el("span", "", ev === "*" ? "All events (*)" : ev));
    eventsGrid.append(label);
  }
}

function selectedEvents() {
  return [...eventsGrid.querySelectorAll("input[type=checkbox]:checked")].map((cb) => cb.value);
}

function openDrawer(hook = null) {
  editingId = hook?.id ?? null;
  formTitle.textContent = hook ? `Edit "${hook.name}"` : "Add webhook";
  nameInput.value = hook?.name ?? "";
  urlInput.value = hook?.url ?? "";
  enabledInput.checked = hook ? hook.enabled : true;
  renderEventCheckboxes(hook ? hook.events : ["artifact.created", "artifact.version_created", "comment.waiting"]);
  say(formError, "");
  drawer.hidden = false;
  nameInput.focus();
}

function closeDrawer() {
  editingId = null;
  drawer.hidden = true;
  say(formError, "");
}

function formatDeliverySummary(last) {
  if (!last) return "No deliveries yet";
  const code = last.httpStatus !== null ? `HTTP ${last.httpStatus}` : last.error ?? last.status;
  return `Last: ${last.eventType} — ${last.status} (${code})`;
}

function renderWebhooks() {
  list.textContent = "";
  policyNote.textContent = state.allowLocal
    ? "Signed with Standard Webhooks (HMAC-SHA256 v1). Loopback and local-network URLs are enabled."
    : "Signed with Standard Webhooks (HMAC-SHA256 v1). Public http/https URLs only (set FOLIO_WEBHOOK_ALLOW_LOCAL=1 for local hosts).";

  if (state.webhooks.length === 0) {
    list.append(el("li", "row muted", "No webhooks configured yet."));
    return;
  }

  for (const hook of state.webhooks) {
    const li = el("li", "row webhook-row");
    const info = el("div", "webhook-info");
    const head = el("div", "webhook-head");
    head.append(
      el("strong", "", hook.name),
      el("span", hook.enabled ? "badge" : "badge muted", hook.enabled ? "Enabled" : "Paused"),
      el("span", "muted mono small", `whsec_…${hook.secretHint}`),
    );
    const meta = el("div", "muted small", `${hook.url} · ${hook.events.join(", ")}`);
    const last = el("div", "muted small", formatDeliverySummary(hook.lastDelivery));
    info.append(head, meta, last);

    const actions = el("div", "inline-form");
    const btn = (label, cls, onClick) => {
      const b = el("button", `button small ${cls}`, label);
      b.type = "button";
      b.addEventListener("click", onClick);
      return b;
    };
    actions.append(
      btn("Test", "plain", () => sendTest(hook)),
      btn("Deliveries", "plain", () => loadDeliveries(hook)),
      btn("Edit", "plain", () => openDrawer(hook)),
      btn("Rotate secret", "plain", () => rotateSecret(hook)),
      btn("Delete", "danger plain", () => removeHook(hook)),
    );
    li.append(info, actions);
    list.append(li);
  }
}

async function refresh() {
  try {
    state = await api("/api/webhooks");
    say(status, "");
    section.hidden = false;
    renderWebhooks();
    if (selectedWebhookId !== null) {
      const current = state.webhooks.find((w) => w.id === selectedWebhookId);
      if (current) await loadDeliveries(current);
      else deliveriesSection.hidden = true;
    }
  } catch (err) {
    if (err.code === SESSION_EXPIRED) return;
    section.hidden = true;
    deliveriesSection.hidden = true;
    say(status, err.message ?? "Could not load webhooks.");
  }
}

async function sendTest(hook) {
  say(note, `Sending test ping to "${hook.name}"…`);
  try {
    await api(`/api/webhooks/${encodeURIComponent(hook.id)}/test`, { method: "POST" });
    say(note, `Queued test ping for "${hook.name}".`);
    await new Promise((r) => setTimeout(r, 250));
    await refresh();
    await loadDeliveries(hook);
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) say(note, err.message ?? "Could not send test ping.");
  }
}

async function rotateSecret(hook) {
  if (!confirm(`Rotate the signing secret for "${hook.name}"? Receivers using the old secret will reject new deliveries until updated.`)) return;
  try {
    const res = await api(`/api/webhooks/${encodeURIComponent(hook.id)}/rotate`, { method: "POST" });
    showSecret(hook.name, res.secret, true);
    await refresh();
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) say(note, err.message ?? "Could not rotate secret.");
  }
}

async function removeHook(hook) {
  if (!confirm(`Delete webhook "${hook.name}" and its delivery history?`)) return;
  try {
    await api(`/api/webhooks/${encodeURIComponent(hook.id)}`, { method: "DELETE" });
    if (selectedWebhookId === hook.id) {
      selectedWebhookId = null;
      deliveriesSection.hidden = true;
    }
    say(note, `Deleted "${hook.name}".`);
    await refresh();
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) say(note, err.message ?? "Could not delete webhook.");
  }
}

async function loadDeliveries(hook) {
  selectedWebhookId = hook.id;
  deliveriesSub.textContent = `${hook.name} (${hook.url})`;
  deliveriesSection.hidden = false;
  deliveriesList.textContent = "";
  deliveriesList.append(el("li", "row muted", "Loading…"));
  try {
    const res = await api(`/api/webhooks/${encodeURIComponent(hook.id)}/deliveries?limit=50`);
    deliveriesList.textContent = "";
    if (res.deliveries.length === 0) {
      deliveriesList.append(el("li", "row muted", "No deliveries recorded yet."));
      return;
    }
    for (const d of res.deliveries) {
      const li = el("li", "row webhook-delivery-row");
      const left = el("div", "webhook-info");
      const head = el("div", "webhook-head");
      head.append(
        el("strong", "", d.eventType),
        el("span", d.status === "delivered" ? "badge" : "badge muted", d.status),
        el("span", "muted small", `attempt ${d.attempts}`),
      );
      const detailParts = [d.eventId];
      if (d.lastStatus !== null) detailParts.push(`HTTP ${d.lastStatus}`);
      if (d.lastLatencyMs !== null) detailParts.push(`${d.lastLatencyMs} ms`);
      if (d.lastError) detailParts.push(d.lastError);
      left.append(head, el("div", "muted small", detailParts.join(" · ")));
      li.append(left, el("span", "muted small", d.deliveredAt ?? d.createdAt));
      deliveriesList.append(li);
    }
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) {
      deliveriesList.textContent = "";
      deliveriesList.append(el("li", "row error", err.message ?? "Could not load deliveries."));
    }
  }
}

toggleBtn.addEventListener("click", () => {
  if (!drawer.hidden && editingId === null) closeDrawer();
  else openDrawer(null);
});
cancelBtn.addEventListener("click", closeDrawer);

secretCopy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(secretValue.value);
    secretCopy.textContent = "Copied";
  } catch {
    secretValue.select();
  }
});
secretHide.addEventListener("click", () => {
  secretValue.value = "";
  secretBox.hidden = true;
});

deliveriesRefresh.addEventListener("click", () => {
  const hook = state?.webhooks.find((w) => w.id === selectedWebhookId);
  if (hook) void loadDeliveries(hook);
});
deliveriesClose.addEventListener("click", () => {
  selectedWebhookId = null;
  deliveriesSection.hidden = true;
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  say(formError, "");
  const payload = {
    name: nameInput.value,
    url: urlInput.value,
    events: selectedEvents(),
    enabled: enabledInput.checked,
  };
  try {
    if (editingId === null) {
      const created = await api("/api/webhooks", { method: "POST", body: JSON.stringify(payload) });
      showSecret(created.webhook.name, created.secret, false);
      say(note, `Created webhook "${created.webhook.name}".`);
    } else {
      await api(`/api/webhooks/${encodeURIComponent(editingId)}`, { method: "PATCH", body: JSON.stringify(payload) });
      say(note, `Saved "${payload.name.trim()}".`);
    }
    closeDrawer();
    await refresh();
  } catch (err) {
    if (err.code !== SESSION_EXPIRED) say(formError, err.message ?? "Could not save webhook.");
  }
});

whenSignedOut(() => {
  section.hidden = true;
  deliveriesSection.hidden = true;
  status.textContent = "Your session ended. ";
  status.append(signInAgainLink());
  status.hidden = false;
});

mountNav({
  onAccount: () => {
    void refresh();
  },
  onAccountError: (err) => say(status, err.message ?? "Could not load account."),
});
