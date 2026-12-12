// Domain: resumable chunked asset uploads (`POST /uploads` -> `HEAD /uploads/:id` -> `PUT /uploads/:id?offset=`).
// Streams chunks straight to `<dataDir>/uploads/<id>.part` so multi-gigabyte video files survive
// dropped connections without buffering in RAM, enforcing per-type size limits, artifact quotas
// (counting bytes reserved by in-flight uploads), uploader ownership, and exact offset matching.
import type { Database } from "bun:sqlite";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config";
import { putBlob } from "../store/blobs";
import { NotFoundError } from "./artifacts";
import {
  AssetError, assetSizeClass, assetUsage, checkAssetContentType, checkAssetFilename, finalizeStoredAsset, reservedUploadUsage, sanitizeSvg,
  type AssetRow, type UploadHooks,
} from "./assets";
import { randomHex } from "./ids";
import { baseType } from "./mediatype";

export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // recommended client chunk size (8 MiB)
export const MAX_UPLOAD_CHUNK_BYTES = 64 * 1024 * 1024; // hard per-PUT ceiling (64 MiB)
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // abandoned partial uploads expire after 24 hours
export const UPLOAD_ID_RE = /^[0-9a-f]{32}$/;

export type UploadErrorCode =
  | "not_found"
  | "bad_request"
  | "bad_content_type"
  | "asset_too_large"
  | "quota_exceeded"
  | "not_uploader"
  | "offset_mismatch"
  | "busy"
  | "chunk_too_large";

export class UploadError extends Error {
  constructor(
    readonly code: UploadErrorCode,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "UploadError";
  }
}

export type UploadSession = {
  id: string;
  artifactId: string;
  uploader: string;
  filename: string;
  contentType: string;
  size: number;
  offset: number;
  chunkBytes: number;
  autoVideoPage: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
};

type DbUpload = {
  id: string;
  artifact_id: string;
  uploader: string;
  filename: string;
  content_type: string;
  total_bytes: number;
  received_bytes: number;
  auto_video_page: number;
  created_at: string;
  updated_at: string;
  expires_at: string;
};

