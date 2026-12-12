// Built-in Artifact type: "video" — studio video review player with frame stepping, speed/loop
// controls, scrub timeline with timecode comment markers, live background H.264/AAC conversion
// banner (reading live status from /_blob/<id>/info and folio:asset-updated events), and original
// master download link. Self-contained HTML with zero external dependencies.
import type { Config } from "../../config";
import { assetUrl, type AssetRow } from "../assets";
import { escapeHtml } from "../skeleton";

export function renderVideoUploadingPage(title: string, filename: string): string {
  const safeTitle = escapeHtml(title);
  const safeFile = escapeHtml(filename);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="folio-theme" content="none">
<title>${safeTitle}</title>
<style>
  :root { color-scheme: dark; --bg: #0f1115; --card: #171a21; --border: #2a2f3a; --text: #e6e9ef; --muted: #9aa3b2; }
  [data-folio-theme="light"] { color-scheme: light; --bg: #f5f6f8; --card: #ffffff; --border: #d5dae3; --text: #141821; --muted: #5b6475; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, sans-serif; }
  .box { max-width: 440px; padding: 28px 32px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; text-align: center; }
  h1 { margin: 0 0 8px; font-size: 18px; }
  p { margin: 0; color: var(--muted); }
</style>
</head>
<body>
  <div class="box">
    <h1>${safeTitle}</h1>
    <p>Uploading ${safeFile}&hellip; This page will update automatically as soon as the upload finishes.</p>
  </div>
</body>
</html>`;
}

export function renderVideoReviewPage(
  cfg: Pick<Config, "publicContentOrigin">,
  title: string,
  asset: AssetRow,
): string {
  const safeTitle = escapeHtml(title);
  const videoUrl = assetUrl(cfg, asset.id);
  const posterUrl = assetUrl(cfg, asset.id, "poster");
  const originalUrl = assetUrl(cfg, asset.id, "original");
  const infoUrl = `${cfg.publicContentOrigin}/_blob/${asset.id}/info`;
  const initialJson = JSON.stringify({
    assetId: asset.id,
    title,
    filename: asset.filename,
    videoUrl,
    posterUrl,
    originalUrl,
    infoUrl,
    playable: asset.playable,
    transcodeStatus: asset.transcodeStatus,
    transcodeError: asset.transcodeError,
    durationSec: asset.durationSec,
    vcodec: asset.vcodec,
    acodec: asset.acodec,
    width: asset.width,
    height: asset.height,
    fps: asset.fps,
    size: asset.size,
    hasPoster: asset.posterSha !== null,
    hasOriginal: asset.originalSha !== null,
  }).replace(/[<>\u2028\u2029]/g, (c) => ({ "<": "\\u003c", ">": "\\u003e", "\u2028": "\\u2028", "\u2029": "\\u2029" }[c]!));

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="folio-theme" content="none">
<title>${safeTitle}</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0c0e12; --surface: #151820; --surface-2: #1e222d; --border: #2b3140;
    --text: #eef1f7; --muted: #939cad; --accent: #38bdf8; --pin: #ea580c; --danger: #f87171;
  }
  [data-folio-theme="light"] {
    color-scheme: light;
    --bg: #f5f6f8; --surface: #ffffff; --surface-2: #eceff4; --border: #d5dae3;
    --text: #141821; --muted: #5b6475; --accent: #0284c7; --pin: #ea580c; --danger: #dc2626;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 13px/1.45 system-ui, -apple-system, sans-serif; }
  .review { display: flex; flex-direction: column; height: 100vh; }
  .banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 16px; background: var(--surface); border-bottom: 1px solid var(--border); font-size: 13px; }
  .banner[hidden] { display: none; }
  .banner.error { color: var(--danger); }
  .stage { flex: 1 1 auto; min-height: 0; display: grid; place-items: center; background: #000; position: relative; overflow: hidden; }
  video { max-width: 100%; max-height: 100%; width: auto; height: auto; display: block; outline: none; background: #000; }
  .placeholder { padding: 28px; text-align: center; color: #d1d5db; max-width: 480px; }
  .placeholder img { max-width: 100%; max-height: 45vh; border-radius: 8px; margin-bottom: 14px; border: 1px solid #2b3140; }
  .controls { flex: none; background: var(--surface); border-top: 1px solid var(--border); padding: 10px 16px 12px; display: flex; flex-direction: column; gap: 8px; }
  .timeline-wrap { position: relative; padding: 8px 0 4px; cursor: pointer; user-select: none; }
  .timeline-track { position: relative; height: 6px; border-radius: 3px; background: var(--surface-2); }
  .timeline-fill { position: absolute; left: 0; top: 0; bottom: 0; width: 0%; border-radius: 3px; background: var(--accent); pointer-events: none; }
  .timeline-pins { position: absolute; inset: 0; pointer-events: none; }
  .tc-pin {
    position: absolute; top: 50%; transform: translate(-50%, -50%);
    width: 16px; height: 16px; border-radius: 50%; border: 2px solid #fff;
    background: var(--pin); color: #fff; font: 700 9px/1 system-ui, sans-serif;
    display: grid; place-items: center; cursor: pointer; pointer-events: auto; padding: 0;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.45);
  }
  .tc-pin.active { outline: 2px solid var(--accent); transform: translate(-50%, -50%) scale(1.15); }
  .bar-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
  .btn-group { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
  button, select, a.btn {
    appearance: none; border: 1px solid var(--border); border-radius: 6px;
    background: var(--surface-2); color: var(--text); font: inherit; font-size: 12px; font-weight: 500;
    padding: 4px 9px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 4px;
  }
  button:hover, select:hover, a.btn:hover { border-color: var(--accent); }
  button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
  button:disabled { opacity: 0.45; cursor: default; }
  .tc-readout { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; color: var(--text); white-space: nowrap; }
  .meta { color: var(--muted); font-size: 12px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .hint { color: var(--muted); font-size: 11.5px; }
</style>
</head>
<body>
<div class="review">
  <div id="status-banner" class="banner" role="status" hidden>
    <span id="status-text"></span>
    <a id="banner-download" class="btn" download hidden>Download original</a>
  </div>
  <div class="stage">
    <video id="folio-video" playsinline preload="metadata"></video>
    <div id="stage-placeholder" class="placeholder" hidden>
      <img id="placeholder-poster" alt="" hidden>
      <p id="placeholder-msg"></p>
    </div>
  </div>
  <div class="controls">
    <div id="timeline" class="timeline-wrap" role="slider" aria-label="Video timeline" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="0">
      <div class="timeline-track">
        <div id="timeline-fill" class="timeline-fill"></div>
        <div id="timeline-pins" class="timeline-pins"></div>
      </div>
    </div>
    <div class="bar-row">
      <div class="btn-group">
        <button id="btn-play" type="button" title="Play / Pause (Space / K)">Play</button>
        <button id="btn-back5" type="button" title="Back 5s (J)">-5s</button>
        <button id="btn-prevf" type="button" title="Previous frame (, or Left)">-1f</button>
        <button id="btn-nextf" type="button" title="Next frame (. or Right)">+1f</button>
        <button id="btn-fwd5" type="button" title="Forward 5s (L)">+5s</button>
        <select id="sel-speed" aria-label="Playback speed">
          <option value="0.25">0.25&times;</option>
          <option value="0.5">0.5&times;</option>
          <option value="1" selected>1&times;</option>
          <option value="1.5">1.5&times;</option>
          <option value="2">2&times;</option>
        </select>
        <button id="btn-loop" type="button" aria-pressed="false" title="Loop (R)">Loop</button>
        <button id="btn-mute" type="button" aria-pressed="false" title="Mute (M)">Mute</button>
        <span id="tc-readout" class="tc-readout">00:00.00 / 00:00.00 &middot; f0</span>
      </div>
      <div class="meta">
        <span id="tech-meta"></span>
        <a id="btn-original" class="btn" download hidden>Download original</a>
        <span class="hint">Press Comment in the bar and click the frame to pin a timecode note.</span>
      </div>
    </div>
  </div>
</div>
<script>
(() => {
  const initial = ${initialJson};

  const video = document.getElementById("folio-video");
  const placeholder = document.getElementById("stage-placeholder");
  const placeholderPoster = document.getElementById("placeholder-poster");
  const placeholderMsg = document.getElementById("placeholder-msg");
  const statusBanner = document.getElementById("status-banner");
  const statusText = document.getElementById("status-text");
  const bannerDownload = document.getElementById("banner-download");
  const timeline = document.getElementById("timeline");
  const timelineFill = document.getElementById("timeline-fill");
  const timelinePins = document.getElementById("timeline-pins");
  const btnPlay = document.getElementById("btn-play");
  const btnBack5 = document.getElementById("btn-back5");
  const btnPrevF = document.getElementById("btn-prevf");
  const btnNextF = document.getElementById("btn-nextf");
  const btnFwd5 = document.getElementById("btn-fwd5");
  const selSpeed = document.getElementById("sel-speed");
  const btnLoop = document.getElementById("btn-loop");
  const btnMute = document.getElementById("btn-mute");
  const tcReadout = document.getElementById("tc-readout");
  const techMeta = document.getElementById("tech-meta");
  const btnOriginal = document.getElementById("btn-original");

  let meta = { ...initial };
  let pins = [];
  let loadedPlayable = false;
  let pollTimer = 0;

  function fmtTc(sec) {
    const safe = Number.isFinite(sec) && sec >= 0 ? sec : 0;
    const totalCs = Math.round(safe * 100);
    const cs = totalCs % 100;
    const totalSec = Math.floor(totalCs / 100);
    const s = totalSec % 60;
    const totalMin = Math.floor(totalSec / 60);
    const m = totalMin % 60;
    const h = Math.floor(totalMin / 60);
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? pad(h) + ":" + pad(m) + ":" + pad(s) + "." + pad(cs) : pad(m) + ":" + pad(s) + "." + pad(cs);
  }

  function fmtSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "";
    if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    if (bytes >= 1024) return Math.round(bytes / 1024) + " KB";
    return bytes + " B";
  }

  const fpsOf = () => (typeof meta.fps === "number" && meta.fps >= 1 ? meta.fps : 24);
  const durationOf = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (meta.durationSec ?? 0));

  function updateReadout() {
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const dur = durationOf();
    const frame = Math.round(cur * fpsOf());
    tcReadout.textContent = fmtTc(cur) + " / " + fmtTc(dur) + " · f" + frame;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    timelineFill.style.width = pct + "%";
    timeline.setAttribute("aria-valuenow", String(Math.round(pct)));
    btnPlay.textContent = video.paused ? "Play" : "Pause";
  }

  function renderPins() {
    const dur = durationOf();
    timelinePins.replaceChildren();
    if (dur <= 0) return;
    for (const p of pins) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tc-pin" + (p.active ? " active" : "");
      btn.textContent = String(p.n);
      btn.title = "Comment #" + p.n + " at " + fmtTc(p.timeSec);
      btn.style.left = Math.min(100, Math.max(0, (p.timeSec / dur) * 100)) + "%";
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        video.pause();
        video.currentTime = p.timeSec;
        updateReadout();
        window.dispatchEvent(new CustomEvent("folio:open-pin", { detail: { id: p.id } }));
      });
      timelinePins.append(btn);
    }
  }

  function applyMeta() {
    const parts = [];
    if (meta.width && meta.height) parts.push(meta.width + "×" + meta.height);
    if (meta.fps) parts.push(meta.fps + " fps");
    const codecs = [meta.vcodec, meta.acodec].filter(Boolean).join(" / ");
    if (codecs) parts.push(codecs.toUpperCase());
    const sz = fmtSize(meta.size);
    if (sz) parts.push(sz);
    techMeta.textContent = parts.join(" · ");

    const showOrig = Boolean(meta.hasOriginal || !meta.playable);
    btnOriginal.hidden = !showOrig;
    bannerDownload.hidden = !showOrig;
    if (showOrig) {
      btnOriginal.href = initial.originalUrl;
      bannerDownload.href = initial.originalUrl;
    }

    if (meta.hasPoster) {
      video.poster = initial.posterUrl;
      placeholderPoster.src = initial.posterUrl;
      placeholderPoster.hidden = false;
    }

    if (meta.playable) {
      statusBanner.hidden = true;
      statusBanner.classList.remove("error");
      placeholder.hidden = true;
      video.hidden = false;
      if (!loadedPlayable) {
        loadedPlayable = true;
        video.src = initial.videoUrl + (meta.transcodeStatus === "ready" ? "?ready=1" : "");
      }
      clearTimeout(pollTimer);
    } else if (meta.transcodeStatus === "pending" || meta.transcodeStatus === "converting") {
      statusBanner.hidden = false;
      statusBanner.classList.remove("error");
      statusText.textContent = "Converting video to browser-playable H.264/AAC… Original file is preserved.";
      video.hidden = true;
      placeholder.hidden = false;
      placeholderMsg.textContent = "Converting " + (meta.filename || "video") + " to H.264/AAC in the background…";
      clearTimeout(pollTimer);
      pollTimer = setTimeout(refreshInfo, 2500);
    } else {
      statusBanner.hidden = false;
      statusBanner.classList.add("error");
      statusText.textContent = meta.transcodeError
        ? "Could not convert video for browser playback: " + meta.transcodeError
        : "This video codec cannot be played directly in the browser.";
      video.hidden = true;
      placeholder.hidden = false;
      placeholderMsg.textContent = statusText.textContent;
      clearTimeout(pollTimer);
    }
    updateReadout();
    renderPins();
  }

  async function refreshInfo() {
    try {
      const res = await fetch(initial.infoUrl, { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const fresh = await res.json();
      meta = { ...meta, ...fresh };
      applyMeta();
    } catch {
      if (!meta.playable && (meta.transcodeStatus === "pending" || meta.transcodeStatus === "converting")) {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(refreshInfo, 4000);
      }
    }
  }

  function stepFrames(delta) {
    if (!meta.playable) return;
    video.pause();
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const step = 1 / fpsOf();
    const dur = durationOf();
    const next = Math.max(0, Math.min(dur > 0 ? dur : Infinity, cur + delta * step));
    video.currentTime = next;
    updateReadout();
  }

  function seekRelative(deltaSec) {
    if (!meta.playable) return;
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const dur = durationOf();
    video.currentTime = Math.max(0, Math.min(dur > 0 ? dur : Infinity, cur + deltaSec));
    updateReadout();
  }

  function seekToClientX(clientX) {
    const rect = timeline.getBoundingClientRect();
    const dur = durationOf();
    if (rect.width <= 0 || dur <= 0) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    video.currentTime = ratio * dur;
    updateReadout();
  }

  btnPlay.addEventListener("click", () => {
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  });
  video.addEventListener("click", () => {
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  });
  btnBack5.addEventListener("click", () => seekRelative(-5));
  btnFwd5.addEventListener("click", () => seekRelative(5));
  btnPrevF.addEventListener("click", () => stepFrames(-1));
  btnNextF.addEventListener("click", () => stepFrames(1));
  selSpeed.addEventListener("change", () => {
    video.playbackRate = Number(selSpeed.value) || 1;
  });
  btnLoop.addEventListener("click", () => {
    video.loop = !video.loop;
    btnLoop.setAttribute("aria-pressed", String(video.loop));
  });
  btnMute.addEventListener("click", () => {
    video.muted = !video.muted;
    btnMute.setAttribute("aria-pressed", String(video.muted));
    btnMute.textContent = video.muted ? "Unmute" : "Mute";
  });

  let scrubbing = false;
  timeline.addEventListener("pointerdown", (ev) => {
    if (ev.target.closest(".tc-pin")) return;
    scrubbing = true;
    timeline.setPointerCapture(ev.pointerId);
    seekToClientX(ev.clientX);
  });
  timeline.addEventListener("pointermove", (ev) => {
    if (scrubbing) seekToClientX(ev.clientX);
  });
  timeline.addEventListener("pointerup", () => { scrubbing = false; });
  timeline.addEventListener("pointercancel", () => { scrubbing = false; });

  video.addEventListener("timeupdate", updateReadout);
  video.addEventListener("seeked", updateReadout);
  video.addEventListener("play", updateReadout);
  video.addEventListener("pause", updateReadout);
  video.addEventListener("loadedmetadata", () => { updateReadout(); renderPins(); });
  video.addEventListener("folio:seek", () => updateReadout());

  window.addEventListener("folio:timecode-pins", (ev) => {
    pins = Array.isArray(ev.detail?.pins) ? ev.detail.pins : [];
    renderPins();
  });

  window.addEventListener("folio:asset-updated", (ev) => {
    if (ev.detail?.assetId === initial.assetId) void refreshInfo();
  });

  window.addEventListener("keydown", (ev) => {
    if (!meta.playable || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (ev.key === " " && (tag === "BUTTON" || tag === "A")) return;
    if (ev.key === " " || ev.key === "k" || ev.key === "K") {
      ev.preventDefault();
      btnPlay.click();
    } else if (ev.key === "," || ev.key === "ArrowLeft") {
      ev.preventDefault();
      stepFrames(-1);
    } else if (ev.key === "." || ev.key === "ArrowRight") {
      ev.preventDefault();
      stepFrames(1);
    } else if (ev.key === "j" || ev.key === "J") {
      ev.preventDefault();
      seekRelative(-5);
    } else if (ev.key === "l" || ev.key === "L") {
      ev.preventDefault();
      seekRelative(5);
    } else if (ev.key === "r" || ev.key === "R") {
      ev.preventDefault();
      btnLoop.click();
    } else if (ev.key === "m" || ev.key === "M") {
      ev.preventDefault();
      btnMute.click();
    }
  });

  applyMeta();
  void refreshInfo();
})();
</script>
</body>
</html>`;
}
