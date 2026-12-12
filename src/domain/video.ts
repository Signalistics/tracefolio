// Domain: what a browser can play, and making an uploaded video ready to serve. Shells out to
// ffprobe/ffmpeg with argument arrays (never a shell string), niced so a remux or background
// transcode never competes with the machine's other jobs, and bounded by a timeout.
import { mkdirSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config";
import { blobPath, putBlob } from "../store/blobs";

export type VideoFacts = {
  playable: boolean;
  hasVideoStream: boolean;
  durationSec?: number;
  vcodec?: string;
  acodec?: string;
  width?: number;
  height?: number;
  fps?: number;
};

const FFMPEG = "ffmpeg"; // found on the PATH when it runs; ffprobe ships beside it
const TOOL_TIMEOUT_MS = 10 * 60_000;
const TRANSCODE_TIMEOUT_MS = 60 * 60_000;
const PLAYABLE_VCODECS = new Set(["h264", "vp8", "vp9", "av1"]);
const WEBM_VCODECS = new Set(["vp8", "vp9", "av1"]);
const WEBM_ACODECS = new Set(["vorbis", "opus"]);
const POSTER_WIDTH = 640;

type Run = { ok: boolean; stdout: string; stderr: string; aborted?: boolean };

async function run(command: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Run> {
  if (opts.signal?.aborted) return { ok: false, stdout: "", stderr: "aborted", aborted: true };
  const proc = Bun.spawn(["nice", "-n", "10", ...command], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs ?? TOOL_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ok: !aborted && code === 0, stdout, stderr: stderr.trim(), ...(aborted ? { aborted: true } : {}) };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

type ProbedStream = {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  disposition?: { attached_pic?: number };
};
type Probed = { format?: { format_name?: string; duration?: string; tags?: { major_brand?: string } }; streams?: ProbedStream[] };

function parseFrameRate(raw: string | undefined): number | undefined {
  if (!raw || raw === "0/0") return undefined;
  const parts = raw.split("/");
  const num = Number(parts[0]);
  const den = parts.length === 2 ? Number(parts[1]) : 1;
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return undefined;
  const fps = num / den;
  if (fps < 1 || fps > 240) return undefined;
  return Math.round(fps * 1000) / 1000;
}

// What a browser plays: MP4 (not QuickTime, which shares ffprobe's "mov,mp4,..." name) with h264, vp9
// or av1, or WebM with vp8, vp9 or av1 and vorbis/opus sound. ffprobe reports every Matroska file
// as "matroska,webm", so the codecs are what tell a WebM from an .mkv a browser will not play.
function playable(format: NonNullable<Probed["format"]>, vcodec: string | undefined, acodec: string | undefined): boolean {
  if (!vcodec || !PLAYABLE_VCODECS.has(vcodec)) return false;
  const names = (format.format_name ?? "").split(",");
  if (names.includes("matroska") || names.includes("webm")) {
    return WEBM_VCODECS.has(vcodec) && (acodec === undefined || WEBM_ACODECS.has(acodec));
  }
  return names.includes("mp4") && format.tags?.major_brand?.trim() !== "qt";
}

// Unprobeable files (not a video at all, or damaged) come back as { playable: false, hasVideoStream: false };
// the caller keeps them as uploaded.
export async function probeVideo(path: string, signal?: AbortSignal): Promise<VideoFacts> {
  const result = await run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], { signal });
  if (!result.ok) return { playable: false, hasVideoStream: false };
  let probed: Probed;
  try {
    probed = JSON.parse(result.stdout) as Probed;
  } catch {
    return { playable: false, hasVideoStream: false };
  }
  const streams = probed.streams ?? [];
  // A cover picture inside an audio file is a "video" stream, but not a video.
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = streams.find((s) => s.codec_type === "audio");
  const duration = Number(probed.format?.duration);
  const fps = parseFrameRate(video?.avg_frame_rate) ?? parseFrameRate(video?.r_frame_rate);
  return {
    playable: !!probed.format && playable(probed.format, video?.codec_name, audio?.codec_name),
    hasVideoStream: video !== undefined,
    ...(Number.isFinite(duration) ? { durationSec: duration } : {}),
    ...(video?.codec_name ? { vcodec: video.codec_name } : {}),
    ...(audio?.codec_name ? { acodec: audio.codec_name } : {}),
    ...(video?.width ? { width: video.width } : {}),
    ...(video?.height ? { height: video.height } : {}),
    ...(fps !== undefined ? { fps } : {}),
  };
}

// True when the file's top-level boxes put the media data (mdat) before the index (moov): the
// browser cannot start playing, or seek, until the whole file has arrived. Only box headers are read.
export async function moovFollowsMdat(path: string): Promise<boolean> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const head = Buffer.alloc(16);
    let pos = 0;
    while (pos + 8 <= size) {
      const { bytesRead } = await file.read(head, 0, 16, pos);
      if (bytesRead < 8) break;
      const type = head.toString("latin1", 4, 8);
      if (type === "moov") return false;
      if (type === "mdat") return true;
      let boxSize = head.readUInt32BE(0);
      if (boxSize === 1) {
        if (bytesRead < 16) break;
        boxSize = Number(head.readBigUInt64BE(8)); // 64-bit size follows the type
      }
      if (boxSize < 8) break; // 0 runs to end of file; anything else this small is not a box
      pos += boxSize;
    }
    return false;
  } finally {
    await file.close();
  }
}

