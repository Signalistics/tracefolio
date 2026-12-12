// Viewer-shell device sensor controller (`camera`, `location`, `screen`, `motion`).
// The sandboxed content iframe is locked down by `Permissions-Policy: camera=(), geolocation=(),
// display-capture=(), accelerometer=(), gyroscope=(), magnetometer=()`. All hardware capture runs
// here in the viewer shell behind per-(viewer, artifact) consent, with a visible live bar for any
// continuous capture and immediate teardown on stop, reload, close, access loss, or consent revoke.
import { ApiError, api } from "./api.js";
import { capabilityNotGranted } from "./refusals.js";

export const SENSOR_CAPABILITIES = ["camera", "location", "screen", "motion"];

const FORMAT_MIME = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const DEFAULT_MAX_DIM = 1280;
const MIN_DIM = 64;
const MAX_DIM = 1920;
const DEFAULT_STREAM_DURATION_MS = 300_000;
const MIN_STREAM_DURATION_MS = 1_000;
const MAX_STREAM_DURATION_MS = 600_000;
const VIDEO_READY_TIMEOUT_MS = 5_000;

const isPlainObject = (v) => typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const onlyKeys = (v, keys) => Object.keys(v).every((k) => keys.includes(k));
const refusal = (code, message) => ({ ok: false, error: { code, message } });

function abortReasonOf(signal, fallback = { code: "aborted", message: "the request was cancelled" }) {
  const r = signal?.reason;
  if (r && typeof r === "object" && typeof r.code === "string" && typeof r.message === "string") return r;
  return fallback;
}

function stopTracks(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore teardown errors
    }
  }
}

function mapMediaError(err, kind) {
  const name = err?.name ?? "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return refusal("not_granted", `${kind} access was denied by the browser`);
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return refusal("unavailable", kind === "camera" ? "no camera was found" : "no screen capture source was available");
  }
  if (name === "AbortError") {
    return refusal("aborted", `${kind} capture was cancelled`);
  }
  return refusal("unavailable", err instanceof Error ? err.message : `${kind} could not be opened`);
}

function parseFrameOptions(raw, { allowFacing, allowStream, defaultFps, maxFps, defaultQuality }) {
  if (raw === undefined) {
    return {
      facingMode: undefined,
      maxWidth: DEFAULT_MAX_DIM,
      maxHeight: DEFAULT_MAX_DIM,
      mime: FORMAT_MIME.jpeg,
      quality: defaultQuality,
      fps: defaultFps,
      maxDurationMs: DEFAULT_STREAM_DURATION_MS,
    };
  }
  if (!isPlainObject(raw)) return null;
  const allowed = ["maxWidth", "maxHeight", "format", "quality"];
  if (allowFacing) allowed.push("facingMode");
  if (allowStream) allowed.push("fps", "maxDurationMs");
  if (!onlyKeys(raw, allowed)) return null;

  let facingMode;
  if (allowFacing && raw.facingMode !== undefined) {
    if (raw.facingMode !== "user" && raw.facingMode !== "environment") return null;
    facingMode = raw.facingMode;
  }
  const parseDim = (val) => {
    if (val === undefined) return DEFAULT_MAX_DIM;
    if (typeof val !== "number" || !Number.isInteger(val) || val < MIN_DIM || val > MAX_DIM) return null;
    return val;
  };
  const maxWidth = parseDim(raw.maxWidth);
  const maxHeight = parseDim(raw.maxHeight);
  if (maxWidth === null || maxHeight === null) return null;

  let mime = FORMAT_MIME.jpeg;
  if (raw.format !== undefined) {
    if (typeof raw.format !== "string" || !Object.hasOwn(FORMAT_MIME, raw.format)) return null;
    mime = FORMAT_MIME[raw.format];
  }
  let quality = defaultQuality;
  if (raw.quality !== undefined) {
    if (typeof raw.quality !== "number" || !Number.isFinite(raw.quality) || raw.quality < 0.1 || raw.quality > 0.95) return null;
    quality = raw.quality;
  }
  let fps = defaultFps;
  let maxDurationMs = DEFAULT_STREAM_DURATION_MS;
  if (allowStream) {
    if (raw.fps !== undefined) {
      if (typeof raw.fps !== "number" || !Number.isFinite(raw.fps) || raw.fps < 1 || raw.fps > maxFps) return null;
      fps = raw.fps;
    }
    if (raw.maxDurationMs !== undefined) {
      if (typeof raw.maxDurationMs !== "number" || !Number.isFinite(raw.maxDurationMs)) return null;
      if (raw.maxDurationMs < MIN_STREAM_DURATION_MS || raw.maxDurationMs > MAX_STREAM_DURATION_MS) return null;
      maxDurationMs = Math.round(raw.maxDurationMs);
    }
  }
  return { facingMode, maxWidth, maxHeight, mime, quality, fps, maxDurationMs };
}

