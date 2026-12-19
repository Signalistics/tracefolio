// Gallery: resumable chunked video upload modal.
import { SESSION_EXPIRED, api, apiResponse, notifySignedOut } from "./api.js";

export function mountVideoUpload({ getActiveCollection }) {
  // ---- upload video modal (resumable chunked upload) ----

  const uploadVideoButton = document.getElementById("folio-upload-video");
  const videoDialog = document.getElementById("folio-video-dialog");
  const videoForm = document.getElementById("folio-video-form");
  const videoFileInput = document.getElementById("folio-video-file");
  const videoTitleInput = document.getElementById("folio-video-title");
  const videoDescInput = document.getElementById("folio-video-description");
  const videoProgressWrap = document.getElementById("folio-video-progress-wrap");
  const videoProgressBar = document.getElementById("folio-video-progress");
  const videoProgressText = document.getElementById("folio-video-progress-text");
  const videoStatus = document.getElementById("folio-video-status");
  const videoCancelButton = document.getElementById("folio-video-cancel");
  const videoSubmitButton = document.getElementById("folio-video-submit");

  const VIDEO_EXT_MIME = {
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
    ogv: "video/ogg",
    "3gp": "video/3gpp",
    mpeg: "video/mpeg",
    mpg: "video/mpeg",
    ts: "video/mp2t",
  };

  function inferVideoType(file) {
    if (file.type && file.type.startsWith("video/")) return file.type.split(";")[0].trim();
    const ext = (file.name.split(".").pop() ?? "").toLowerCase();
    return VIDEO_EXT_MIME[ext] ?? "video/mp4";
  }

  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  let activeUpload = null;

  function resetVideoDialog() {
    videoForm.reset();
    videoProgressWrap.hidden = true;
    videoProgressBar.value = 0;
    videoProgressText.textContent = "0%";
    videoStatus.textContent = "";
    videoStatus.classList.remove("error");
    videoFileInput.disabled = false;
    videoTitleInput.disabled = false;
    videoDescInput.disabled = false;
    videoSubmitButton.disabled = false;
  }

  function setVideoUploading(busy) {
    videoFileInput.disabled = busy;
    videoTitleInput.disabled = busy;
    videoDescInput.disabled = busy;
    videoSubmitButton.disabled = busy;
  }

  async function abortActiveUpload() {
    const current = activeUpload;
    if (!current) return;
    activeUpload = null;
    current.cancelled = true;
    current.controller.abort();
    if (current.artifactId && current.uploadId) {
      const artBase = `/api/artifacts/${encodeURIComponent(current.artifactId)}`;
      await api(`${artBase}/uploads/${encodeURIComponent(current.uploadId)}`, { method: "DELETE" }).catch(() => {});
      await api(artBase, { method: "DELETE" }).catch(() => {});
    }
  }

  uploadVideoButton.addEventListener("click", () => {
    resetVideoDialog();
    videoDialog.showModal();
  });

  videoCancelButton.addEventListener("click", async () => {
    await abortActiveUpload();
    videoDialog.close();
  });

  videoDialog.addEventListener("cancel", (event) => {
    if (activeUpload) {
      event.preventDefault();
      void abortActiveUpload().then(() => videoDialog.close());
    }
  });

  async function queryServerOffset(artBase, uploadId, signal) {
    const res = await fetch(`${artBase}/uploads/${encodeURIComponent(uploadId)}`, {
      method: "HEAD",
      credentials: "same-origin",
      redirect: "manual",
      signal,
    });
    if (res.type === "opaqueredirect" || res.status === 401) {
      notifySignedOut();
      return { signedOut: true, offset: null };
    }
    if (!res.ok) return { signedOut: false, offset: null };
    const raw = res.headers.get("upload-offset");
    const parsed = raw === null ? NaN : Number(raw);
    return { signedOut: false, offset: Number.isInteger(parsed) && parsed >= 0 ? parsed : null };
  }

  videoForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (activeUpload) return;
    const file = videoFileInput.files?.[0];
    if (!file) {
      videoStatus.textContent = "Choose a video file first.";
      videoStatus.classList.add("error");
      return;
    }
    if (file.size === 0) {
      videoStatus.textContent = "That file is empty.";
      videoStatus.classList.add("error");
      return;
    }

    const controller = new AbortController();
    const state = { artifactId: null, uploadId: null, controller, cancelled: false };
    activeUpload = state;
    setVideoUploading(true);
    videoStatus.classList.remove("error");
    videoStatus.textContent = "Starting upload…";
    videoProgressWrap.hidden = false;
    videoProgressBar.value = 0;
    videoProgressText.textContent = `0% (0 B / ${formatBytes(file.size)})`;

    try {
      const titleVal = videoTitleInput.value.trim();
      const descVal = videoDescInput.value.trim();
      const created = await api("/api/artifacts/video", {
        method: "POST",
        body: {
          filename: file.name,
          contentType: inferVideoType(file),
          size: file.size,
          ...(titleVal ? { title: titleVal } : {}),
          ...(descVal ? { description: descVal } : {}),
          ...(getActiveCollection()?.canAdd ? { collectionId: getActiveCollection().id } : {}),
        },
        signal: controller.signal,
      });
      if (state.cancelled) {
        const orphanBase = `/api/artifacts/${encodeURIComponent(created.artifact.id)}`;
        await api(`${orphanBase}/uploads/${encodeURIComponent(created.upload.id)}`, { method: "DELETE" }).catch(() => {});
        await api(orphanBase, { method: "DELETE" }).catch(() => {});
        return;
      }

      state.artifactId = created.artifact.id;
      state.uploadId = created.upload.id;
      const artBase = `/api/artifacts/${encodeURIComponent(created.artifact.id)}`;
      const chunkBytes = created.upload.chunkBytes || 8 * 1024 * 1024;
      let offset = created.upload.offset || 0;
      let retries = 0;

      videoStatus.textContent = "Uploading…";

      while (offset < file.size) {
        if (state.cancelled) return;
        const end = Math.min(offset + chunkBytes, file.size);
        const chunk = file.slice(offset, end);
        try {
          const { data } = await apiResponse(
            `${artBase}/uploads/${encodeURIComponent(state.uploadId)}?offset=${offset}`,
            {
              method: "PUT",
              body: chunk,
              headers: { "Content-Type": "application/octet-stream" },
              signal: controller.signal,
            },
          );
          retries = 0;
          if (data.done) {
            offset = file.size;
          } else {
            offset = data.upload.offset;
          }
          const pct = Math.min(100, Math.round((offset / file.size) * 100));
          videoProgressBar.value = pct;
          videoProgressText.textContent = `${pct}% (${formatBytes(offset)} / ${formatBytes(file.size)})`;
          if (data.done) {
            activeUpload = null;
            videoStatus.textContent = "Opening video review…";
            location.href = `/a/${encodeURIComponent(created.artifact.id)}`;
            return;
          }
        } catch (err) {
          if (state.cancelled || err?.name === "AbortError" || err?.code === SESSION_EXPIRED) return;
          const retryable = err?.status === undefined || err.status === 0 || err.status >= 500 || err.code === "offset_mismatch" || err.code === "busy";
          if (!retryable || retries >= 5) throw err;
          retries++;
          videoStatus.textContent = `Connection interrupted — resuming (attempt ${retries}/5)…`;
          await new Promise((r) => setTimeout(r, Math.min(500 * retries, 3000)));
          if (state.cancelled) return;
          try {
            const check = await queryServerOffset(artBase, state.uploadId, controller.signal);
            if (check.signedOut) return;
            if (check.offset !== null) offset = check.offset;
          } catch (headErr) {
            if (state.cancelled || headErr?.name === "AbortError") return;
            // Network still unreachable: let the next loop attempt retry until the retry cap is hit.
          }
        }
      }
    } catch (err) {
      if (state.cancelled || err?.name === "AbortError" || err?.code === SESSION_EXPIRED) return;
      videoStatus.textContent = err?.message || "Upload failed.";
      videoStatus.classList.add("error");
      if (state.artifactId && state.uploadId) {
        const artBase = `/api/artifacts/${encodeURIComponent(state.artifactId)}`;
        await api(`${artBase}/uploads/${encodeURIComponent(state.uploadId)}`, { method: "DELETE" }).catch(() => {});
        await api(artBase, { method: "DELETE" }).catch(() => {});
      }
      activeUpload = null;
      setVideoUploading(false);
    }
  });

}