function toSession(row: DbUpload): UploadSession {
  return {
    id: row.id,
    artifactId: row.artifact_id,
    uploader: row.uploader,
    filename: row.filename,
    contentType: row.content_type,
    size: row.total_bytes,
    offset: row.received_bytes,
    chunkBytes: UPLOAD_CHUNK_BYTES,
    autoVideoPage: row.auto_video_page === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

function uploadsDir(dataDir: string): string {
  return join(dataDir, "uploads");
}

function partPath(dataDir: string, id: string): string {
  return join(uploadsDir(dataDir), `${id}.part`);
}

export function startUpload(
  db: Database,
  cfg: Config,
  artifactId: string,
  uploader: string,
  input: { filename: string; contentType: string; size: number; autoVideoPage?: boolean },
  now: Date = new Date(),
): UploadSession {
  let contentType: string;
  let filename: string;
  try {
    contentType = checkAssetContentType(input.contentType);
    filename = checkAssetFilename(input.filename);
  } catch (err) {
    const code = (err as { code?: string }).code;
    throw new UploadError(code === "bad_content_type" ? "bad_content_type" : "bad_request", (err as Error).message);
  }
  const size = input.size;
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) {
    throw new UploadError("bad_request", "size must be a positive integer");
  }
  const { max, label } = assetSizeClass(cfg, contentType);
  if (size > max) {
    throw new UploadError("asset_too_large", `a ${label} asset is at most ${max} bytes`);
  }

  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + UPLOAD_TTL_MS).toISOString();
  const id = randomHex(16);

  const row = db.transaction(() => {
    const usage = assetUsage(db, cfg, artifactId);
    const active = reservedUploadUsage(db, artifactId, nowIso);
    if (usage.files + active.files >= usage.maxFiles || usage.bytes + active.bytes + size > usage.maxBytes) {
      throw new UploadError("quota_exceeded", `this artifact stores at most ${usage.maxFiles} assets and ${usage.maxBytes} bytes`);
    }
    db.query(
      `INSERT INTO asset_uploads (id, artifact_id, uploader, filename, content_type, total_bytes, received_bytes, auto_video_page, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(id, artifactId, uploader, filename, contentType, size, input.autoVideoPage ? 1 : 0, nowIso, nowIso, expiresIso);
    return db.query("SELECT * FROM asset_uploads WHERE id = ?").get(id) as DbUpload;
  }).immediate();

  try {
    mkdirSync(uploadsDir(cfg.dataDir), { recursive: true });
    writeFileSync(partPath(cfg.dataDir, id), new Uint8Array(0));
  } catch (err) {
    db.query("DELETE FROM asset_uploads WHERE id = ?").run(id);
    throw err;
  }
  return toSession(row);
}

export function getUpload(
  db: Database,
  artifactId: string,
  uploadId: string,
  onlyBy?: string,
  now: Date = new Date(),
): UploadSession {
  if (!UPLOAD_ID_RE.test(uploadId)) throw new UploadError("not_found", "upload not found");
  const row = db
    .query("SELECT * FROM asset_uploads WHERE id = ? AND artifact_id = ?")
    .get(uploadId, artifactId) as DbUpload | null;
  if (!row || row.expires_at <= now.toISOString()) {
    throw new UploadError("not_found", "upload not found or expired");
  }
  if (onlyBy !== undefined && row.uploader !== onlyBy) {
    throw new UploadError("not_uploader", "this upload belongs to someone else");
  }
  return toSession(row);
}

export function cancelUpload(
  db: Database,
  cfg: Pick<Config, "dataDir">,
  artifactId: string,
  uploadId: string,
  onlyBy?: string,
): boolean {
  if (!UPLOAD_ID_RE.test(uploadId)) return false;
  const row = db
    .query("SELECT uploader FROM asset_uploads WHERE id = ? AND artifact_id = ?")
    .get(uploadId, artifactId) as { uploader: string } | null;
  if (!row) return false;
  if (onlyBy !== undefined && row.uploader !== onlyBy) {
    throw new UploadError("not_uploader", "this upload belongs to someone else");
  }
  db.query("DELETE FROM asset_uploads WHERE id = ? AND artifact_id = ?").run(uploadId, artifactId);
  rmSync(partPath(cfg.dataDir, uploadId), { force: true });
  return true;
}

const activeUploads = new Set<string>();

export type AppendResult =
  | { done: false; upload: UploadSession }
  | { done: true; asset: AssetRow; autoVideoPage: boolean };

export async function appendUploadChunk(
  db: Database,
  cfg: Config,
  artifactId: string,
  uploadId: string,
  offset: number,
  body: ReadableStream<Uint8Array> | null,
  opts: { onlyBy?: string; hooks?: UploadHooks; now?: Date } = {},
): Promise<AppendResult> {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new UploadError("bad_request", "offset must be a non-negative integer");
  }
  if (activeUploads.has(uploadId)) {
    throw new UploadError("busy", "another chunk is already being written to this upload");
  }
  activeUploads.add(uploadId);
  try {
    const now = opts.now ?? new Date();
    const session = getUpload(db, artifactId, uploadId, opts.onlyBy, now);
    if (offset !== session.offset) {
      throw new UploadError("offset_mismatch", `expected offset ${session.offset}, got ${offset}`, { offset: session.offset });
    }
    const remaining = session.size - session.offset;
    const maxChunk = Math.min(MAX_UPLOAD_CHUNK_BYTES, remaining);
    const filePath = partPath(cfg.dataDir, uploadId);
    if (!existsSync(filePath)) {
      throw new UploadError("not_found", "upload partial file is missing; start a new upload");
    }

    // Write chunk sequentially at exact `offset`, truncating back to `offset` if aborted/oversized.
    // Opened synchronously so Bun's Request.body stream is consumed before any await (avoids a
    // Bun 1.3.14 direct-stream reader cleanup bug when awaiting before reading req.body).
    let written = 0;
    const fd = openSync(filePath, "r+");
    try {
      if (body !== null) {
        try {
          for await (const value of body) {
            if (value.byteLength === 0) continue;
            if (written + value.byteLength > maxChunk) {
              ftruncateSync(fd, offset);
              const overRemaining = written + value.byteLength > remaining;
              throw new UploadError(
                overRemaining ? "bad_request" : "chunk_too_large",
                overRemaining
                  ? `chunk exceeds declared upload size (${session.size} bytes)`
                  : `a single chunk is at most ${MAX_UPLOAD_CHUNK_BYTES} bytes`,
              );
            }
            let pos = 0;
            while (pos < value.byteLength) {
              const bytesWritten = writeSync(fd, value, pos, value.byteLength - pos, offset + written);
              written += bytesWritten;
              pos += bytesWritten;
            }
          }
        } catch (err) {
          try { ftruncateSync(fd, offset); } catch {}
          throw err;
        }
      }
      if (written === 0) {
        throw new UploadError("bad_request", "upload chunk is empty");
      }
    } finally {
      closeSync(fd);
    }

    const nextOffset = offset + written;
    const updatedIso = new Date().toISOString();
    const nextExpiresIso = new Date(Date.now() + UPLOAD_TTL_MS).toISOString();

    if (nextOffset < session.size) {
      const updated = db
        .query("UPDATE asset_uploads SET received_bytes = ?, updated_at = ?, expires_at = ? WHERE id = ? RETURNING *")
        .get(nextOffset, updatedIso, nextExpiresIso, uploadId) as DbUpload | null;
      if (!updated) {
        rmSync(filePath, { force: true });
        throw new UploadError("not_found", "upload was cancelled");
      }
      return { done: false, upload: toSession(updated) };
    }

    // Final chunk received: verify session wasn't cancelled, store blob, finalize atomically, and clean up.
    if (!db.query("SELECT 1 FROM asset_uploads WHERE id = ? AND artifact_id = ?").get(uploadId, artifactId)) {
      rmSync(filePath, { force: true });
      throw new UploadError("not_found", "upload was cancelled");
    }

    let actualSize: number;
    try {
      actualSize = statSync(filePath).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new UploadError("not_found", "upload was cancelled");
      }
      throw err;
    }
    if (actualSize !== session.size) {
      try { truncateSync(filePath, offset); } catch {}
      throw new UploadError("bad_request", `uploaded file size ${actualSize} does not match declared ${session.size}`);
    }

    const dropCancelledOrCleanup = (terminal: boolean) => {
      if (terminal) {
        db.query("DELETE FROM asset_uploads WHERE id = ?").run(uploadId);
        rmSync(filePath, { force: true });
      } else {
        try { truncateSync(filePath, offset); } catch {}
      }
    };

    let stored: { sha: string; size: number };
    try {
      if (baseType(session.contentType) === "image/svg+xml") {
        const rawBytes = await Bun.file(filePath).bytes();
        let svgText: string;
        try {
          svgText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
        } catch {
          dropCancelledOrCleanup(true);
          throw new UploadError("bad_request", "an SVG must be UTF-8 text");
        }
        stored = await putBlob(cfg.dataDir, new TextEncoder().encode(sanitizeSvg(svgText)));
      } else {
        stored = await putBlob(cfg.dataDir, Bun.file(filePath).stream());
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new UploadError("not_found", "upload was cancelled");
      }
      const isBadSvg = err instanceof AssetError && err.code === "bad_svg";
      dropCancelledOrCleanup(isBadSvg);
      throw err;
    }

    let asset: AssetRow;
    try {
      asset = await finalizeStoredAsset(
        db,
        cfg,
        artifactId,
        session.uploader,
        stored,
        { contentType: session.contentType, filename: session.filename },
        { ...opts.hooks, consumeUploadId: uploadId },
      );
    } catch (err) {
      if (err instanceof NotFoundError) {
        rmSync(filePath, { force: true });
        throw new UploadError("not_found", "upload was cancelled or artifact was removed");
      }
      dropCancelledOrCleanup(false);
      throw err;
    }
    rmSync(filePath, { force: true });
    return { done: true, asset, autoVideoPage: session.autoVideoPage };
  } finally {
    activeUploads.delete(uploadId);
  }
}

// Removes expired upload rows and any orphaned .part files on disk.
export function purgeUploads(db: Database, cfg: Pick<Config, "dataDir">, now: Date): number {
  const nowIso = now.toISOString();
  const expired = db.query("SELECT id FROM asset_uploads WHERE expires_at <= ?").all(nowIso) as { id: string }[];
  let removed = 0;
  for (const row of expired) {
    if (activeUploads.has(row.id)) continue;
    db.query("DELETE FROM asset_uploads WHERE id = ?").run(row.id);
    rmSync(partPath(cfg.dataDir, row.id), { force: true });
    removed++;
  }
  const dir = uploadsDir(cfg.dataDir);
  if (!existsSync(dir)) return removed;
  const live = new Set((db.query("SELECT id FROM asset_uploads").all() as { id: string }[]).map((r) => `${r.id}.part`));
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".part") || live.has(name)) continue;
    const id = name.slice(0, -".part".length);
    if (activeUploads.has(id)) continue;
    rmSync(join(dir, name), { force: true });
    removed++;
  }
  return removed;
}
