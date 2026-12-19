// Viewer shell: permissions & consent management dialog.
import { api } from "./api.js";

export function mountPermissionsDialog({ base, permissionsButton, permissionsDialog, permissionsEmpty, permissionsList, permissionsStatus, permissionsClose, getBridge, getFrameLink }) {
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
    const frameLink = getFrameLink();
    if (!frameLink) return;
    permissionsStatus.textContent = "";
    permissionsStatus.classList.remove("error");
    try {
      const { permissions } = await api(`${base}/permissions?v=${getFrameLink().version}`);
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
      getBridge().onConsentEvent({ capability: cap, state });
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
  permissionsClose.addEventListener("click", () => permissionsDialog.close());

  // The page's capabilities: its calls go through the shell, which alone acts as the viewer.
  return { openPermissionsDialog, refreshPermissionsDialog };
}
