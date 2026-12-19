// Pure consent detail formatting and modal dialog helper for src/ui/bridge.js.

export function formatConsentDetail(cap, detail) {
  if (cap === "tts") {
    if (!detail?.configured) {
      return {
        text: "No speech model is configured yet.",
        note: "You can still choose Allow or Deny, then configure Text-to-speech under Settings → Models.",
        remote: false,
      };
    }
    if (detail.remote) {
      return {
        text: `Uses remote speech model ${detail.model} via ${detail.provider}.`,
        note: "Text from this page will leave this machine to generate audio. You can change this anytime under Permissions.",
        remote: true,
      };
    }
    return {
      text: `Uses local speech model ${detail.model} via ${detail.provider}.`,
      note: "Runs on your local network. You can change this anytime under Permissions.",
      remote: false,
    };
  }
  if (cap === "dictation") {
    if (!detail?.configured) {
      return {
        text: "No transcription model is configured yet.",
        note: "You can still choose Allow or Deny, then configure Dictation under Settings → Models.",
        remote: false,
      };
    }
    if (detail.remote) {
      return {
        text: `Uses remote transcription model ${detail.model} via ${detail.provider}.`,
        note: "Audio from your microphone will leave this machine for transcription. You can change this anytime under Permissions.",
        remote: true,
      };
    }
    return {
      text: `Uses local transcription model ${detail.model} via ${detail.provider}.`,
      note: "Runs on your local network. You can change this anytime under Permissions.",
      remote: false,
    };
  }
  if (cap === "camera") {
    return {
      text: "Uses your browser camera locally.",
      note: "Frames stay on this device unless the page sends them elsewhere. You can stop or revoke access anytime under Permissions.",
      remote: false,
    };
  }
  if (cap === "screen") {
    return {
      text: "Your browser will also ask which screen, window, or tab to share.",
      note: "Frames stay on this device unless the page sends them elsewhere. You can stop or revoke access anytime under Permissions.",
      remote: false,
    };
  }
  if (cap === "location") {
    return {
      text: "Uses your browser's geolocation API locally.",
      note: "Coordinates stay on this device unless the page sends them elsewhere. You can stop or revoke access anytime under Permissions.",
      remote: false,
    };
  }
  if (cap === "motion") {
    return {
      text: "Uses your browser's motion and orientation sensors locally.",
      note: "You can stop or revoke access anytime under Permissions.",
      remote: false,
    };
  }
  if (cap === "files") {
    const target = detail?.root ? (detail.path ? `${detail.root}/${detail.path}` : detail.root) : "(none)";
    if (!detail?.configured) {
      return {
        text: `Folder alias "${target}" is not currently configured on this server.`,
        note: "You can still choose Allow or Deny; an admin configures folders via FOLIO_FILES_ROOTS.",
        remote: false,
      };
    }
    return {
      text: `Read-only access to folder alias "${target}".`,
      note: "Sensitive files (.env, .git, keys) are always blocked. You can revoke this anytime under Permissions.",
      remote: false,
    };
  }
  if (cap === "mcp") {
    const list = Array.isArray(detail?.servers) ? detail.servers : [];
    const summary = list.map((s) => `${s.name} (${s.tools.join(", ")})`).join("; ");
    if (!detail?.configured) {
      return {
        text: summary ? `Declared servers: ${summary} — none currently configured on this server.` : "No MCP servers are configured yet.",
        note: "You can still choose Allow or Deny; an admin configures MCP servers via FOLIO_MCP_SERVERS.",
        remote: false,
      };
    }
    if (detail.anyRemote) {
      return {
        text: `Allowlisted MCP tools: ${summary} (includes remote server).`,
        note: "Tool arguments sent to remote MCP servers will leave this machine. Only listed tools can be called; revoke anytime under Permissions.",
        remote: true,
      };
    }
    return {
      text: `Allowlisted MCP tools: ${summary}.`,
      note: "Only the listed tools can be called on this server. You can revoke this anytime under Permissions.",
      remote: false,
    };
  }
  if (cap !== "sample") return { text: `Capability: ${cap}`, note: "", remote: false };
  if (!detail?.configured) {
    return {
      text: "No model is configured yet.",
      note: "You can still choose Allow or Deny, then pick a default model under Settings → Models.",
      remote: false,
    };
  }
  if (detail.remote) {
    return {
      text: `Uses remote model ${detail.model} via ${detail.provider}.`,
      note: "Prompts from this page will leave this machine. You can change this anytime under Permissions.",
      remote: true,
    };
  }
  if (detail.anyRemote) {
    return {
      text: `Default uses local model ${detail.model} via ${detail.provider}; another tier (quick/complex/vision) is remote.`,
      note: "Prompts sent to remote tiers will leave this machine. You can change this anytime under Permissions.",
      remote: true,
    };
  }
  return {
    text: `Uses local model ${detail.model} via ${detail.provider}.`,
    note: "Runs on your local network. You can change this anytime under Permissions.",
    remote: false,
  };
}

