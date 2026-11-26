// Domain: what a browser can play, and making an uploaded video ready to serve. Shells out to
// ffprobe/ffmpeg with argument arrays (never a shell string), niced so a transcode-free remux never
// competes with the machine's other jobs, and bounded by a timeout.
import { mkdirSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../config";
import { blobPath, putBlob } from "../store/blobs";

export type VideoFacts = {
  playable: boolean;
  durationSec?: number;
  vcodec?: string;
  acodec?: string;
  width?: number;
  height?: number;
};

const FFMPEG = "ffmpeg"; // found on the PATH when it runs; ffprobe ships beside it
const TOOL_TIMEOUT_MS = 10 * 60_000;
const PLAYABLE_VCODECS = new Set(["h264", "vp8", "vp9", "av1"]);
const WEBM_VCODECS = new Set(["vp8", "vp9", "av1"]);
const WEBM_ACODECS = new Set(["vorbis", "opus"]);
const POSTER_WIDTH = 640;

type Run = { ok: boolean; stdout: string; stderr: string };

async function run(command: string[]): Promise<Run> {
  const proc = Bun.spawn(["nice", "-n", "10", ...command], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: TOOL_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, stdout, stderr: stderr.trim() };
}

type ProbedStream = {
  codec_type?: string; codec_name?: string; width?: number; height?: number; disposition?: { attached_pic?: number };
};
type Probed = { format?: { format_name?: string; duration?: string; tags?: { major_brand?: string } }; streams?: ProbedStream[] };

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

// Unprobeable files (not a video at all, or damaged) come back as { playable: false }; the caller
// keeps them as uploaded.
export async function probeVideo(path: string): Promise<VideoFacts> {
  const result = await run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path]);
  if (!result.ok) return { playable: false };
  let probed: Probed;
  try {
    probed = JSON.parse(result.stdout) as Probed;
  } catch {
    return { playable: false };
  }
  const streams = probed.streams ?? [];
  // A cover picture inside an audio file is a "video" stream, but not a video.
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = streams.find((s) => s.codec_type === "audio");
  const duration = Number(probed.format?.duration);
  return {
    playable: !!probed.format && playable(probed.format, video?.codec_name, audio?.codec_name),
    ...(Number.isFinite(duration) ? { durationSec: duration } : {}),
    ...(video?.codec_name ? { vcodec: video.codec_name } : {}),
    ...(audio?.codec_name ? { acodec: audio.codec_name } : {}),
    ...(video?.width ? { width: video.width } : {}),
    ...(video?.height ? { height: video.height } : {}),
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
// uploaded, with no poster.
export function ffmpegPath(): string | null {
  return Bun.which(FFMPEG);
}

// A ffmpeg run that writes `name` under <dataDir>/tmp and stores the result as a blob. Null when
// ffmpeg failed: a missing poster or an un-remuxed file is not worth refusing the upload for.
async function makeBlob(cfg: Config, name: string, args: (out: string) => string[]): Promise<string | null> {
  mkdirSync(join(cfg.dataDir, "tmp"), { recursive: true });
  const out = join(cfg.dataDir, "tmp", `video-${crypto.randomUUID()}-${name}`);
  try {
    const result = await run([FFMPEG, "-nostdin", "-v", "error", "-y", ...args(out)]);
    if (!result.ok) {
      console.error(`ffmpeg ${name} failed: ${result.stderr}`);
      return null;
    }
    return (await putBlob(cfg.dataDir, Bun.file(out).stream())).sha;
  } finally {
    rmSync(out, { force: true });
  }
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
    if (remuxed) served = remuxed;
  }
  const at = Math.min(1, (durationSec ?? 0) / 2);
  const posterSha = await makeBlob(cfg, "poster.webp", (out) => [
    "-ss", String(at), "-i", blobPath(cfg.dataDir, served), "-frames:v", "1",
    "-vf", `scale=${POSTER_WIDTH}:-2`, "-c:v", "libwebp", out,
  ]);
  return { sha: served, ...(posterSha ? { posterSha } : {}) };
}
