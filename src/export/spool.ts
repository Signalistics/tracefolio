// Export: finished files wait on disk for their client. A response body held in memory stays there
// for as long as a client declines to read it, whereas a file response costs only an open file.
import type { BunFile } from "bun";
import { mkdirSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { ExportBusyError } from "./queue";

const FILE_PREFIX = "export-";
const MAX_SPOOL_BYTES = 2 * 2 ** 30;
// Past Bun's 255 s idle limit, which is what cuts off a stalled client: until then it may hold the
// file open, so its bytes are still on the disk and still counted.
const KEEP_MS = 300_000;

let spooled = 0;

export const spooledBytes = (): number => spooled;
export const isExportFile = (name: string): boolean => name.startsWith(FILE_PREFIX);

type Limits = { maxBytes?: number; keepMs?: number };

// Gives a file's bytes back to the cap and deletes it. A function of its own on purpose: a closure
// made inside spoolExport would keep that call's scope, and with it the whole body, alive until the
// timer fires.
async function forget(path: string, size: number): Promise<void> {
  spooled -= size;
  await rm(path, { force: true });
}

function forgetLater(path: string, size: number, keepMs: number): void {
  setTimeout(() => void forget(path, size).catch((err) => console.error("export file not removed:", err)), keepMs).unref();
}

// Writes a finished export to a private temp file, deleted after a delay. A client already reading
// it keeps its open file, so the delete never cuts a download short.
export async function spoolExport(dataDir: string, body: Uint8Array | string, { maxBytes = MAX_SPOOL_BYTES, keepMs = KEEP_MS }: Limits = {}): Promise<BunFile> {
  const size = typeof body === "string" ? Buffer.byteLength(body) : body.length;
  if (spooled + size > maxBytes) throw new ExportBusyError("too many finished exports are waiting; try again in a few minutes");
  spooled += size;
  const dir = join(dataDir, "tmp");
  const path = join(dir, `${FILE_PREFIX}${crypto.randomUUID()}`);
  try {
    mkdirSync(dir, { recursive: true });
    await (await open(path, "wx", 0o600)).close();
    await Bun.write(path, body);
  } catch (err) {
    await forget(path, size);
    throw err;
  }
  forgetLater(path, size, keepMs);
  return Bun.file(path);
}