// The ffmpeg the runs below will start, or null when the PATH has none: then a video is kept as it was
// uploaded, with no poster and no background conversion.
export function ffmpegPath(): string | null {
  return Bun.which(FFMPEG);
}

// A ffmpeg run that writes `name` under <dataDir>/tmp and stores the result as a blob.
async function makeBlob(
  cfg: Config,
  name: string,
  args: (out: string) => string[],
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ sha: string; size: number } | { error: string; aborted?: boolean }> {
  mkdirSync(join(cfg.dataDir, "tmp"), { recursive: true });
  const out = join(cfg.dataDir, "tmp", `video-${crypto.randomUUID()}-${name}`);
  try {
    const result = await run([FFMPEG, "-nostdin", "-v", "error", "-y", ...args(out)], opts);
    if (!result.ok) {
      if (!result.aborted) console.error(`ffmpeg ${name} failed: ${result.stderr}`);
      return { error: result.stderr || `ffmpeg ${name} failed`, aborted: result.aborted };
    }
    return await putBlob(cfg.dataDir, Bun.file(out).stream());
  } finally {
    rmSync(out, { force: true });
  }
}

export async function extractPoster(
  cfg: Config,
  sha: string,
  durationSec: number | undefined,
  signal?: AbortSignal,
): Promise<string | null> {
  const at = Math.min(1, (durationSec ?? 0) / 2);
  const res = await makeBlob(
    cfg,
    "poster.webp",
    (out) => [
      "-ss", String(at), "-i", blobPath(cfg.dataDir, sha), "-frames:v", "1",
      "-vf", `scale=${POSTER_WIDTH}:-2`, "-c:v", "libwebp", out,
    ],
    { signal },
  );
  return "sha" in res ? res.sha : null;
}

// Makes a playable video ready to serve: remuxes it (no re-encode) when its index trails the media
// data, and takes a poster frame. The returned sha is the file to serve, the stored one when no
// remux was needed or possible; the original blob is left for purgeTrash.
export async function prepareVideo(
  cfg: Config,
  sha: string,
  durationSec: number | undefined,
): Promise<{ sha: string; posterSha?: string }> {
  let served = sha;
  if (await moovFollowsMdat(blobPath(cfg.dataDir, sha))) {
    // -map 0 keeps every stream; the default would keep one video and one audio track.
    const remuxed = await makeBlob(cfg, "remux.mp4", (out) => [
      "-i", blobPath(cfg.dataDir, sha), "-map", "0", "-c", "copy", "-movflags", "+faststart", out,
    ]);
    if ("sha" in remuxed) served = remuxed.sha;
  }
  const posterSha = await extractPoster(cfg, served, durationSec);
  return { sha: served, ...(posterSha ? { posterSha } : {}) };
}

// Converts an unplayable video master (e.g. HEVC, ProRes, MKV, QuickTime, AVI) to a browser-playable
// H.264/AAC MP4 with +faststart and yuv420p pixel format (even dimensions enforced by scale filter).
export async function transcodeVideo(
  cfg: Config,
  srcSha: string,
  hasAudio: boolean,
  signal?: AbortSignal,
): Promise<{ sha: string; size: number } | { error: string; aborted?: boolean }> {
  const audioArgs = hasAudio ? ["-map", "0:a:0?", "-c:a", "aac", "-b:a", "192k"] : ["-an"];
  return makeBlob(
    cfg,
    "transcode.mp4",
    (out) => [
      "-i", blobPath(cfg.dataDir, srcSha),
      "-map", "0:v:0",
      ...audioArgs,
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v", "libx264",
      "-preset", "medium",
      "-crf", "20",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      out,
    ],
    { timeoutMs: TRANSCODE_TIMEOUT_MS, signal },
  );
}
