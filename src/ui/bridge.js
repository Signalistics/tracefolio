// The shell's half of the page bridge (runtime/src/bridge.ts). A document in the frame says hello;
// the shell answers only the frame's own window, and only a document served under the view link the
// shell put in the frame, with that view's Init and a MessagePort for that one document. Calls on the
// port are relayed to the API as the viewer, and each answer goes back down the port its call came
// up. Pushes from the view's event stream go down the same port, to a document of the version the
// stream was opened for. Relay only: the server decides what a call may do and what a view serves.
// The calls made here rather than relayed are the artifact capability's publish and the assets
// capability's upload (below), which make their own requests as the viewer, and the downloads
// capability's save, which asks the viewer in a dialog, the room capability's lazy WebSocket
// (below), the runtime's `storage.flushed`, the page's answer to the shell's flush(),
// and the runtime's `comments.ui` calls, the page's word to the shell's comments (comments.js), which
// never reach the server. Everything else is the server's to decide.
import { ApiError, api, notifySignedOut } from "./api.js";
import { fileSize } from "./format.js";
import { capabilityNotGranted, notGranted } from "./refusals.js";
import { SENSOR_CAPABILITIES, createSensorController } from "./sensors.js";
export { SENSOR_CAPABILITIES };

// The directory every file of a view link shares: <content origin>/v/<token>/.
function underLink(href, src) {
  return typeof href === "string" && href.startsWith(src.slice(0, src.lastIndexOf("/") + 1));
}

// How long the shell waits for the page in the frame to save its storage before it moves the frame on.
export const FLUSH_WAIT_MS = 1000;

// ---- what a refused call tells the page (runtime/types/claude.d.ts) ----
// A capability's own refusal comes back from the runtime route as a 400 with the capability's code, and
// reaches the page as it is. Anything else is the route's (or the network's), never a capability's own
// code: a 404 means this view's access is gone, so the page hears `revoked`; any other (a lapsed sign-in,
// a gateway error, a body too large, the server failing, no connection) is `unavailable`, which a page
// may retry. The publish and upload tables below are their capabilities' own, and take precedence.
const ROUTE_CODES = { 404: "revoked" };

function relayError(err) {
  if (err instanceof ApiError && err.status === 400 && err.code !== "bad_request") return err.detail;
  const status = err instanceof ApiError ? err.status : null;
  const code = Object.hasOwn(ROUTE_CODES, status) ? ROUTE_CODES[status] : "unavailable";
  return { code, message: String(err?.message ?? err) };
}

// ---- the artifact capability's publish (runtime/types/artifact.d.ts) ----
// The page's argument is untrusted: its shape is checked here, and the server decides the rest
// (the viewer's level, paths, types, sizes, the file count, whether the page is a whole document).

// The code the page gets for each server refusal; any other is upstream_error.
const INVALID_CONTENT = new Set(["bad_path", "bad_type", "not_a_document", "not_utf8"]);
const TOO_LARGE = new Set(["page_too_large", "file_too_large", "too_large"]);

function publishError(err) {
  const detail = err instanceof ApiError ? err.detail : { code: "upstream_error", message: String(err?.message ?? err) };
  const { code, message } = detail;
  if (code === "conflict") {
    return {
      code, message, live: String(detail.live),
      ...(detail.paths ? { paths: detail.paths } : {}), ...(detail.changed ? { changed: detail.changed } : {}),
    };
  }
  if (code === "not_writer") return { code, message };
  if (TOO_LARGE.has(code)) return { code: "too_large", message };
  if (code === "too_many_files") return { code: "invalid_content", message, limit: { kind: "files", max: detail.max } };
  if (INVALID_CONTENT.has(code)) return { code: "invalid_content", message };
  return { code: "upstream_error", message };
}

class Malformed extends Error {}

const isPlainObject = (v) => typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const onlyKeys = (v, keys) => Object.keys(v).every((k) => keys.includes(k));
const isContent = (v) => typeof v === "string" || v instanceof Blob;
// A Blob's own type stands in for a contentType it was not given; its parameters (";charset=...") are
// not part of the media type.
const typeOf = (content) => (content instanceof Blob && content.type ? content.type.split(";")[0].trim() : undefined);

// One files-form entry as {remove, content, type, ifMatch} (ifMatch undefined: none given).
function fileEntry(path, entry) {
  if (entry === null) return { remove: true };
  if (isContent(entry)) return { content: entry, type: typeOf(entry) };
  if (isPlainObject(entry) && entry.delete === true && onlyKeys(entry, ["delete", "ifMatch"])) {
    if (entry.ifMatch !== undefined && typeof entry.ifMatch !== "string") throw new Malformed(`${path}: a delete's ifMatch is a sha256`);
    return { remove: true, ifMatch: entry.ifMatch };
  }
  if (isPlainObject(entry) && isContent(entry.content) && onlyKeys(entry, ["content", "contentType", "ifMatch"])) {
    const { content, contentType, ifMatch } = entry;
    if (contentType !== undefined && typeof contentType !== "string") throw new Malformed(`${path}: contentType is a media type`);
    if (ifMatch !== undefined && ifMatch !== null && typeof ifMatch !== "string") throw new Malformed(`${path}: ifMatch is a sha256 or null`);
    return { content, type: contentType ?? typeOf(content), ifMatch };
  }
  throw new Malformed(`${path}: a file is a string, a Blob, {content, contentType?, ifMatch?}, null or {delete: true, ifMatch?}`);
}

