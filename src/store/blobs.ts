// Persistence: content-addressed files under <dataDir>/blobs/<sha[0:2]>/<sha>.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const SHA_RE = /^[0-9a-f]{64}$/;

export function blobPath(dataDir: string, sha: string): string {
  if (!SHA_RE.test(sha)) throw new Error(`not a sha-256 hex digest: ${sha}`);
  return join(dataDir, "blobs", sha.slice(0, 2), sha);
}

export function hasBlob(dataDir: string, sha: string): boolean {
  return existsSync(blobPath(dataDir, sha));
}

// Streams src to a temp file while hashing, so memory stays flat for any size, then moves it into
// place by hash. The temp file lives under <dataDir>/tmp, the same filesystem, so the rename is atomic.
export async function putBlob(
  dataDir: string,
  src: ReadableStream<Uint8Array> | Uint8Array,
): Promise<{ sha: string; size: number }> {
  const tmpDir = join(dataDir, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const tmpPath = join(tmpDir, `blob-${crypto.randomUUID()}`);
  const hasher = new Bun.CryptoHasher("sha256");
  let size = 0;

  try {
    const file = await open(tmpPath, "w");
    try {
      const write = async (chunk: Uint8Array) => {
        hasher.update(chunk);
        size += chunk.length;
        let offset = 0;
        while (offset < chunk.length) {
          offset += (await file.write(chunk, offset)).bytesWritten;
        }
      };
      if (src instanceof Uint8Array) {
        await write(src);
      } else {
        for await (const chunk of src) await write(chunk);
      }
    } finally {
      await file.close();
    }

    const sha = hasher.digest("hex");
    const final = blobPath(dataDir, sha);
    if (existsSync(final)) {
      await rm(tmpPath);
    } else {
      mkdirSync(dirname(final), { recursive: true });
      await rename(tmpPath, final);
    }
    return { sha, size };
  } catch (err) {
    await rm(tmpPath, { force: true });
    throw err;
  }
}

// Deletes temp files left in <dataDir>/tmp by uploads that crashed. Anything younger than maxAgeMs
// may belong to an upload still running, so it is left alone, unless `ownedByNoOne` says that kind of
// file cannot outlive the process that wrote it.
export function sweepTmp(dataDir: string, now: Date, maxAgeMs: number, ownedByNoOne: (name: string) => boolean = () => false): number {
  const tmpDir = join(dataDir, "tmp");
  if (!existsSync(tmpDir)) return 0;
  let removed = 0;
  for (const name of readdirSync(tmpDir)) {
    const path = join(tmpDir, name);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // finished or removed since readdir
      throw err;
    }
    if (!ownedByNoOne(name) && now.getTime() - mtimeMs <= maxAgeMs) continue;
    rmSync(path, { recursive: true, force: true });
    removed++;
  }
  return removed;
}
