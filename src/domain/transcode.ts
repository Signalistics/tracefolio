// Background video transcode worker: converts unplayable uploaded masters (HEVC, ProRes, QuickTime,
// MKV, AVI, etc.) to browser-playable H.264/AAC MP4 with +faststart while preserving `original_sha`.
// Runs one ffmpeg job at a time (nice -n 10), resumes pending/converting rows on startup, holds
// blobs against purgeTrash while working, and aborts cleanly on server shutdown before db.close().
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { blobPath, hasBlob } from "../store/blobs";
import { holdBlob, releaseBlobs } from "./artifacts";
import { emitChange } from "./changes";
import { extractPoster, ffmpegPath, probeVideo, transcodeVideo } from "./video";

export type VideoTranscoder = {
  enqueue: (assetId: string) => void;
  stop: () => Promise<void>;
  idle: () => Promise<void>;
};

type PendingRow = {
  id: string;
  artifact_id: string;
  uploader: string;
  sha: string;
  original_sha: string | null;
  acodec: string | null;
  poster_sha: string | null;
};

const MAX_ERR_CHARS = 300;
function sanitizeErr(cfg: Pick<Config, "dataDir">, msg: string): string {
  const escapedDir = cfg.dataDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const redacted = msg
    .replace(new RegExp(escapedDir, "g"), "<data>")
    .replace(/\/blobs\/[0-9a-f]{2}\/[0-9a-f]{64}/g, "/<blob>")
    .replace(/\/tmp\/video-[^\s:'"]+/g, "/<tmp>")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length <= MAX_ERR_CHARS ? redacted : `${redacted.slice(0, MAX_ERR_CHARS - 1)}…`;
}

export function startTranscoder(db: Database, cfg: Config): VideoTranscoder {
  const queue: string[] = [];
  const queued = new Set<string>();
  const stopCtrl = new AbortController();
  let stopped = false;
  let running: Promise<void> | null = null;

  const enqueue = (assetId: string): void => {
    if (stopped || queued.has(assetId)) return;
    queued.add(assetId);
    queue.push(assetId);
    kick();
  };

  const kick = (): void => {
    if (running !== null || stopped || queue.length === 0) return;
    running = drain().finally(() => {
      running = null;
      if (!stopped && queue.length > 0) kick();
    });
  };

  const processOne = async (assetId: string): Promise<void> => {
    if (stopped) return;
    const row = db
      .query(
        `SELECT id, artifact_id, uploader, sha, original_sha, acodec, poster_sha
         FROM assets WHERE id = ? AND transcode_status IN ('pending', 'converting')`,
      )
      .get(assetId) as PendingRow | null;
    if (!row) return;

    const fail = (reason: string) => {
      const res = db.query("UPDATE assets SET transcode_status = 'failed', transcode_error = ? WHERE id = ?")
        .run(sanitizeErr(cfg, reason), assetId);
      if (res.changes > 0) {
        emitChange(row.artifact_id, { type: "asset", assetId, status: "failed", uploader: row.uploader });
      }
    };

    const srcSha = row.original_sha ?? row.sha;
    if (!hasBlob(cfg.dataDir, srcSha)) {
      fail("source video blob is missing");
      return;
    }

    if (ffmpegPath() === null) {
      fail("ffmpeg is not installed on this server");
      return;
    }

    db.query("UPDATE assets SET transcode_status = 'converting', transcode_error = NULL WHERE id = ?").run(assetId);
    const held = [srcSha];
    holdBlob(srcSha);

    try {
      const converted = await transcodeVideo(cfg, srcSha, row.acodec !== null, stopCtrl.signal);
      if (stopped || ("aborted" in converted && converted.aborted)) {
        // Put back to pending so the next server start finishes it cleanly.
        if (!stopped) {
          db.query("UPDATE assets SET transcode_status = 'pending' WHERE id = ? AND transcode_status = 'converting'").run(assetId);
        }
        return;
      }
      if ("error" in converted) {
        console.error(`video transcode failed for ${assetId}: ${converted.error}`);
        fail(converted.error);
        return;
      }

      held.push(converted.sha);
      holdBlob(converted.sha);

      const facts = await probeVideo(blobPath(cfg.dataDir, converted.sha), stopCtrl.signal);
      if (stopped) return;
      let posterSha = row.poster_sha;
      if (posterSha === null) {
        posterSha = await extractPoster(cfg, converted.sha, facts.durationSec, stopCtrl.signal);
        if (posterSha !== null) {
          held.push(posterSha);
          holdBlob(posterSha);
        }
      }
      if (stopped) return;

      const updated = db.query(
        `UPDATE assets
         SET sha = ?, content_type = 'video/mp4', size = ?, playable = 1,
             duration_sec = COALESCE(?, duration_sec), vcodec = COALESCE(?, 'h264'),
             acodec = COALESCE(?, acodec), width = COALESCE(?, width), height = COALESCE(?, height),
             fps = COALESCE(?, fps), poster_sha = COALESCE(?, poster_sha),
             original_sha = COALESCE(original_sha, ?),
             transcode_status = 'ready', transcode_error = NULL
         WHERE id = ?`,
      ).run(
        converted.sha, converted.size,
        facts.durationSec ?? null, facts.vcodec ?? null, facts.acodec ?? null,
        facts.width ?? null, facts.height ?? null, facts.fps ?? null, posterSha,
        srcSha, assetId,
      );
      if (updated.changes > 0) {
        emitChange(row.artifact_id, { type: "asset", assetId, status: "ready", uploader: row.uploader });
      }
    } catch (err) {
      if (stopped) return;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`video transcode failed for ${assetId}:`, err);
      fail(msg);
    } finally {
      releaseBlobs(held);
    }
  };

  const drain = async (): Promise<void> => {
    while (!stopped && queue.length > 0) {
      const next = queue.shift()!;
      queued.delete(next);
      await processOne(next);
    }
  };

  // Resume any pending or interrupted conversions from before restart.
  const pending = db
    .query("SELECT id FROM assets WHERE transcode_status IN ('pending', 'converting') ORDER BY created_at, id")
    .all() as { id: string }[];
  for (const row of pending) enqueue(row.id);

  return {
    enqueue,
    stop: async () => {
      stopped = true;
      queue.length = 0;
      queued.clear();
      stopCtrl.abort();
      if (running !== null) await running;
    },
    idle: async () => {
      while (running !== null) await running;
    },
  };
}