function parseLocationOptions(raw) {
  if (raw === undefined) return { enableHighAccuracy: false, timeout: 15_000, maximumAge: 0 };
  if (!isPlainObject(raw) || !onlyKeys(raw, ["highAccuracy", "timeoutMs", "maximumAgeMs"])) return null;
  if (raw.highAccuracy !== undefined && typeof raw.highAccuracy !== "boolean") return null;
  let timeout = 15_000;
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs < 1_000 || raw.timeoutMs > 60_000) return null;
    timeout = Math.round(raw.timeoutMs);
  }
  let maximumAge = 0;
  if (raw.maximumAgeMs !== undefined) {
    if (typeof raw.maximumAgeMs !== "number" || !Number.isFinite(raw.maximumAgeMs) || raw.maximumAgeMs < 0 || raw.maximumAgeMs > 300_000) return null;
    maximumAge = Math.round(raw.maximumAgeMs);
  }
  return { enableHighAccuracy: raw.highAccuracy === true, timeout, maximumAge };
}

function parseMotionOptions(raw) {
  if (raw === undefined) return { rateHz: 20 };
  if (!isPlainObject(raw) || !onlyKeys(raw, ["rateHz"])) return null;
  let rateHz = 20;
  if (raw.rateHz !== undefined) {
    if (typeof raw.rateHz !== "number" || !Number.isFinite(raw.rateHz) || raw.rateHz < 1 || raw.rateHz > 60) return null;
    rateHz = raw.rateHz;
  }
  return { rateHz };
}

function waitVideoReady(video, signal) {
  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener("loadeddata", check);
      video.removeEventListener("canplay", check);
      video.removeEventListener("playing", check);
      video.removeEventListener("error", onErr);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    const check = () => {
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) finish(null);
    };
    const onErr = () => finish(new Error("video stream failed to initialize"));
    const onAbort = () => finish(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const timer = setTimeout(() => {
      if (video.videoWidth > 0 && video.videoHeight > 0) finish(null);
      else finish(new Error("timed out waiting for video frame"));
    }, VIDEO_READY_TIMEOUT_MS);
    video.addEventListener("loadeddata", check);
    video.addEventListener("canplay", check);
    video.addEventListener("playing", check);
    video.addEventListener("error", onErr);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function grabFrame(video, opts, canvas) {
  const srcW = video.videoWidth;
  const srcH = video.videoHeight;
  if (!srcW || !srcH) return Promise.resolve(null);
  const scale = Math.min(1, opts.maxWidth / srcW, opts.maxHeight / srcH);
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve(null);
  ctx.drawImage(video, 0, 0, width, height);
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        resolve({
          blob,
          width,
          height,
          contentType: blob.type || opts.mime,
          timestamp: Date.now(),
        });
      },
      opts.mime,
      opts.mime === "image/png" ? undefined : opts.quality,
    );
  });
}

function serializePosition(pos) {
  const c = pos.coords;
  return {
    latitude: c.latitude,
    longitude: c.longitude,
    accuracy: c.accuracy,
    altitude: c.altitude ?? null,
    altitudeAccuracy: c.altitudeAccuracy ?? null,
    heading: c.heading ?? null,
    speed: c.speed ?? null,
    timestamp: pos.timestamp,
  };
}

function mapGeoError(err) {
  if (err?.code === 1) return { code: "not_granted", message: "location access was denied by the browser" };
  if (err?.code === 3) return { code: "timeout", message: "location request timed out" };
  return { code: "unavailable", message: err?.message || "location is unavailable" };
}

function serializeTriplet(obj) {
  if (!obj) return { x: null, y: null, z: null };
  return {
    x: typeof obj.x === "number" && Number.isFinite(obj.x) ? obj.x : null,
    y: typeof obj.y === "number" && Number.isFinite(obj.y) ? obj.y : null,
    z: typeof obj.z === "number" && Number.isFinite(obj.z) ? obj.z : null,
  };
}

function serializeRotation(obj) {
  if (!obj) return { alpha: null, beta: null, gamma: null };
  return {
    alpha: typeof obj.alpha === "number" && Number.isFinite(obj.alpha) ? obj.alpha : null,
    beta: typeof obj.beta === "number" && Number.isFinite(obj.beta) ? obj.beta : null,
    gamma: typeof obj.gamma === "number" && Number.isFinite(obj.gamma) ? obj.gamma : null,
  };
}