// A browser escapes these in a multipart field name (as %22, %0D, %0A) and the server reads the escape
// as it stands, so a file part named with one would be stored under a path the page never named.
const UNSENDABLE_IN_NAME = /["\r\n]/;

// The versions route's form for the page's argument: a whole page (the html form) or an object of
// files. `strict`: the server refuses a page that is not a whole document and a file with no type.
// `text` lists the files the page gave as strings, which the server stores only as text types.
function publishForm(arg, baseVersion) {
  const form = new FormData();
  form.set("base_version", String(baseVersion));
  form.set("strict", "true");
  if (typeof arg === "string") {
    form.set("page", new Blob([arg])); // a string field would have its line breaks sent as CRLF
    return { form, html: true };
  }
  if (!isPlainObject(arg)) throw new Malformed("publish takes a whole HTML page, or an object of files");
  const remove = [];
  const types = {};
  const text = [];
  const ifMatch = {};
  let checked = false;
  for (const [path, entry] of Object.entries(arg)) {
    const file = fileEntry(path, entry);
    if (file.ifMatch !== undefined) {
      ifMatch[path] = file.ifMatch;
      checked = true;
    }
    if (file.remove) {
      remove.push(path);
      continue;
    }
    const blob = typeof file.content === "string" ? new Blob([file.content]) : file.content;
    // The entry file's name: INDEX_FILE in src/domain/paths.ts, written again here because the shell is
    // served as plain JS modules and cannot import it (tests/hygiene.test.ts holds the two equal).
    if (path === "index.html") {
      form.set("page", blob); // the page always travels as `page`
      continue;
    }
    if (UNSENDABLE_IN_NAME.test(path)) throw new Malformed(`${JSON.stringify(path)}: a file's path cannot hold a quote, a carriage return or a line feed`);
    form.append(`file:${path}`, blob);
    if (file.type !== undefined) types[path] = file.type;
    if (typeof file.content === "string") text.push(path);
  }
  if (remove.length > 0) form.set("remove", JSON.stringify(remove));
  if (Object.keys(types).length > 0) form.set("types", JSON.stringify(types));
  if (text.length > 0) form.set("text", JSON.stringify(text));
  if (checked) form.set("if_match", JSON.stringify(ifMatch));
  return { form, html: false };
}

// ---- the assets capability's upload (runtime/types/assets.d.ts) ----
// The Blob is streamed to the assets route as the viewer; the server decides the type, the size, the
// quota and whether this viewer may upload. This checks only the call's shape.

// The code the page gets for each server refusal; any other is upstream_error.
const ASSET_CODES = {
  asset_too_large: "too_large", bad_content_type: "unsupported_type", bad_request: "invalid_request",
  bad_svg: "unsupported_type", // a body declared as SVG that is not an SVG document
  quota_exceeded: "quota_or_state", not_found: "quota_or_state", // the artifact is gone
  not_writer: "not_granted", session_expired: "upstream_auth",
};

function assetError(err) {
  const { code, message } = err instanceof ApiError ? err.detail : { code: "upstream_error", message: String(err?.message ?? err) };
  return { code: Object.hasOwn(ASSET_CODES, code) ? ASSET_CODES[code] : "upstream_error", message };
}

const invalidRequest = (message) => ({ ok: false, error: { code: "invalid_request", message } });

// A File's own name goes as it is, for the server to make a stored one (a lone surrogate, which a header
// cannot carry, is the one thing fixed here); a bare Blob has none.
const assetName = (blob) => (blob instanceof File ? blob.name.toWellFormed() : "");

async function uploadAsset(mine, base, args) {
  if (!mine.init.serve.includes("assets")) return { ok: false, error: capabilityNotGranted("assets") };
  const [blob, options] = args;
  if (args.length < 1 || args.length > 2 || !(blob instanceof Blob)) return invalidRequest("upload takes a Blob or File, and optionally {type}");
  if (options !== undefined && !(isPlainObject(options) && onlyKeys(options, ["type"]) && (options.type === undefined || typeof options.type === "string"))) {
    return invalidRequest("upload's options are {type?: string}");
  }
  if (blob.size === 0) return invalidRequest("the blob is empty");
  const type = options?.type ?? blob.type;
  if (type === "") return invalidRequest("the blob has no type: pass options.type");
  if (type.includes(";")) return { ok: false, error: { code: "unsupported_type", message: "the type is a bare media type, with no parameters" } };
  try {
    const res = await api(`${base}/assets`, {
      method: "POST", body: blob,
      headers: { "Content-Type": type, "X-Filename": encodeURIComponent(assetName(blob)), "X-Filename-Untrusted": "1" },
    });
    return { ok: true, value: { id: res.id, url: res.url, sizeBytes: res.size, contentType: res.contentType } };
  } catch (err) {
    return { ok: false, error: assetError(err) };
  }
}

// ---- the downloads capability's save (runtime/types/downloads.d.ts) ----
// The server checks the name and size (POST downloads/check); the viewer then confirms the final name
// in the page's <dialog>. Frame code never downloads directly: the file goes out from here, from the
// viewer's own click on Save.

const DOWNLOAD_CODES = new Set(["rejected_extension", "bad_request"]);
const REVOKE_AFTER_MS = 1000;
// After the viewer declines, the page may not ask again for this long: a page cannot keep the viewer under
// a dialog by asking in a loop. The shell passes it to startBridge as `declineCooldownMs`.
export const DECLINE_COOLDOWN_MS = 2000;
export const GATED_CAPABILITIES = ["sample", "tts", "dictation", "camera", "location", "screen", "motion", "files", "mcp"];
const DICTATION_DEFAULT_MAX_MS = 120_000;
const DICTATION_MIN_MS = 1_000;
const DICTATION_MAX_MS = 300_000;
const RECORDER_MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"];

const refusal = (code, message) => ({ ok: false, error: { code, message } });

function dataBlob(data) {
  if (typeof data === "string" || ArrayBuffer.isView(data) || data instanceof ArrayBuffer) return new Blob([data]);
  return data instanceof Blob ? data : null;
}

// The browser's download of a blob URL, which is let go once the download has had time to start. The
// file's type is the one its extension gives, not the page Blob's own.
function startDownload(filename, type, blob) {
  const url = URL.createObjectURL(blob.slice(0, blob.size, type));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}

// `linkInFrame()` names the view link {src, version} the frame was last pointed at, or null.
// `onPublished(n)`: the page in the frame made version n by a files publish and keeps running.
// `onMoveToLive(n)`: the frame should show version n, the live one (after an html publish, or a
// conflict). `declineCooldownMs`: how long a page the viewer declined a save to must wait before it
// asks again. `onComments(method, args)`: the document now in the frame made a `comments.ui` call
// (args always an array); what the page says is not trusted. Returns {push(kind, data, version),
// pushToPage(kind, data), settled(), flush()}.
// ---- the room capability's lazy WebSocket (runtime/types/room.d.ts) ----
// One WebSocket per open document, opened only when the page calls `window.claude.use("room")`.
// The shell keeps the reconnect token to itself and closes the socket immediately when the frame
// reloads, moves versions, or loses access.
const ROOM_RETRY_MIN_MS = 500;
const ROOM_RETRY_MAX_MS = 15_000;
const ROOM_PING_MS = 25_000;

export function startBridge(
  frame,
  base,
  linkInFrame,
  { onPublished, onMoveToLive, declineCooldownMs, onComments, onInit, onManagePermissions, onConsentChanged, onDictationState, onSensorsChanged },
) {
  let session = null; // {port, version, ready, init, base, publishes, revoked, room, samples, ttsCalls, dictation, dictationCalls, consents}: the channel of the document now in the frame
  let loadsSinceHello = 0;
  const publishing = new Set(); // publishes on their way, from any document
  let saving = false; // a save is being checked or asked about: the dialog serves one at a time
  let closeDialog = null; // closes the save dialog while it is open
  let closeConsentDialog = null; // closes the consent dialog while it is open (with an optional returnValue)
  let consentModalQueue = Promise.resolve(); // serializes #folio-consent-dialog so concurrent capabilities never overwrite each other's DOM
  let askAgainAt = 0; // when a page that was declined a save may ask again (Date.now())
  let consentAskAgainAt = 0; // when a page whose consent dialog was cancelled may ask again
  let managing = false; // a page-initiated permissions.manage() dialog is open
  let manageAgainAt = 0; // cooldown after permissions.manage() closes, stopping modal-spam loops
  let lastFlush = 0;
  const flushing = new Map(); // id of a flush request -> the function that settles it
  const sensors = createSensorController({
    base,
    isCurrentSession: (mine) => session === mine,
    promptConsent: (mine, cap, signal) => promptConsent(mine, cap, signal),
    onSensorsChanged,
  });

  function closeSamples(mine) {
    if (!mine?.samples) return;
    for (const ctrl of mine.samples.values()) ctrl.abort();
    mine.samples.clear();
  }

  function closeTts(mine) {
    if (!mine?.ttsCalls) return;
    for (const ctrl of mine.ttsCalls.values()) ctrl.abort();
    mine.ttsCalls.clear();
  }

  function closeMcp(mine) {
    if (!mine?.mcpCalls) return;
    for (const ctrl of mine.mcpCalls) ctrl.abort();
    mine.mcpCalls.clear();
  }

  function releaseMic(d) {
    if (!d) return;
    if (d.maxTimer !== null) {
      clearTimeout(d.maxTimer);
      d.maxTimer = null;
    }
    const rec = d.recorder;
    d.recorder = null;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // ignore teardown errors
      }
    }
    const stream = d.stream;
    d.stream = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore track teardown errors
        }
      }
    }
  }

  function cancelActiveDictation(mine, reason) {
    const d = mine?.dictation;
    if (!d) return;
    mine.dictation = null;
    d.cancelReason = reason;
    d.state = "ended";
    d.startAbort?.abort();
    d.uploadController?.abort(reason);
    releaseMic(d);
    d.chunks.length = 0;
    if (session === mine) onDictationState?.("idle");
    if (session === mine && !mine.revoked && d.notifiedStart) {
      mine.port.postMessage({ push: "dictation:done", data: { sessionId: d.sessionId, ok: false, error: reason } });
    }
    d.resolveDone?.({ ok: false, error: reason });
  }

  function closeDictation(mine, reason = { code: "aborted", message: "dictation was cancelled" }) {
    if (!mine) return;
    if (mine.dictationCalls) {
      for (const ctrl of mine.dictationCalls.values()) ctrl.abort(reason);
      mine.dictationCalls.clear();
    }
    cancelActiveDictation(mine, reason);
  }

  function closeRoom(mine, revoked = false) {
    const state = mine?.room;
    if (!state) return;
    mine.room = null;
    state.closed = true;
    state.connected = false;
    clearTimeout(state.retryTimer);
    clearInterval(state.pingTimer);
    state.retryTimer = null;
    state.pingTimer = null;
    const ws = state.ws;
    state.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, "closed");
      } catch {
        // already closing
      }
    }
    const err = revoked
      ? { code: "revoked", message: "this view's access was withdrawn" }
      : { code: "upstream_error", message: "room connection closed" };
    for (const resolve of state.pending.values()) resolve({ ok: false, error: err });
    state.pending.clear();
  }

  function resolveRoomPending(state, reqId, result) {
    if (typeof reqId !== "string") return;
    const resolve = state.pending.get(reqId);
    if (!resolve) return;
    state.pending.delete(reqId);
    resolve(result);
  }

  function revokeRoom(mine, message = "access to this room was withdrawn") {
    if (mine.roomRevoked) return;
    mine.roomRevoked = true;
    closeRoom(mine, true);
    if (session === mine && !mine.revoked) {
      mine.port.postMessage({ push: "room", data: { type: "revoked", message } });
    }
  }

  function markRoomDisconnected(mine, state) {
    if (!state.connected) return;
    state.connected = false;
    if (!state.closed && session === mine && !mine.revoked && !mine.roomRevoked) {
      mine.port.postMessage({ push: "room", data: { type: "connection", connected: false } });
    }
  }

  function scheduleRoomRetry(mine, state) {
    if (state.closed || session !== mine || mine.revoked || mine.roomRevoked || state.retryTimer !== null) return;
    const delay = state.retryMs;
    state.retryMs = Math.min(ROOM_RETRY_MAX_MS, state.retryMs * 2);
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      openRoomSocket(mine, state);
    }, delay);
  }

  function openRoomSocket(mine, state) {
    if (state.closed || session !== mine || mine.revoked || mine.roomRevoked) return;
    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    const qs = new URLSearchParams({ v: String(mine.version) });
    if (state.reconnectToken) qs.set("token", state.reconnectToken);
    const ws = new WebSocket(`${wsProto}//${location.host}${base}/room?${qs.toString()}`);
    state.ws = ws;
    let opened = false;

    ws.addEventListener("open", () => {
      if (state.ws !== ws || state.closed || session !== mine) {
        try { ws.close(1000, "stale"); } catch {}
        return;
      }
      opened = true;
      state.retryMs = ROOM_RETRY_MIN_MS;
      state.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ type: "ping" })); } catch {}
        }
      }, ROOM_PING_MS);
    });

    ws.addEventListener("message", (ev) => {
      if (state.ws !== ws || state.closed || session !== mine || typeof ev.data !== "string") return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      switch (msg.type) {
        case "welcome":
          if (typeof msg.reconnectToken === "string") state.reconnectToken = msg.reconnectToken;
          state.connected = true;
          mine.port.postMessage({ push: "room", data: { type: "welcome", peer: msg.peer, peers: msg.peers } });
          return;
        case "ack":
          resolveRoomPending(state, msg.reqId, { ok: true, value: null });
          return;
        case "joined":
          resolveRoomPending(state, msg.reqId, { ok: true, value: { name: msg.name, peers: msg.peers } });
          return;
        case "left":
          resolveRoomPending(state, msg.reqId, { ok: true, value: null });
          return;
        case "error": {
          const code = typeof msg.code === "string" ? msg.code : "upstream_error";
          const message = typeof msg.message === "string" ? msg.message : "room error";
          resolveRoomPending(state, msg.reqId, { ok: false, error: { code, message } });
          if (code === "revoked") revokeRoom(mine, message);
          return;
        }
        case "revoked":
          revokeRoom(mine, typeof msg.message === "string" ? msg.message : undefined);
          return;
        case "event":
        case "peer_joined":
        case "peer_updated":
        case "peer_left":
          mine.port.postMessage({ push: "room", data: msg });
          return;
        case "pong":
          return;
      }
    });

    ws.addEventListener("close", (ev) => {
      if (state.ws !== ws) return;
      clearInterval(state.pingTimer);
      state.pingTimer = null;
      state.ws = null;
      if (ev.code === 4003) {
        revokeRoom(mine);
        return;
      }
      markRoomDisconnected(mine, state);
      const err = { code: "upstream_error", message: "room connection closed" };
      for (const resolve of state.pending.values()) resolve({ ok: false, error: err });
      state.pending.clear();
      if (state.closed || session !== mine || mine.revoked || mine.roomRevoked) return;
      if (!opened) {
        // The upgrade never succeeded: probe runtime init so permanent 404/403/401 stops retrying.
        api(`${base}/runtime?v=${mine.version}`).then((init) => {
          if (state.closed || session !== mine || mine.revoked || mine.roomRevoked) return;
          if (!Array.isArray(init?.serve) || !init.serve.includes("room")) {
            revokeRoom(mine, "room is no longer declared on this artifact");
          } else {
            scheduleRoomRetry(mine, state);
          }
        }, (probeErr) => {
          if (state.closed || session !== mine || mine.revoked || mine.roomRevoked) return;
          if (probeErr instanceof ApiError && probeErr.status === 404) {
            revoke(mine);
          } else if (probeErr instanceof ApiError && probeErr.status === 401) {
            revokeRoom(mine, "your sign-in session ended");
          } else {
            scheduleRoomRetry(mine, state);
          }
        });
        return;
      }
      scheduleRoomRetry(mine, state);
    });
  }

  function roomCall(mine, method, args) {
    if (!mine.init.serve.includes("room")) return { ok: false, error: capabilityNotGranted("room") };
    if (mine.revoked || mine.roomRevoked) return { ok: false, error: { code: "revoked", message: "this view's access was withdrawn" } };
    if (!mine.room) {
      mine.room = {
        ws: null, connected: false, reconnectToken: null,
        retryMs: ROOM_RETRY_MIN_MS, retryTimer: null, pingTimer: null,
        reqSeq: 0, pending: new Map(), closed: false,
      };
      openRoomSocket(mine, mine.room);
    }
    const state = mine.room;
    if (method === "connect") return { ok: true, value: null };
    if (!state.connected || !state.ws || state.ws.readyState !== WebSocket.OPEN) {
      markRoomDisconnected(mine, state);
      return { ok: false, error: { code: "upstream_error", message: "room is not connected" } };
    }
    const reqId = `r${++state.reqSeq}`;
    let frame;
    if (method === "emit") {
      frame = { type: "emit", reqId, room: args[0] ?? null, topic: args[1], ...(args.length >= 3 ? { data: args[2] } : {}) };
    } else if (method === "presence") {
      frame = { type: "presence", reqId, room: args[0] ?? null, patch: args[1] };
    } else if (method === "join") {
      frame = { type: "join", reqId, name: args[0] };
    } else if (method === "leave") {
      frame = { type: "leave", reqId, name: args[0] };
    } else {
      return { ok: false, error: { code: "invalid_argument", message: `unknown room method ${String(method)}` } };
    }
    return new Promise((resolve) => {
      state.pending.set(reqId, resolve);
      try {
        state.ws.send(JSON.stringify(frame));
      } catch {
        state.pending.delete(reqId);
        markRoomDisconnected(mine, state);
        resolve({ ok: false, error: { code: "upstream_error", message: "room send failed" } });
      }
    });
  }

  // An answer still on its way to the closed port goes nowhere: that document is gone, and so is its question.
  function end() {
    closeRoom(session, false);
    closeSamples(session);
    closeTts(session);
    closeMcp(session);
    closeDictation(session, { code: "aborted", message: "dictation was cancelled" });
    sensors.closeAll(session, { code: "aborted", message: "sensor session was cancelled" });
    session?.port.close();
    session = null;
    closeDialog?.();
    closeConsentDialog?.("aborted");
  }

  // ---- consent prompt & sample/tts capabilities (runtime/types/sample.d.ts, tts.d.ts, permissions.d.ts) ----

  function formatConsentDetail(cap, detail) {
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

  function showConsentDialog(cap, detail) {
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
        closeConsentDialog = null;
        resolve(dialog.returnValue || "cancel");
      };
      dialog.addEventListener("close", closed);
      closeConsentDialog = (reason = "cancel") => dialog.close(reason);
      try {
        dialog.showModal();
      } catch (err) {
        dialog.removeEventListener("close", closed);
        closeConsentDialog = null;
        reject(err);
      }
    });
  }

  // Ensures a single consent dialog per (document, capability) at a time, and serializes access to
  // the shared #folio-consent-dialog across capabilities (e.g. parallel sample + tts calls) so one
  // capability never overwrites another's open modal text. Concurrent callers for the same capability
  // share one decision, and an individual AbortSignal unblocks immediately.
  function promptConsent(mine, cap, signal = null) {
    if (signal?.aborted) return Promise.resolve("aborted");
    let entry = mine.consents.get(cap);
    if (!entry) {
      const state = { waiters: 0, promise: null, active: false };
      const runInsideModal = async () => {
        if (session !== mine || state.waiters <= 0) return "aborted";
        let info;
        try {
          const res = await api(`${base}/permissions?v=${mine.version}`);
          info = res.permissions?.find((p) => p.capability === cap) ?? null;
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) return "revoked";
          return "unavailable";
        }
        if (!info) return "unavailable";
        if (info.state === "granted" || info.state === "denied") return info.state;
        if (Date.now() < consentAskAgainAt) return "prompt";
        if (session !== mine || state.waiters <= 0) return "aborted";
        state.active = true;
        let choice;
        try {
          choice = await showConsentDialog(cap, info.detail);
        } catch {
          return "prompt";
        } finally {
          state.active = false;
        }
        if (session !== mine || choice === "aborted") return "aborted";
        if (choice === "granted" || choice === "denied") {
          try {
            await api(`${base}/permissions/${encodeURIComponent(cap)}`, { method: "PUT", body: { state: choice } });
            onConsentChanged?.();
            return choice;
          } catch {
            return "prompt";
          }
        }
        consentAskAgainAt = Date.now() + declineCooldownMs;
        return "prompt";
      };
      const queued = consentModalQueue.then(runInsideModal, runInsideModal);
      consentModalQueue = queued.then(() => {}, () => {});
      state.promise = queued.finally(() => {
        if (mine.consents.get(cap) === state) mine.consents.delete(cap);
      });
      mine.consents.set(cap, state);
      entry = state;
    }

    entry.waiters++;
    const releaseWaiter = () => {
      entry.waiters--;
      if (entry.waiters <= 0 && entry.active && mine.consents.get(cap) === entry) {
        mine.consents.delete(cap);
        closeConsentDialog?.("aborted");
      }
    };

    if (!signal) {
      return entry.promise.finally(releaseWaiter);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        releaseWaiter();
        resolve(val);
      };
      const onAbort = () => done("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(done);
    });
  }

  async function permissionsRequest(mine, version, args) {
    if (args.length > 1) return { ok: false, error: { code: "invalid_argument", message: "request takes an array of capability names, or nothing" } };
    const names = args.length === 0 ? null : args[0];
    if (names !== null && (!Array.isArray(names) || !names.every((n) => typeof n === "string"))) {
      return { ok: false, error: { code: "invalid_argument", message: "request takes an array of capability names, or nothing" } };
    }
    const { value: states } = await api(`${base}/runtime`, {
      method: "POST",
      body: { v: version, cap: "permissions", method: "request", args },
    });
    const out = { ...states };
    const askList = [...new Set(names === null ? Object.keys(out) : names)];
    for (const cap of askList) {
      if (!Object.hasOwn(out, cap) || out[cap] !== "prompt") continue;
      if (session !== mine) break;
      const decision = await promptConsent(mine, cap);
      out[cap] = decision === "aborted" ? "prompt" : decision;
    }
    return { ok: true, value: out };
  }

  // Line-by-line SSE parser handling both LF and CRLF, arbitrary chunk splits, and EOF flush.
  async function readSampleStream(mine, callId, res) {
    if (!res.body) return refusal("upstream_error", "the model stream had no body");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let tail = "";
    let eventName = "message";
    let dataLines = [];
    let result = null;
    let streamErr = null;

    const flushEvent = () => {
      if (dataLines.length === 0) {
        eventName = "message";
        return;
      }
      const raw = dataLines.join("\n");
      const name = eventName;
      eventName = "message";
      dataLines = [];
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (name === "delta" && session === mine) {
        mine.port.postMessage({ push: "sample:chunk", data: { callId, delta: parsed.delta, text: parsed.text } });
      } else if (name === "done") {
        result = parsed;
      } else if (name === "error") {
        streamErr = parsed;
      }
    };

    const feedLine = (rawLine) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line === "") {
        flushEvent();
      } else if (line.startsWith(":")) {
        // comment / keepalive
      } else if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        const text = (value ? decoder.decode(value, { stream: !done }) : "") + (done ? decoder.decode() : "");
        tail += text;
        let nl;
        while ((nl = tail.indexOf("\n")) !== -1) {
          feedLine(tail.slice(0, nl));
          tail = tail.slice(nl + 1);
        }
        if (done) {
          if (tail.length > 0) feedLine(tail);
          flushEvent();
          break;
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (streamErr) return { ok: false, error: { code: streamErr.code ?? "upstream_error", message: streamErr.message ?? "sample failed" } };
    if (result) return { ok: true, value: result };
    return refusal("upstream_error", "the model stream ended unexpectedly");
  }

  async function sampleCall(mine, method, args) {
    if (method === "abort") {
      const [callId] = args;
      if (typeof callId === "string") {
        mine.samples.get(callId)?.abort();
        mine.samples.delete(callId);
      }
      return { ok: true, value: null };
    }
    if (method !== "complete" && method !== "stream") {
      return refusal("invalid_argument", `unknown sample method ${String(method)}`);
    }
    if (!mine.init.serve.includes("sample")) return { ok: false, error: capabilityNotGranted("sample") };
    const [callId, payload] = args;
    if (typeof callId !== "string" || !isPlainObject(payload)) {
      return refusal("invalid_argument", "sample expects a request object");
    }
    const stream = method === "stream";
    const sendOnce = async (controller) => {
      const res = await fetch(`${base}/sample?v=${mine.version}`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          Accept: stream ? "text/event-stream" : "application/json",
        },
        body: JSON.stringify({ ...payload, stream }),
        signal: controller.signal,
      });
      if (res.type === "opaqueredirect" || res.status === 401) {
        notifySignedOut();
        return { kind: "error", error: { code: "unavailable", message: "Your sign-in expired" } };
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        const err = data?.error ?? { code: "upstream_error", message: res.statusText || `HTTP ${res.status}` };
        if (res.status === 404 && (err.code === "not_found" || err.code === "revoked")) {
          return { kind: "error", error: { code: "revoked", message: "this view's access was withdrawn" } };
        }
        if (res.status === 413 || err.code === "too_large") {
          return { kind: "error", error: { code: "invalid_argument", message: err.message ?? "request body is too large" } };
        }
        return { kind: "error", error: { code: err.code ?? "upstream_error", message: err.message ?? "sample failed" } };
      }
      if (stream) {
        const streamed = await readSampleStream(mine, callId, res);
        return streamed.ok ? { kind: "ok", value: streamed.value } : { kind: "error", error: streamed.error };
      }
      const data = await res.json();
      return { kind: "ok", value: data };
    };

    const controller = new AbortController();
    mine.samples.set(callId, controller);
    try {
      let outcome = await sendOnce(controller);
      if (outcome.kind === "error" && outcome.error.code === "consent_required") {
        if (controller.signal.aborted || session !== mine) {
          return refusal("aborted", "the request was cancelled");
        }
        const decision = await promptConsent(mine, "sample", controller.signal);
        if (controller.signal.aborted || session !== mine || decision === "aborted") {
          return refusal("aborted", "the request was cancelled");
        }
        if (decision !== "granted") {
          return refusal("not_granted", decision === "denied" ? "model access was denied for this page" : "the viewer declined model access");
        }
        outcome = await sendOnce(controller);
      }
      return outcome.kind === "ok" ? { ok: true, value: outcome.value } : { ok: false, error: outcome.error };
    } catch (err) {
      if (controller.signal.aborted || err?.name === "AbortError") {
        return refusal("aborted", "the request was cancelled");
      }
      return refusal("unavailable", String(err?.message ?? err));
    } finally {
      mine.samples.delete(callId);
    }
  }

  async function ttsCall(mine, method, args) {
    if (method === "abort") {
      const [callId] = args;
      if (typeof callId === "string") {
        mine.ttsCalls.get(callId)?.abort();
        mine.ttsCalls.delete(callId);
      }
      return { ok: true, value: null };
    }
    if (method !== "synthesize") {
      return refusal("invalid_argument", `unknown tts method ${String(method)}`);
    }
    if (!mine.init.serve.includes("tts")) return { ok: false, error: capabilityNotGranted("tts") };
    const [callId, payload] = args;
    if (typeof callId !== "string" || !isPlainObject(payload)) {
      return refusal("invalid_argument", "tts expects a request object");
    }
    const sendOnce = async (controller) => {
      const res = await fetch(`${base}/tts?v=${mine.version}`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: { "Content-Type": "application/json", Accept: "audio/*, application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (res.type === "opaqueredirect" || res.status === 401) {
        notifySignedOut();
        return { kind: "error", error: { code: "unavailable", message: "Your sign-in expired" } };
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        const err = data?.error ?? { code: "upstream_error", message: res.statusText || `HTTP ${res.status}` };
        if (res.status === 404 && (err.code === "not_found" || err.code === "revoked")) {
          return { kind: "error", error: { code: "revoked", message: "this view's access was withdrawn" } };
        }
        if (res.status === 413 || err.code === "too_large") {
          return { kind: "error", error: { code: "invalid_argument", message: err.message ?? "request body is too large" } };
        }
        return { kind: "error", error: { code: err.code ?? "upstream_error", message: err.message ?? "tts failed" } };
      }
      const blob = await res.blob();
      const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() || blob.type || "audio/mpeg";
      const voice = res.headers.get("x-folio-voice") || "";
      return { kind: "ok", value: { blob, contentType, voice } };
    };

    const controller = new AbortController();
    mine.ttsCalls.set(callId, controller);
    try {
      let outcome = await sendOnce(controller);
      if (outcome.kind === "error" && outcome.error.code === "consent_required") {
        if (controller.signal.aborted || session !== mine) {
          return refusal("aborted", "the request was cancelled");
        }
        const decision = await promptConsent(mine, "tts", controller.signal);
        if (controller.signal.aborted || session !== mine || decision === "aborted") {
          return refusal("aborted", "the request was cancelled");
        }
        if (decision !== "granted") {
          return refusal("not_granted", decision === "denied" ? "speech synthesis was denied for this page" : "the viewer declined speech synthesis");
        }
        outcome = await sendOnce(controller);
      }
      return outcome.kind === "ok" ? { ok: true, value: outcome.value } : { ok: false, error: outcome.error };
    } catch (err) {
      if (controller.signal.aborted || err?.name === "AbortError") {
        return refusal("aborted", "the request was cancelled");
      }
      return refusal("unavailable", String(err?.message ?? err));
    } finally {
      mine.ttsCalls.delete(callId);
    }
  }

  // ---- dictation capability (runtime/types/dictation.d.ts) ----
  // The shell owns getUserMedia + MediaRecorder (the opaque iframe has Permissions-Policy: microphone=())
  // and uploads recorded or provided audio Blobs to POST /api/artifacts/:id/dictation.

  async function uploadDictationAudio(mine, blob, opts, controller) {
    const form = new FormData();
    const mime = (blob.type || "").split(";")[0].trim();
    form.append("file", blob, "dictation.audio");
    if (mime !== "") form.append("content_type", mime);
    if (opts.language) form.append("language", opts.language);
    if (opts.prompt) form.append("prompt", opts.prompt);
    const res = await fetch(`${base}/dictation?v=${mine.version}`, {
      method: "POST",
      credentials: "same-origin",
      redirect: "manual",
      headers: { Accept: "application/json" },
      body: form,
      signal: controller.signal,
    });
    if (res.type === "opaqueredirect" || res.status === 401) {
      notifySignedOut();
      return { kind: "error", error: { code: "unavailable", message: "Your sign-in expired" } };
    }
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      const err = data?.error ?? { code: "upstream_error", message: res.statusText || `HTTP ${res.status}` };
      if (res.status === 404 && (err.code === "not_found" || err.code === "revoked")) {
        return { kind: "error", error: { code: "revoked", message: "this view's access was withdrawn" } };
      }
      if (res.status === 413 || err.code === "too_large") {
        return { kind: "error", error: { code: "invalid_argument", message: err.message ?? "audio upload is too large" } };
      }
      return { kind: "error", error: { code: err.code ?? "upstream_error", message: err.message ?? "dictation failed" } };
    }
    const data = await res.json();
    return { kind: "ok", value: data };
  }

  function finishDictation(mine, d) {
    if (!d || d.state !== "recording") return d?.donePromise ?? Promise.resolve(refusal("invalid_argument", "no active dictation session"));
    d.state = "transcribing";
    if (d.maxTimer !== null) {
      clearTimeout(d.maxTimer);
      d.maxTimer = null;
    }
    onDictationState?.("transcribing");
    if (session === mine && !mine.revoked) {
      mine.port.postMessage({ push: "dictation:state", data: { sessionId: d.sessionId, state: "transcribing" } });
    }
    const rec = d.recorder;
    const stopWait = rec && rec.state !== "inactive"
      ? new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(safety);
            resolve();
          };
          const safety = setTimeout(finish, 2000);
          rec.addEventListener("stop", finish, { once: true });
          rec.addEventListener("error", finish, { once: true });
          try {
            rec.stop();
          } catch {
            finish();
          }
        })
      : Promise.resolve();

    void stopWait.then(async () => {
      releaseMic(d);
      if (d.cancelReason || session !== mine || mine.revoked || mine.dictation !== d) {
        return;
      }
      const chunks = d.chunks.splice(0, d.chunks.length);
      const mime = d.mimeType || chunks[0]?.type || "audio/webm";
      const blob = new Blob(chunks, { type: mime });
      let outcome;
      if (blob.size === 0) {
        outcome = refusal("invalid_argument", "no audio was captured");
      } else {
        const controller = new AbortController();
        d.uploadController = controller;
        try {
          const uploaded = await uploadDictationAudio(mine, blob, { language: d.language, prompt: d.prompt }, controller);
          outcome = uploaded.kind === "ok" ? { ok: true, value: uploaded.value } : { ok: false, error: uploaded.error };
        } catch (err) {
          if (controller.signal.aborted || err?.name === "AbortError") {
            outcome = { ok: false, error: d.cancelReason ?? { code: "aborted", message: "dictation was cancelled" } };
          } else {
            outcome = refusal("unavailable", String(err?.message ?? err));
          }
        }
      }
      if (mine.dictation === d) {
        mine.dictation = null;
        d.state = "ended";
        onDictationState?.("idle");
        if (session === mine && !mine.revoked) {
          mine.port.postMessage({ push: "dictation:done", data: { sessionId: d.sessionId, ...outcome } });
        }
        d.resolveDone(outcome);
      }
    });

    return d.donePromise;
  }

  function validateDictationOpts(opts, allowMaxDuration) {
    if (opts === undefined) return { language: undefined, prompt: undefined, maxDurationMs: DICTATION_DEFAULT_MAX_MS };
    if (!isPlainObject(opts)) return null;
    const allowed = allowMaxDuration ? ["language", "prompt", "maxDurationMs"] : ["language", "prompt"];
    if (!onlyKeys(opts, allowed)) return null;
    if (opts.language !== undefined && typeof opts.language !== "string") return null;
    if (opts.prompt !== undefined && typeof opts.prompt !== "string") return null;
    let maxDurationMs = DICTATION_DEFAULT_MAX_MS;
    if (allowMaxDuration && opts.maxDurationMs !== undefined) {
      if (typeof opts.maxDurationMs !== "number" || !Number.isFinite(opts.maxDurationMs)) return null;
      if (opts.maxDurationMs < DICTATION_MIN_MS || opts.maxDurationMs > DICTATION_MAX_MS) return null;
      maxDurationMs = Math.round(opts.maxDurationMs);
    }
    return { language: opts.language, prompt: opts.prompt, maxDurationMs };
  }

  async function dictationCall(mine, method, args) {
    if (method === "abort") {
      const [callId] = args;
      if (typeof callId === "string") {
        mine.dictationCalls.get(callId)?.abort();
        mine.dictationCalls.delete(callId);
      }
      return { ok: true, value: null };
    }
    if (method === "cancel") {
      const [sessionId] = args;
      if (mine.dictation && (sessionId === undefined || mine.dictation.sessionId === sessionId)) {
        cancelActiveDictation(mine, { code: "aborted", message: "dictation was cancelled" });
      }
      return { ok: true, value: null };
    }
    if (method === "stop") {
      const [sessionId] = args;
      if (!mine.dictation || (typeof sessionId === "string" && mine.dictation.sessionId !== sessionId)) {
        return { ok: true, value: null };
      }
      void finishDictation(mine, mine.dictation);
      return { ok: true, value: null };
    }
    if (!mine.init.serve.includes("dictation")) return { ok: false, error: capabilityNotGranted("dictation") };
    if (mine.revoked) return refusal("revoked", "this view's access was withdrawn");

    if (method === "start") {
      const [sessionId, rawOpts] = args;
      if (typeof sessionId !== "string" || sessionId === "") {
        return refusal("invalid_argument", "dictation start requires a session id");
      }
      const parsed = validateDictationOpts(rawOpts, true);
      if (parsed === null) {
        return refusal("invalid_argument", "dictation options must be {language?, prompt?, maxDurationMs? (1000-300000)}");
      }
      if (mine.dictation !== null) {
        return refusal("rate_limited", "a dictation session is already active");
      }

      let resolveDone;
      const donePromise = new Promise((resolve) => {
        resolveDone = resolve;
      });
      const d = {
        sessionId,
        language: parsed.language,
        prompt: parsed.prompt,
        state: "starting",
        notifiedStart: false,
        startAbort: new AbortController(),
        stream: null,
        recorder: null,
        chunks: [],
        mimeType: "",
        maxTimer: null,
        uploadController: null,
        donePromise,
        resolveDone,
        cancelReason: null,
      };
      mine.dictation = d;

      const failStart = (code, message) => {
        const owned = session === mine && mine.dictation === d;
        if (owned) mine.dictation = null;
        d.state = "ended";
        releaseMic(d);
        if (owned) onDictationState?.("idle");
        return refusal(code, message);
      };

      // Check per-artifact consent and whether a transcription endpoint is configured BEFORE opening the mic.
      const fetchDictationInfo = async () => {
        const res = await api(`${base}/permissions?v=${mine.version}`);
        return res.permissions?.find((p) => p.capability === "dictation") ?? null;
      };
      let info;
      try {
        info = await fetchDictationInfo();
      } catch (err) {
        if (d.cancelReason) return { ok: false, error: d.cancelReason };
        if (err instanceof ApiError && err.status === 404) return failStart("revoked", "this view's access was withdrawn");
        return failStart("unavailable", String(err?.message ?? err));
      }
      if (d.cancelReason || session !== mine || mine.dictation !== d) {
        return failStart(d.cancelReason?.code ?? "aborted", d.cancelReason?.message ?? "dictation was cancelled");
      }
      if (!info) return failStart("unavailable", "dictation is not available on this view");
      if (info.state === "denied") return failStart("not_granted", "dictation was denied for this page");
      if (info.state === "prompt") {
        const decision = await promptConsent(mine, "dictation", d.startAbort.signal);
        if (d.cancelReason || session !== mine || mine.dictation !== d || decision === "aborted") {
          return failStart(d.cancelReason?.code ?? "aborted", d.cancelReason?.message ?? "dictation was cancelled");
        }
        if (decision !== "granted") {
          return failStart("not_granted", decision === "denied" ? "dictation was denied for this page" : "the viewer declined dictation");
        }
        // Re-fetch so a transcription endpoint configured in another tab while the prompt was open is seen.
        try {
          info = await fetchDictationInfo();
        } catch (err) {
          if (d.cancelReason) return { ok: false, error: d.cancelReason };
          if (err instanceof ApiError && err.status === 404) return failStart("revoked", "this view's access was withdrawn");
          return failStart("unavailable", String(err?.message ?? err));
        }
        if (d.cancelReason || session !== mine || mine.dictation !== d) {
          return failStart(d.cancelReason?.code ?? "aborted", d.cancelReason?.message ?? "dictation was cancelled");
        }
        if (!info || info.state !== "granted") {
          return failStart("not_granted", "dictation was revoked for this page");
        }
      }
      if (!info.detail?.configured) {
        return failStart("unavailable", "no transcription model is configured; configure one in Settings → Models");
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== "function") {
        return failStart("unavailable", "microphone recording is not available in this browser context");
      }

      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        if (d.cancelReason) return failStart(d.cancelReason.code, d.cancelReason.message);
        const name = err?.name ?? "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
          return failStart("not_granted", "microphone access was denied by the browser");
        }
        if (name === "NotFoundError" || name === "DevicesNotFoundError") {
          return failStart("unavailable", "no microphone was found");
        }
        return failStart("unavailable", err instanceof Error ? err.message : "microphone could not be opened");
      }

      if (d.cancelReason || session !== mine || mine.revoked || mine.dictation !== d) {
        for (const t of stream.getTracks()) {
          try { t.stop(); } catch {}
        }
        return failStart(d.cancelReason?.code ?? "aborted", d.cancelReason?.message ?? "dictation was cancelled");
      }

      d.stream = stream;
      const chosenMime = RECORDER_MIMES.find((m) => typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(m)) ?? "";
      let recorder;
      try {
        recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      } catch (err) {
        return failStart("unavailable", err instanceof Error ? err.message : "could not start audio recorder");
      }
      d.recorder = recorder;
      d.mimeType = recorder.mimeType || chosenMime || "audio/webm";
      recorder.addEventListener("dataavailable", (ev) => {
        if (ev.data && ev.data.size > 0 && d.cancelReason === null) {
          d.chunks.push(ev.data);
        }
      });
      recorder.addEventListener("error", () => {
        if (mine.dictation === d && d.state === "recording") {
          cancelActiveDictation(mine, { code: "unavailable", message: "audio recording failed" });
        }
      });
      for (const track of stream.getAudioTracks()) {
        track.addEventListener("ended", () => {
          if (mine.dictation === d && d.state === "recording") {
            if (d.chunks.length > 0) void finishDictation(mine, d);
            else cancelActiveDictation(mine, { code: "unavailable", message: "microphone disconnected" });
          }
        }, { once: true });
      }
      try {
        recorder.start(250);
      } catch (err) {
        return failStart("unavailable", err instanceof Error ? err.message : "could not start audio recording");
      }

      d.state = "recording";
      d.notifiedStart = true;
      d.maxTimer = setTimeout(() => {
        if (mine.dictation === d && d.state === "recording") void finishDictation(mine, d);
      }, parsed.maxDurationMs);
      onDictationState?.("recording");
      return { ok: true, value: { sessionId, state: "recording" } };
    }

    if (method === "transcribe") {
      const [callId, blob, rawOpts] = args;
      if (typeof callId !== "string" || !(blob instanceof Blob)) {
        return refusal("invalid_argument", "transcribe expects an audio Blob");
      }
      if (blob.size === 0) return refusal("invalid_argument", "audio must be non-empty");
      const parsed = validateDictationOpts(rawOpts, false);
      if (parsed === null) {
        return refusal("invalid_argument", "transcribe options must be {language?, prompt?}");
      }
      const controller = new AbortController();
      const abortError = () => {
        const r = controller.signal.reason;
        if (r && typeof r === "object" && typeof r.code === "string" && typeof r.message === "string") {
          return { ok: false, error: r };
        }
        return refusal("aborted", "the request was cancelled");
      };
      mine.dictationCalls.set(callId, controller);
      try {
        let outcome = await uploadDictationAudio(mine, blob, parsed, controller);
        if (outcome.kind === "error" && outcome.error.code === "consent_required") {
          if (controller.signal.aborted || session !== mine) return abortError();
          const decision = await promptConsent(mine, "dictation", controller.signal);
          if (controller.signal.aborted || session !== mine || decision === "aborted") return abortError();
          if (decision !== "granted") {
            return refusal("not_granted", decision === "denied" ? "dictation was denied for this page" : "the viewer declined dictation");
          }
          outcome = await uploadDictationAudio(mine, blob, parsed, controller);
        }
        return outcome.kind === "ok" ? { ok: true, value: outcome.value } : { ok: false, error: outcome.error };
      } catch (err) {
        if (controller.signal.aborted || err?.name === "AbortError") return abortError();
        return refusal("unavailable", String(err?.message ?? err));
      } finally {
        mine.dictationCalls.delete(callId);
      }
    }

    return refusal("invalid_argument", `unknown dictation method ${String(method)}`);
  }

  // Resolves true when the viewer presses Save. Cancel, Escape and the document going away all leave
  // the dialog's return value empty, which is no.
  function askToSave(filename, size) {
    const dialog = document.getElementById("folio-save-dialog");
    document.getElementById("folio-save-name").textContent = filename;
    document.getElementById("folio-save-size").textContent = `(${fileSize(size)})`;
    dialog.returnValue = "";
    return new Promise((resolve, reject) => {
      const closed = () => {
        dialog.removeEventListener("close", closed);
        closeDialog = null;
        resolve(dialog.returnValue === "save");
      };
      dialog.addEventListener("close", closed);
      closeDialog = () => dialog.close("");
      try {
        dialog.showModal();
      } catch (err) {
        // The dialog never opened: leave no listener to fire for a later one, and no close to call.
        dialog.removeEventListener("close", closed);
        closeDialog = null;
        reject(err);
      }
    });
  }

  async function save(mine, args) {
    if (!mine.init.serve.includes("downloads")) return { ok: false, error: capabilityNotGranted("downloads") };
    const [req] = args;
    const blob = args.length === 1 && isPlainObject(req) && onlyKeys(req, ["filename", "data", "request"]) && typeof req.filename === "string"
      ? dataBlob(req.data) : null;
    if (blob === null || blob.size === 0 || (req.request !== undefined && typeof req.request !== "string")) {
      return refusal("bad_request", "save takes {filename: string, data: non-empty string, Blob, ArrayBuffer or view}");
    }
    // Folio asks the page for no export, so any token it names is one it was never given.
    if (req.request !== undefined) return refusal("request_unknown", "no export request is open for this page");
    if (saving) return refusal("rate_limited", "a save is already waiting for the viewer");
    if (Date.now() < askAgainAt) return refusal("rate_limited", "the viewer just declined a save: wait before asking again");
    saving = true; // taken before anything is awaited, so a second save cannot slip in beside this one
    try {
      let filename, type;
      try {
        ({ filename, type } = await api(`${base}/downloads/check?v=${mine.version}`, { method: "POST", body: { filename: req.filename, size: blob.size } }));
      } catch (err) {
        const detail = err instanceof ApiError ? err.detail : { code: "", message: String(err?.message ?? err) };
        return refusal(DOWNLOAD_CODES.has(detail.code) ? detail.code : "unavailable", detail.message);
      }
      if (session !== mine) return refusal("unavailable", "the page that asked is gone");
      let accepted;
      try {
        accepted = await askToSave(filename, blob.size);
      } catch {
        return refusal("unavailable", "the viewer could not be asked");
      }
      if (!accepted) {
        if (session === mine) askAgainAt = Date.now() + declineCooldownMs; // not when the document left
        return refusal("declined", "the viewer declined the save");
      }
      startDownload(filename, type, blob);
      return { ok: true, value: { status: "saved" } };
    } finally {
      saving = false;
    }
  }

  // The version a files publish from this document builds on starts as the one it was served, then
  // moves to each version it makes; only the document that published hears of it. A document's
  // publishes go one at a time, in the order it made them, each built when its turn comes, so a save
  // builds on the one before it rather than conflicting with it. One still queued when its document
  // goes is dropped unsent: nobody is there to hear its answer, and the page that asked never saw it land.
  async function publish(mine, args) {
    if (session !== mine) return refusal("unavailable", "the page that asked is gone");
    if (!mine.init.publish) return { ok: false, error: notGranted() };
    let built;
    try {
      if (args.length !== 1) throw new Malformed("publish takes one argument");
      built = publishForm(args[0], mine.base);
    } catch (err) {
      if (err instanceof Malformed) return { ok: false, error: { code: "invalid_content", message: err.message } };
      throw err;
    }
    try {
      const res = await api(`${base}/versions`, { method: "POST", body: built.form });
      const value = { version: String(res.version), ...(res.shas ? { shas: res.shas } : {}), ...(res.changed ? { changed: res.changed } : {}) };
      if (session === mine) {
        // Other publishes changed files after the version this save was built on (`changed` names
        // them), so the frame goes to the new version to show them, as after an html publish.
        if (built.html || res.changed?.length > 0) {
          onMoveToLive(res.version);
        } else {
          mine.base = res.version;
          onPublished(res.version);
        }
      }
      return { ok: true, value };
    } catch (err) {
      const error = publishError(err);
      if (error.code === "conflict" && session === mine) onMoveToLive(Number(error.live));
      return { ok: false, error };
    }
  }

  async function relay(mine, version, msg) {
    if (!Number.isSafeInteger(msg?.id)) return;
    let reply;
    try {
      if (msg.cap === "comments.ui") {
        // For the shell alone, answered here at once, and only while this document is the one in the frame.
        // Always with null: a fault in the comments code is logged here, never told to the page.
        if (session === mine) {
          try {
            onComments(msg.method, Array.isArray(msg.args) ? msg.args : []);
          } catch (err) {
            console.error("Folio: the comments panel failed on a call from the page", err);
          }
        }
        reply = { id: msg.id, ok: true, value: null };
      } else if (msg.cap === "storage" && msg.method === "flushed") {
        // The page's answer to flush(): its storage is saved. Nothing for the server.
        if (Array.isArray(msg.args)) flushing.get(msg.args[0])?.();
        reply = { id: msg.id, ok: true, value: null };
      } else if (msg.cap === "artifact" && msg.method === "publish" && Array.isArray(msg.args)) {
        const job = mine.publishes.then(() => publish(mine, msg.args));
        mine.publishes = job.catch(() => {});
        publishing.add(job);
        try {
          reply = { id: msg.id, ...(await job) };
        } finally {
          publishing.delete(job);
        }
      } else if (msg.cap === "assets" && msg.method === "upload" && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await uploadAsset(mine, base, msg.args)) };
      } else if (msg.cap === "downloads" && msg.method === "save" && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await save(mine, msg.args)) };
      } else if (msg.cap === "room" && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await roomCall(mine, msg.method, msg.args)) };
      } else if (msg.cap === "sample" && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await sampleCall(mine, msg.method, msg.args)) };
      } else if (msg.cap === "tts" && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await ttsCall(mine, msg.method, msg.args)) };
      } else if (msg.cap === "dictation" && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await dictationCall(mine, msg.method, msg.args)) };
      } else if ((msg.cap === "files" || msg.cap === "mcp") && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await consentedRuntimeCall(mine, version, msg.cap, msg.method, msg.args)) };
      } else if (SENSOR_CAPABILITIES.includes(msg.cap) && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await sensors.handleCall(mine, msg.cap, msg.method, msg.args)) };
      } else if (msg.cap === "permissions" && msg.method === "request" && Array.isArray(msg.args)) {
        reply = { id: msg.id, ...(await permissionsRequest(mine, version, msg.args)) };
      } else if (msg.cap === "permissions" && msg.method === "manage" && Array.isArray(msg.args)) {
        if (msg.args.length > 0) {
          reply = { id: msg.id, ok: false, error: { code: "invalid_argument", message: "manage takes no arguments" } };
        } else if (typeof onManagePermissions !== "function" || !GATED_CAPABILITIES.some((c) => mine.init.serve.includes(c))) {
          reply = { id: msg.id, ok: false, error: { code: "unavailable", message: "this page has no gated permissions to manage" } };
        } else if (managing || Date.now() < manageAgainAt) {
          reply = { id: msg.id, ok: false, error: { code: "rate_limited", message: "the Permissions dialog was just open; wait before asking again" } };
        } else {
          managing = true;
          try {
            await onManagePermissions();
          } finally {
            managing = false;
            manageAgainAt = Date.now() + declineCooldownMs;
          }
          reply = { id: msg.id, ok: true, value: undefined };
        }
      } else {
        const { value } = await api(`${base}/runtime`, { method: "POST", body: { v: version, cap: msg.cap, method: msg.method, args: msg.args } });
        reply = { id: msg.id, ok: true, value };
      }
    } catch (err) {
      reply = { id: msg.id, ok: false, error: relayError(err) };
    }
    if (session !== mine) return;
    // The stream's own revoke may never have come (a dropped connection): the page hears it now, once.
    // A room-only revoke stays scoped to room (republishing without room keeps db/user/storage working).
    if (reply.error?.code === "revoked" && msg.cap !== "room") revoke(mine);
    mine.port.postMessage(reply);
  }

  async function consentedRuntimeCall(mine, version, cap, method, args) {
    if (!mine.init.serve.includes(cap)) return { ok: false, error: capabilityNotGranted(cap) };
    if (mine.revoked) return { ok: false, error: { code: "revoked", message: "this view's access was withdrawn" } };
    if (!mine.grantedConsents.has(cap)) {
      const consent = await promptConsent(mine, cap);
      if (session !== mine || mine.revoked || consent === "revoked") {
        return { ok: false, error: { code: "revoked", message: "this view's access was withdrawn" } };
      }
      if (consent === "aborted") return { ok: false, error: { code: "aborted", message: `${cap} call was cancelled` } };
      if (consent === "unavailable") return { ok: false, error: { code: "unavailable", message: `${cap} is not currently available` } };
      if (consent !== "granted") return { ok: false, error: capabilityNotGranted(cap) };
      mine.grantedConsents.add(cap);
    }
    const ctrl = cap === "mcp" ? new AbortController() : null;
    if (ctrl) mine.mcpCalls.add(ctrl);
    try {
      const { value } = await api(`${base}/runtime`, {
        method: "POST",
        body: { v: version, cap, method, args },
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
      return { ok: true, value };
    } catch (err) {
      if (ctrl?.signal.aborted) return { ok: false, error: { code: "aborted", message: `${cap} call was cancelled` } };
      const mapped = relayError(err);
      if (mapped.code === "not_granted") mine.grantedConsents.delete(cap);
      return { ok: false, error: mapped };
    } finally {
      if (ctrl) mine.mcpCalls.delete(ctrl);
    }
  }

  function revoke(mine) {
    if (mine.revoked) return;
    mine.revoked = true;
    closeRoom(mine, true);
    closeSamples(mine);
    closeTts(mine);
    closeMcp(mine);
    closeDictation(mine, { code: "revoked", message: "this view's access was withdrawn" });
    sensors.closeAll(mine, { code: "revoked", message: "this view's access was withdrawn" });
    mine.port.postMessage({ push: "revoked", data: null });
  }

  window.addEventListener("message", (event) => {
    const hello = event.data;
    // The frame's sandbox gives every document in it an opaque origin.
    if (event.source !== frame.contentWindow || event.origin !== "null" || hello?.type !== "folio:hello" || typeof hello.nonce !== "string") return;
    // A document says hello once, as it starts: whatever held the old port has been replaced.
    end();
    loadsSinceHello = 0;
    const link = linkInFrame();
    if (link === null || !underLink(hello.href, link.src)) return;
    const channel = new MessageChannel();
    const mine = {
      port: channel.port1, version: link.version, ready: false, init: null, base: link.version,
      publishes: Promise.resolve(), revoked: false, roomRevoked: false, room: null,
      samples: new Map(), ttsCalls: new Map(), mcpCalls: new Set(), grantedConsents: new Set(), dictation: null, dictationCalls: new Map(), consents: new Map(),
    };
    session = mine;
    const target = event.source;
    api(`${base}/runtime?v=${link.version}`).then((init) => {
      if (session !== mine) return; // another document came meanwhile
      mine.init = init;
      mine.port.onmessage = (e) => relay(mine, link.version, e.data);
      // "*" because an opaque origin cannot be named; the nonce keeps it from a later document.
      target.postMessage({ type: "folio:init", nonce: hello.nonce, init }, "*", [channel.port2]);
      mine.ready = true;
      onInit?.(init);
    }, () => {}); // no answer: the page's use() resolves null when its wait runs out
  });

  // A document says hello before its own load event, so a second load since the last hello means the
  // frame now holds another document: one without the runtime, or about:blank when the view closed.
  frame.addEventListener("load", () => {
    if (++loadsSinceHello > 1) end();
  });

  // Only a document that finished its handshake and shows the stream's version hears it; any other
  // (one still starting, one of another version) misses it and reads afresh when it asks.
  function push(kind, data, version) {
    if (!session?.ready || session.version !== version) return;
    if (kind === "revoked") revoke(session);
    else session.port.postMessage({ push: kind, data });
  }

  // The shell's comments speak to whichever document is in the frame, of any version, once it finished
  // its handshake: each says `comments.ui ready` as it starts, and hears the comments' state then.
  function pushToPage(kind, data) {
    if (session?.ready) session.port.postMessage({ push: kind, data });
  }

  // Resolves once every publish now on its way has its answer, so news of a version can be told
  // apart from one this view just made itself.
  function settled() {
    return Promise.allSettled([...publishing]);
  }

  // Asks the page in the frame to save its storage now, and resolves when it says it has, when
  // FLUSH_WAIT_MS has passed, or at once when no page is there to ask. Never rejects. Called before the
  // frame is moved, so the next document's snapshot has what this one wrote.
  function flush() {
    const mine = session;
    if (!mine?.ready) return Promise.resolve();
    const id = ++lastFlush;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        flushing.delete(id);
        resolve();
      };
      const timer = setTimeout(done, FLUSH_WAIT_MS);
      flushing.set(id, done);
      mine.port.postMessage({ push: "flush", data: { id } });
    });
  }

  function stopDictation() {
    if (session?.dictation?.state === "recording") {
      void finishDictation(session, session.dictation);
    }
  }

  function cancelDictation(reason = { code: "aborted", message: "dictation was cancelled" }) {
    if (session) closeDictation(session, reason);
  }

  function stopSensors() {
    if (session) sensors.stopAllActive(session);
  }

  function cancelSensors(reason = { code: "aborted", message: "sensor session was cancelled" }) {
    if (session) sensors.closeAll(session, reason);
  }

  function cancelSensor(cap, reason = { code: "aborted", message: `${cap} was cancelled` }) {
    if (session) sensors.closeCapability(session, cap, reason);
  }

  function cancelMcp() {
    if (session) closeMcp(session);
  }

  function onConsentEvent(info) {
    if (!session || !info) return;
    if (info.state === "granted") {
      session.grantedConsents.add(info.capability);
      return;
    }
    session.grantedConsents.delete(info.capability);
    if (info.capability === "dictation") {
      closeDictation(session, { code: "not_granted", message: "dictation was revoked for this page" });
    } else if (info.capability === "mcp") {
      closeMcp(session);
    } else if (SENSOR_CAPABILITIES.includes(info.capability)) {
      sensors.closeCapability(session, info.capability, { code: "not_granted", message: `${info.capability} was revoked for this page` });
    }
  }

  return { push, pushToPage, settled, flush, end, stopDictation, cancelDictation, cancelMcp, stopSensors, cancelSensors, cancelSensor, onConsentEvent };
}
