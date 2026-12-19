// Pure option parsers, error mappers, frame capture, and serializers for src/ui/sensors.js.
export const FORMAT_MIME = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
export const DEFAULT_MAX_DIM = 1280;
export const MIN_DIM = 64;
export const MAX_DIM = 1920;
export const DEFAULT_STREAM_DURATION_MS = 300_000;
export const MIN_STREAM_DURATION_MS = 1_000;
export const MAX_STREAM_DURATION_MS = 600_000;
export const VIDEO_READY_TIMEOUT_MS = 5_000;

export const isPlainObject = (v) => typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));
export const onlyKeys = (v, keys) => Object.keys(v).every((k) => keys.includes(k));
export const refusal = (code, message) => ({ ok: false, error: { code, message } });

export function abortReasonOf(signal, fallback = { code: "aborted", message: "the request was cancelled" }) {
  const r = signal?.reason;
  if (r && typeof r === "object" && typeof r.code === "string" && typeof r.message === "string") return r;
  return fallback;
}

export function stopTracks(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore teardown errors
    }
  }
}

export function mapMediaError(err, kind) {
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

export function parseFrameOptions(raw, { allowFacing, allowStream, defaultFps, maxFps, defaultQuality }) {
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

export function parseLocationOptions(raw) {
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

export function parseMotionOptions(raw) {
  if (raw === undefined) return { rateHz: 20 };
  if (!isPlainObject(raw) || !onlyKeys(raw, ["rateHz"])) return null;
  let rateHz = 20;
  if (raw.rateHz !== undefined) {
    if (typeof raw.rateHz !== "number" || !Number.isFinite(raw.rateHz) || raw.rateHz < 1 || raw.rateHz > 60) return null;
    rateHz = raw.rateHz;
  }
  return { rateHz };
}

export function waitVideoReady(video, signal) {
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

export function grabFrame(video, opts, canvas) {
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

export function serializePosition(pos) {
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

export function mapGeoError(err) {
  if (err?.code === 1) return { code: "not_granted", message: "location access was denied by the browser" };
  if (err?.code === 3) return { code: "timeout", message: "location request timed out" };
  return { code: "unavailable", message: err?.message || "location is unavailable" };
}

export function serializeTriplet(obj) {
  if (!obj) return { x: null, y: null, z: null };
  return {
    x: typeof obj.x === "number" && Number.isFinite(obj.x) ? obj.x : null,
    y: typeof obj.y === "number" && Number.isFinite(obj.y) ? obj.y : null,
    z: typeof obj.z === "number" && Number.isFinite(obj.z) ? obj.z : null,
  };
}

export function serializeRotation(obj) {
  if (!obj) return { alpha: null, beta: null, gamma: null };
  return {
    alpha: typeof obj.alpha === "number" && Number.isFinite(obj.alpha) ? obj.alpha : null,
    beta: typeof obj.beta === "number" && Number.isFinite(obj.beta) ? obj.beta : null,
    gamma: typeof obj.gamma === "number" && Number.isFinite(obj.gamma) ? obj.gamma : null,
  };
}