export function createSensorController({ base, isCurrentSession, promptConsent, onSensorsChanged }) {
  function ensureState(mine) {
    if (!mine.sensors) {
      mine.sensors = {
        camera: null,
        screen: null,
        location: null,
        motion: null,
        pending: new Map(), // key -> { cap, controller }
      };
    }
    return mine.sensors;
  }

  function notifyActive(mine) {
    if (!isCurrentSession(mine)) return;
    const s = mine?.sensors;
    const active = [];
    if (s?.camera?.active) active.push("Camera");
    if (s?.screen?.active) active.push("Screen");
    if (s?.location?.active) active.push("Location");
    if (s?.motion?.active) active.push("Motion");
    onSensorsChanged?.(active);
  }

  async function requireSensorConsent(mine, cap, signal) {
    const fetchInfo = async () => {
      const res = await api(`${base}/permissions?v=${mine.version}`);
      return res.permissions?.find((p) => p.capability === cap) ?? null;
    };
    let info;
    try {
      info = await fetchInfo();
    } catch (err) {
      if (signal?.aborted) return { ok: false, error: abortReasonOf(signal) };
      if (err instanceof ApiError && err.status === 404) {
        return refusal("revoked", "this view's access was withdrawn");
      }
      return refusal("unavailable", String(err?.message ?? err));
    }
    if (mine.revoked) return refusal("revoked", "this view's access was withdrawn");
    if (signal?.aborted || !isCurrentSession(mine)) return { ok: false, error: abortReasonOf(signal) };
    if (!info) return refusal("unavailable", `${cap} is not available on this view`);
    if (info.state === "denied") return refusal("not_granted", `${cap} was denied for this page`);
    if (info.state === "prompt") {
      const decision = await promptConsent(mine, cap, signal);
      if (mine.revoked) return refusal("revoked", "this view's access was withdrawn");
      if (signal?.aborted || !isCurrentSession(mine) || decision === "aborted") {
        return { ok: false, error: abortReasonOf(signal) };
      }
      if (decision === "unavailable") {
        return refusal("unavailable", `${cap} is not available on this view`);
      }
      if (decision !== "granted") {
        return refusal("not_granted", decision === "denied" ? `${cap} was denied for this page` : `the viewer declined ${cap}`);
      }
      // Re-verify after consent in case the artifact was republished without this capability while the modal was open.
      try {
        info = await fetchInfo();
      } catch (err) {
        if (signal?.aborted) return { ok: false, error: abortReasonOf(signal) };
        if (err instanceof ApiError && err.status === 404) {
          return refusal("revoked", "this view's access was withdrawn");
        }
        return refusal("unavailable", String(err?.message ?? err));
      }
      if (mine.revoked) return refusal("revoked", "this view's access was withdrawn");
      if (signal?.aborted || !isCurrentSession(mine)) return { ok: false, error: abortReasonOf(signal) };
      if (!info) return refusal("unavailable", `${cap} is not available on this view`);
      if (info.state !== "granted") return refusal("not_granted", `${cap} was revoked for this page`);
    }
    return { ok: true };
  }

  function pendingCountFor(s, cap) {
    let n = 0;
    for (const entry of s.pending.values()) {
      if (entry.cap === cap) n++;
    }
    return n;
  }

  function stopVideoStreamHandle(mine, cap, handle, reason = null) {
    if (!handle || handle.ended) return;
    handle.ended = true;
    const wasActive = handle.active;
    handle.active = false;
    handle.startAbort?.abort(reason ?? { code: "aborted", message: `${cap} stopped` });
    if (handle.timer !== null) {
      clearInterval(handle.timer);
      handle.timer = null;
    }
    if (handle.maxTimer !== null) {
      clearTimeout(handle.maxTimer);
      handle.maxTimer = null;
    }
    if (handle.video) {
      try {
        handle.video.pause();
        handle.video.srcObject = null;
      } catch {
        // ignore video teardown errors
      }
      handle.video = null;
    }
    stopTracks(handle.stream);
    handle.stream = null;
    const s = mine?.sensors;
    if (s && s[cap] === handle) s[cap] = null;
    notifyActive(mine);
    if (wasActive && isCurrentSession(mine) && !mine.revoked) {
      mine.port.postMessage({
        push: `${cap}:done`,
        data: reason ? { streamId: handle.streamId, ok: false, error: reason } : { streamId: handle.streamId, ok: true },
      });
    }
  }

  function stopLocationHandle(mine, handle, reason = null) {
    if (!handle || handle.ended) return;
    handle.ended = true;
    const wasActive = handle.active;
    handle.active = false;
    handle.startAbort?.abort(reason ?? { code: "aborted", message: "location watch stopped" });
    if (handle.geoWatchId !== null) {
      try {
        navigator.geolocation?.clearWatch(handle.geoWatchId);
      } catch {
        // ignore geolocation teardown errors
      }
      handle.geoWatchId = null;
    }
    const s = mine?.sensors;
    if (s && s.location === handle) s.location = null;
    notifyActive(mine);
    if (wasActive && isCurrentSession(mine) && !mine.revoked) {
      mine.port.postMessage({
        push: "location:done",
        data: reason ? { watchId: handle.watchId, ok: false, error: reason } : { watchId: handle.watchId, ok: true },
      });
    }
  }

  function stopMotionHandle(mine, handle, reason = null) {
    if (!handle || handle.ended) return;
    handle.ended = true;
    const wasActive = handle.active;
    handle.active = false;
    handle.startAbort?.abort(reason ?? { code: "aborted", message: "motion watch stopped" });
    if (handle.onMotion) {
      window.removeEventListener("devicemotion", handle.onMotion);
      handle.onMotion = null;
    }
    if (handle.onOrientation) {
      window.removeEventListener("deviceorientation", handle.onOrientation);
      handle.onOrientation = null;
    }
    const s = mine?.sensors;
    if (s && s.motion === handle) s.motion = null;
    notifyActive(mine);
    if (wasActive && isCurrentSession(mine) && !mine.revoked) {
      mine.port.postMessage({
        push: "motion:done",
        data: reason ? { watchId: handle.watchId, ok: false, error: reason } : { watchId: handle.watchId, ok: true },
      });
    }
  }

  function closeCapability(mine, cap, reason = null) {
    const s = mine?.sensors;
    if (!s) return;
    for (const [key, entry] of [...s.pending.entries()]) {
      if (entry.cap === cap) {
        s.pending.delete(key);
        entry.controller.abort(reason ?? { code: "aborted", message: `${cap} was cancelled` });
      }
    }
    if (cap === "camera" && s.camera) stopVideoStreamHandle(mine, "camera", s.camera, reason);
    else if (cap === "screen" && s.screen) stopVideoStreamHandle(mine, "screen", s.screen, reason);
    else if (cap === "location" && s.location) stopLocationHandle(mine, s.location, reason);
    else if (cap === "motion" && s.motion) stopMotionHandle(mine, s.motion, reason);
  }

  function closeAll(mine, reason = null) {
    if (!mine?.sensors) return;
    for (const cap of SENSOR_CAPABILITIES) closeCapability(mine, cap, reason);
  }

  // Stop all active continuous sensors cleanly (triggered by the viewer bar Stop button).
  function stopAllActive(mine) {
    if (!mine?.sensors) return;
    const s = mine.sensors;
    if (s.camera) stopVideoStreamHandle(mine, "camera", s.camera, null);
    if (s.screen) stopVideoStreamHandle(mine, "screen", s.screen, null);
    if (s.location) stopLocationHandle(mine, s.location, null);
    if (s.motion) stopMotionHandle(mine, s.motion, null);
  }

  // ---- one-shot video frame (`camera.photo` / `screen.capture`) ----

  async function captureOneFrame(mine, cap, args) {
    const [callId, rawOpts] = args;
    if (typeof callId !== "string" || callId === "") {
      return refusal("invalid_argument", `${cap} capture requires a call id`);
    }
    const opts = parseFrameOptions(rawOpts, {
      allowFacing: cap === "camera",
      allowStream: false,
      defaultFps: 1,
      maxFps: 1,
      defaultQuality: 0.85,
    });
    if (opts === null) {
      return refusal("invalid_argument", `invalid ${cap} capture options`);
    }

    const s = ensureState(mine);
    const key = `${cap}:${callId}`;
    if (s.pending.has(key)) return refusal("invalid_argument", "duplicate call id");
    if (pendingCountFor(s, cap) >= 1) {
      return refusal("rate_limited", `a ${cap} capture is already in progress`);
    }
    const controller = new AbortController();
    s.pending.set(key, { cap, controller });
    let stream = null;
    let video = null;

    try {
      const consent = await requireSensorConsent(mine, cap, controller.signal);
      if (!consent.ok) return consent;

      const mediaDevices = navigator.mediaDevices;
      const openFn = cap === "camera" ? mediaDevices?.getUserMedia : mediaDevices?.getDisplayMedia;
      if (typeof openFn !== "function") {
        return refusal("unavailable", `${cap} capture is not available in this browser context`);
      }

      try {
        stream = cap === "camera"
          ? await mediaDevices.getUserMedia({ video: opts.facingMode ? { facingMode: opts.facingMode } : true, audio: false })
          : await mediaDevices.getDisplayMedia({ video: true, audio: false });
      } catch (err) {
        if (controller.signal.aborted) return { ok: false, error: abortReasonOf(controller.signal) };
        return mapMediaError(err, cap);
      }

      if (controller.signal.aborted || !isCurrentSession(mine) || mine.revoked) {
        return { ok: false, error: mine.revoked ? { code: "revoked", message: "this view's access was withdrawn" } : abortReasonOf(controller.signal) };
      }

      video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      void video.play().catch(() => {});
      try {
        await waitVideoReady(video, controller.signal);
      } catch (err) {
        if (controller.signal.aborted || err?.name === "AbortError") {
          return { ok: false, error: abortReasonOf(controller.signal) };
        }
        return refusal("unavailable", err instanceof Error ? err.message : `failed to read ${cap} frame`);
      }

      if (controller.signal.aborted || !isCurrentSession(mine) || mine.revoked) {
        return { ok: false, error: mine.revoked ? { code: "revoked", message: "this view's access was withdrawn" } : abortReasonOf(controller.signal) };
      }

      const canvas = document.createElement("canvas");
      const frame = await grabFrame(video, opts, canvas);
      if (controller.signal.aborted || !isCurrentSession(mine) || mine.revoked) {
        return { ok: false, error: mine.revoked ? { code: "revoked", message: "this view's access was withdrawn" } : abortReasonOf(controller.signal) };
      }
      if (!frame) return refusal("unavailable", `failed to encode ${cap} frame`);
      return { ok: true, value: frame };
    } finally {
      if (s.pending.get(key)?.controller === controller) s.pending.delete(key);
      if (video) {
        try {
          video.pause();
          video.srcObject = null;
        } catch {
          // ignore
        }
      }
      stopTracks(stream);
    }
  }

  // ---- continuous video stream (`camera.stream` / `screen.stream`) ----

  async function startVideoStream(mine, cap, args) {
    const [streamId, rawOpts] = args;
    if (typeof streamId !== "string" || streamId === "") {
      return refusal("invalid_argument", `${cap} stream requires a stream id`);
    }
    const opts = parseFrameOptions(rawOpts, {
      allowFacing: cap === "camera",
      allowStream: true,
      defaultFps: cap === "camera" ? 5 : 2,
      maxFps: cap === "camera" ? 15 : 10,
      defaultQuality: 0.75,
    });
    if (opts === null) {
      return refusal("invalid_argument", `invalid ${cap} stream options`);
    }

    const s = ensureState(mine);
    if (s[cap] !== null) {
      return refusal("rate_limited", `a ${cap} stream is already active`);
    }

    const handle = {
      streamId,
      active: false,
      ended: false,
      startAbort: new AbortController(),
      stream: null,
      video: null,
      timer: null,
      maxTimer: null,
    };
    s[cap] = handle;

    const fail = (err) => {
      if (s[cap] === handle) s[cap] = null;
      handle.ended = true;
      handle.active = false;
      if (handle.video) {
        try {
          handle.video.pause();
          handle.video.srcObject = null;
        } catch {}
        handle.video = null;
      }
      stopTracks(handle.stream);
      handle.stream = null;
      notifyActive(mine);
      return err;
    };

    const consent = await requireSensorConsent(mine, cap, handle.startAbort.signal);
    if (!consent.ok) return fail(consent);
    if (handle.ended || !isCurrentSession(mine) || mine.revoked || s[cap] !== handle) {
      return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
    }

    const mediaDevices = navigator.mediaDevices;
    const openFn = cap === "camera" ? mediaDevices?.getUserMedia : mediaDevices?.getDisplayMedia;
    if (typeof openFn !== "function") {
      return fail(refusal("unavailable", `${cap} streaming is not available in this browser context`));
    }

    let stream;
    try {
      stream = cap === "camera"
        ? await mediaDevices.getUserMedia({ video: opts.facingMode ? { facingMode: opts.facingMode } : true, audio: false })
        : await mediaDevices.getDisplayMedia({ video: true, audio: false });
    } catch (err) {
      if (handle.ended || handle.startAbort.signal.aborted) {
        return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
      }
      return fail(mapMediaError(err, cap));
    }

    if (handle.ended || !isCurrentSession(mine) || mine.revoked || s[cap] !== handle) {
      stopTracks(stream);
      return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
    }

    const videoTracks = stream.getVideoTracks();
    if (videoTracks.length === 0 || videoTracks.every((t) => t.readyState === "ended")) {
      stopTracks(stream);
      return fail(refusal("unavailable", `${cap} produced no active video track`));
    }

    handle.stream = stream;
    // Attach ended listeners BEFORE waitVideoReady so an immediate stop/disconnect never hangs or sticks the bar.
    for (const track of videoTracks) {
      track.addEventListener("ended", () => {
        if (handle.ended) return;
        if (handle.active) stopVideoStreamHandle(mine, cap, handle, null);
        else handle.startAbort.abort({ code: "aborted", message: `${cap} stopped` });
      }, { once: true });
    }

    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    handle.video = video;
    void video.play().catch(() => {});

    try {
      await waitVideoReady(video, handle.startAbort.signal);
    } catch (err) {
      if (handle.ended || handle.startAbort.signal.aborted) {
        return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
      }
      return fail(refusal("unavailable", err instanceof Error ? err.message : `failed to initialize ${cap} stream`));
    }

    if (handle.ended || !isCurrentSession(mine) || mine.revoked || s[cap] !== handle || videoTracks.every((t) => t.readyState === "ended")) {
      return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
    }

    handle.active = true;
    notifyActive(mine);

    const canvas = document.createElement("canvas");
    let encoding = false;
    const pushFrame = async () => {
      if (handle.ended || !handle.active || encoding || !isCurrentSession(mine) || mine.revoked) return;
      encoding = true;
      try {
        const frame = await grabFrame(video, opts, canvas);
        if (frame && !handle.ended && handle.active && isCurrentSession(mine) && !mine.revoked) {
          mine.port.postMessage({ push: `${cap}:frame`, data: { streamId, frame } });
        }
      } catch {
        // drop failed frame
      } finally {
        encoding = false;
      }
    };

    handle.timer = setInterval(() => void pushFrame(), Math.max(16, Math.round(1000 / opts.fps)));
    handle.maxTimer = setTimeout(() => {
      if (!handle.ended) stopVideoStreamHandle(mine, cap, handle, null);
    }, opts.maxDurationMs);
    void pushFrame();

    return { ok: true, value: { streamId } };
  }

  // ---- location (`location.current` / `location.watch`) ----

  async function locationCurrent(mine, args) {
    const [callId, rawOpts] = args;
    if (typeof callId !== "string" || callId === "") {
      return refusal("invalid_argument", "location.current requires a call id");
    }
    const opts = parseLocationOptions(rawOpts);
    if (opts === null) return refusal("invalid_argument", "invalid location options");

    const s = ensureState(mine);
    const key = `location:${callId}`;
    if (s.pending.has(key)) return refusal("invalid_argument", "duplicate call id");
    if (pendingCountFor(s, "location") >= 2) {
      return refusal("rate_limited", "too many concurrent location requests");
    }
    const controller = new AbortController();
    s.pending.set(key, { cap: "location", controller });

    try {
      const consent = await requireSensorConsent(mine, "location", controller.signal);
      if (!consent.ok) return consent;
      if (mine.revoked || !isCurrentSession(mine) || controller.signal.aborted) {
        return { ok: false, error: mine.revoked ? { code: "revoked", message: "this view's access was withdrawn" } : abortReasonOf(controller.signal) };
      }
      if (!navigator.geolocation?.getCurrentPosition) {
        return refusal("unavailable", "geolocation is not available in this browser");
      }
      return await new Promise((resolve) => {
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };
        const onAbort = () => finish({ ok: false, error: abortReasonOf(controller.signal) });
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        try {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              if (mine.revoked || !isCurrentSession(mine) || controller.signal.aborted) {
                finish({ ok: false, error: mine.revoked ? { code: "revoked", message: "this view's access was withdrawn" } : abortReasonOf(controller.signal) });
                return;
              }
              finish({ ok: true, value: serializePosition(pos) });
            },
            (err) => finish({ ok: false, error: mapGeoError(err) }),
            opts,
          );
        } catch (err) {
          finish(refusal("unavailable", err instanceof Error ? err.message : "geolocation failed"));
        }
      });
    } finally {
      if (s.pending.get(key)?.controller === controller) s.pending.delete(key);
    }
  }

  async function locationWatch(mine, args) {
    const [watchId, rawOpts] = args;
    if (typeof watchId !== "string" || watchId === "") {
      return refusal("invalid_argument", "location.watch requires a watch id");
    }
    const opts = parseLocationOptions(rawOpts);
    if (opts === null) return refusal("invalid_argument", "invalid location options");

    const s = ensureState(mine);
    if (s.location !== null) return refusal("rate_limited", "a location watch is already active");

    const handle = {
      watchId,
      active: false,
      ended: false,
      startAbort: new AbortController(),
      geoWatchId: null,
    };
    s.location = handle;

    const fail = (err) => {
      if (s.location === handle) s.location = null;
      handle.ended = true;
      handle.active = false;
      notifyActive(mine);
      return err;
    };

    const consent = await requireSensorConsent(mine, "location", handle.startAbort.signal);
    if (!consent.ok) return fail(consent);
    if (handle.ended || !isCurrentSession(mine) || mine.revoked || s.location !== handle) {
      return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
    }
    if (!navigator.geolocation?.watchPosition) {
      return fail(refusal("unavailable", "geolocation is not available in this browser"));
    }

    let geoWatchId;
    try {
      geoWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          if (handle.ended || !handle.active || !isCurrentSession(mine) || mine.revoked) return;
          mine.port.postMessage({ push: "location:reading", data: { watchId, reading: serializePosition(pos) } });
        },
        (err) => {
          if (handle.ended || !isCurrentSession(mine) || mine.revoked) return;
          const mapped = mapGeoError(err);
          if (mapped.code === "not_granted") {
            stopLocationHandle(mine, handle, mapped);
          } else {
            mine.port.postMessage({ push: "location:error", data: { watchId, error: mapped } });
          }
        },
        opts,
      );
    } catch (err) {
      return fail(refusal("unavailable", err instanceof Error ? err.message : "geolocation watch failed"));
    }

    if (handle.ended || !isCurrentSession(mine) || mine.revoked || s.location !== handle) {
      try { navigator.geolocation.clearWatch(geoWatchId); } catch {}
      return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
    }

    handle.geoWatchId = geoWatchId;
    handle.active = true;
    notifyActive(mine);
    return { ok: true, value: { watchId } };
  }

  // ---- motion (`motion.watch`) ----

  async function motionWatch(mine, args) {
    const [watchId, rawOpts] = args;
    if (typeof watchId !== "string" || watchId === "") {
      return refusal("invalid_argument", "motion.watch requires a watch id");
    }
    const opts = parseMotionOptions(rawOpts);
    if (opts === null) return refusal("invalid_argument", "motion options must be {rateHz?: 1..60}");

    const s = ensureState(mine);
    if (s.motion !== null) return refusal("rate_limited", "a motion watch is already active");

    const handle = {
      watchId,
      active: false,
      ended: false,
      startAbort: new AbortController(),
      onMotion: null,
      onOrientation: null,
    };
    s.motion = handle;

    const fail = (err) => {
      if (s.motion === handle) s.motion = null;
      handle.ended = true;
      handle.active = false;
      notifyActive(mine);
      return err;
    };

    const consent = await requireSensorConsent(mine, "motion", handle.startAbort.signal);
    if (!consent.ok) return fail(consent);
    if (handle.ended || !isCurrentSession(mine) || mine.revoked || s.motion !== handle) {
      return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
    }

    if (typeof window.DeviceMotionEvent === "undefined" && typeof window.DeviceOrientationEvent === "undefined") {
      return fail(refusal("unavailable", "device motion sensors are not available in this browser"));
    }

    // iOS Safari and modern Chrome require explicit DeviceMotionEvent / DeviceOrientationEvent permission requests.
    for (const Ctor of [window.DeviceMotionEvent, window.DeviceOrientationEvent]) {
      if (typeof Ctor?.requestPermission === "function") {
        let state;
        try {
          state = await Ctor.requestPermission();
        } catch (err) {
          if (handle.ended || !isCurrentSession(mine) || mine.revoked || handle.startAbort.signal.aborted || s.motion !== handle) {
            return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
          }
          return fail(refusal("not_granted", err instanceof Error ? err.message : "motion sensor permission was denied"));
        }
        if (handle.ended || !isCurrentSession(mine) || mine.revoked || handle.startAbort.signal.aborted || s.motion !== handle) {
          return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
        }
        if (state !== "granted") {
          return fail(refusal("not_granted", "motion sensor access was denied by the browser"));
        }
      }
    }

    if (handle.ended || !isCurrentSession(mine) || mine.revoked || s.motion !== handle) {
      return fail({ ok: false, error: abortReasonOf(handle.startAbort.signal) });
    }

    const minIntervalMs = Math.round(1000 / opts.rateHz);
    let lastSent = 0;
    let latestOrientation = { alpha: null, beta: null, gamma: null, absolute: false };
    let latestMotion = {
      acceleration: { x: null, y: null, z: null },
      accelerationIncludingGravity: { x: null, y: null, z: null },
      rotationRate: { alpha: null, beta: null, gamma: null },
      interval: null,
    };

    const maybeEmit = () => {
      if (handle.ended || !handle.active || !isCurrentSession(mine) || mine.revoked) return;
      const now = performance.now();
      if (lastSent !== 0 && now - lastSent < minIntervalMs) return;
      lastSent = now;
      mine.port.postMessage({
        push: "motion:reading",
        data: {
          watchId,
          reading: {
            acceleration: latestMotion.acceleration,
            accelerationIncludingGravity: latestMotion.accelerationIncludingGravity,
            rotationRate: latestMotion.rotationRate,
            orientation: latestOrientation,
            interval: latestMotion.interval,
            timestamp: Date.now(),
          },
        },
      });
    };

    handle.onMotion = (ev) => {
      latestMotion = {
        acceleration: serializeTriplet(ev.acceleration),
        accelerationIncludingGravity: serializeTriplet(ev.accelerationIncludingGravity),
        rotationRate: serializeRotation(ev.rotationRate),
        interval: typeof ev.interval === "number" && Number.isFinite(ev.interval) ? ev.interval : null,
      };
      maybeEmit();
    };
    handle.onOrientation = (ev) => {
      latestOrientation = {
        alpha: typeof ev.alpha === "number" && Number.isFinite(ev.alpha) ? ev.alpha : null,
        beta: typeof ev.beta === "number" && Number.isFinite(ev.beta) ? ev.beta : null,
        gamma: typeof ev.gamma === "number" && Number.isFinite(ev.gamma) ? ev.gamma : null,
        absolute: Boolean(ev.absolute),
      };
      maybeEmit();
    };

    window.addEventListener("devicemotion", handle.onMotion);
    window.addEventListener("deviceorientation", handle.onOrientation);
    handle.active = true;
    notifyActive(mine);
    return { ok: true, value: { watchId } };
  }

  // ---- dispatcher ----

  async function handleCall(mine, cap, method, args) {
    if (method === "abort") {
      const [callId] = args;
      if (typeof callId === "string" && mine.sensors) {
        const key = `${cap}:${callId}`;
        const entry = mine.sensors.pending.get(key);
        if (entry) {
          mine.sensors.pending.delete(key);
          entry.controller.abort({ code: "aborted", message: "the request was cancelled" });
        }
      }
      return { ok: true, value: null };
    }
    if (method === "stop") {
      const [targetId] = args;
      const s = mine.sensors;
      if (s) {
        if ((cap === "camera" || cap === "screen") && s[cap] && (targetId === undefined || s[cap].streamId === targetId)) {
          stopVideoStreamHandle(mine, cap, s[cap], null);
        } else if (cap === "location" && s.location && (targetId === undefined || s.location.watchId === targetId)) {
          stopLocationHandle(mine, s.location, null);
        } else if (cap === "motion" && s.motion && (targetId === undefined || s.motion.watchId === targetId)) {
          stopMotionHandle(mine, s.motion, null);
        }
        if (targetId === undefined) {
          for (const [key, entry] of [...s.pending.entries()]) {
            if (entry.cap === cap) {
              s.pending.delete(key);
              entry.controller.abort({ code: "aborted", message: `${cap} was cancelled` });
            }
          }
        }
      }
      return { ok: true, value: null };
    }

    if (!mine.init.serve.includes(cap)) return { ok: false, error: capabilityNotGranted(cap) };
    if (mine.revoked) return refusal("revoked", "this view's access was withdrawn");

    if (cap === "camera") {
      if (method === "photo") return captureOneFrame(mine, "camera", args);
      if (method === "stream") return startVideoStream(mine, "camera", args);
    } else if (cap === "screen") {
      if (method === "capture") return captureOneFrame(mine, "screen", args);
      if (method === "stream") return startVideoStream(mine, "screen", args);
    } else if (cap === "location") {
      if (method === "current") return locationCurrent(mine, args);
      if (method === "watch") return locationWatch(mine, args);
    } else if (cap === "motion") {
      if (method === "watch") return motionWatch(mine, args);
    }
    return refusal("invalid_argument", `unknown ${cap} method ${String(method)}`);
  }

  return { handleCall, closeCapability, closeAll, stopAllActive };
}