export function showConsentDialog(cap, detail, setClose) {
  const dialog = document.getElementById("folio-consent-dialog");
  const heading = document.getElementById("folio-consent-heading");
  const lead = document.getElementById("folio-consent-lead");
  const detailEl = document.getElementById("folio-consent-detail");
  const noteEl = document.getElementById("folio-consent-note");
  if (!dialog) return Promise.resolve("cancel");
  heading.textContent = cap === "sample"
    ? "Allow model access?"
    : cap === "tts"
      ? "Allow speech synthesis?"
      : cap === "dictation"
        ? "Allow microphone & dictation?"
        : cap === "camera"
          ? "Allow camera access?"
          : cap === "screen"
            ? "Allow screen capture?"
            : cap === "location"
              ? "Allow location access?"
              : cap === "motion"
                ? "Allow motion sensors?"
                : cap === "files"
                  ? "Allow read-only folder access?"
                  : cap === "mcp"
                    ? "Allow MCP tool access?"
                    : `Allow ${cap}?`;
  lead.textContent = cap === "sample"
    ? "This page wants to send prompts to your configured AI model."
    : cap === "tts"
      ? "This page wants to turn text into spoken audio using your configured speech endpoint."
      : cap === "dictation"
        ? "This page wants to record from your microphone and transcribe speech using your configured transcription endpoint."
        : cap === "camera"
          ? "This page wants to take photos or read live frames from your camera."
          : cap === "screen"
            ? "This page wants to capture a screenshot or video frames from a screen, window, or tab you choose."
            : cap === "location"
              ? "This page wants to read your device's geographic location."
              : cap === "motion"
                ? "This page wants to read your device's motion and orientation sensors."
                : cap === "files"
                  ? "This page wants read-only access to list, read, and search files in a server-configured folder."
                  : cap === "mcp"
                    ? "This page wants to call tools on admin-configured MCP servers."
                    : `This page wants permission to use ${cap}.`;
  const formatted = formatConsentDetail(cap, detail);
  detailEl.textContent = formatted.text;
  detailEl.classList.toggle("remote", formatted.remote);
  noteEl.textContent = formatted.note;
  noteEl.hidden = formatted.note === "";
  dialog.returnValue = "";
  return new Promise((resolve, reject) => {
    const closed = () => {
      dialog.removeEventListener("close", closed);
      setClose(null);
      resolve(dialog.returnValue || "cancel");
    };
    dialog.addEventListener("close", closed);
    setClose((reason = "cancel") => dialog.close(reason));
    try {
      dialog.showModal();
    } catch (err) {
      dialog.removeEventListener("close", closed);
      setClose(null);
      reject(err);
    }
  });
}

// Ensures a single consent dialog per (document, capability) at a time, and serializes access to
// the shared #folio-consent-dialog across capabilities (e.g. parallel sample + tts calls) so one
// capability never overwrites another's open modal text. Concurrent callers for the same capability
// share one decision, and an individual AbortSignal unblocks immediately.
