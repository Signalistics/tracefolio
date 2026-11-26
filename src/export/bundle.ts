// Export: a version as a zip (every file at its own path, plus folio.json with what the files do
// not carry) and the way back in. The zip format has one home: what exportBundle writes,
// importBundle reads. An import is a new artifact, made through createArtifact so every limit and
// the CDN rules apply to it exactly as to a publish.
import type { Database } from "bun:sqlite";
import { unzipSync, zipSync, type Zippable } from "fflate";
import type { Config } from "../config";
import {
  LimitError, NotFoundError, assertWithinLimit, createArtifact, getArtifact, getVersion, type Capabilities, type FileIn,
} from "../domain/artifacts";
import { isTextType } from "../domain/mediatype";
import { BadPathError, safePath } from "../domain/paths";
import { isObject } from "../domain/values";
import { blobPath } from "../store/blobs";
import { MAX_EXPORT_BYTES } from "./stored";

const MANIFEST = "folio.json";
const INDEX = "index.html";
// A zip can say it holds far more than it weighs, so what it unpacks to is capped, not just its size.
const MAX_UNPACKED_BYTES = 1024 * 2 ** 20;

export class BadBundleError extends Error {
  readonly code = "bad_bundle";
  constructor(message: string) {
    super(message);
    this.name = "BadBundleError";
  }
}

type BundleInfo = {
  title: string;
  description: string | null;
  icon: string | null;
  capabilities: Capabilities | null;
  version: number;
  exportedAt: string;
};

export async function exportBundle(db: Database, cfg: Config, id: string, v: number): Promise<Uint8Array> {
  const artifact = getArtifact(db, id);
  const version = getVersion(db, id, v);
  if (!artifact || !version) throw new NotFoundError(id);
  const info: BundleInfo = {
    title: artifact.title, description: artifact.description, icon: artifact.icon,
    capabilities: version.capabilities, version: version.n, exportedAt: new Date().toISOString(),
  };
  // The metadata lives at this name, so a file of the version with the same name would be lost or
  // mistaken for it on the way back in: such a version is refused rather than exported wrongly.
  if (Object.hasOwn(version.manifest, MANIFEST)) {
    throw new BadBundleError(`this version has a file named ${MANIFEST}, which a zip bundle uses for its own details; export another format or rename the file`);
  }
  // A zip is the complete copy, so a version that cannot be held in memory is refused, not trimmed.
  if (Object.values(version.manifest).reduce((sum, entry) => sum + entry.size, 0) > MAX_EXPORT_BYTES) {
    throw new BadBundleError(`this version is over the ${MAX_EXPORT_BYTES / 2 ** 20} MiB a zip export can hold; upload large files as assets instead`);
  }
  const zippable: Zippable = { [MANIFEST]: [new TextEncoder().encode(JSON.stringify(info, null, 2)), { level: 6 }] };
  for (const [path, entry] of Object.entries(version.manifest)) {
    // Text compresses; images, fonts and video already are.
    zippable[path] = [await Bun.file(blobPath(cfg.dataDir, entry.sha)).bytes(), { level: isTextType(entry.type) ? 6 : 0 }];
  }
  return zipSync(zippable);
}

const nullableString = (x: unknown) => x === null || typeof x === "string";

function readInfo(bytes: Uint8Array): BundleInfo {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new BadBundleError(`${MANIFEST} is not valid JSON`);
  }
  if (!isObject(value) || typeof value.title !== "string" || !nullableString(value.description) || !nullableString(value.icon)
    || !(value.capabilities === null || isObject(value.capabilities)) || typeof value.version !== "number"
    || typeof value.exportedAt !== "string") {
    throw new BadBundleError(`${MANIFEST} must hold title, description, icon, capabilities, version and exportedAt`);
  }
  return value as unknown as BundleInfo;
}

// Reads the zip's directory and refuses what could never be imported (an unsafe name, too many
// files, a file over its limit, too much in all) before a single byte is inflated; only then is
// anything unpacked.
function unpack(cfg: Config, bytes: Uint8Array): Record<string, Uint8Array> {
  const check = (file: { name: string; originalSize: number }, state: { names: number; unpacked: number }): boolean => {
    if (file.name.endsWith("/")) return false; // a directory entry holds nothing
    if (++state.names > cfg.limits.filesPerVersion + 1) {
      throw new LimitError("too_many_files", `a version holds at most ${cfg.limits.filesPerVersion} files`, cfg.limits.filesPerVersion);
    }
    if (file.name !== MANIFEST) {
      safePath(file.name);
      assertWithinLimit(cfg, file.name, file.originalSize);
    }
    state.unpacked += file.originalSize;
    if (state.unpacked > MAX_UNPACKED_BYTES) throw new BadBundleError(`the zip unpacks to more than ${MAX_UNPACKED_BYTES} bytes`);
    return true;
  };
  const unzip = (filter: (file: { name: string; originalSize: number }) => boolean) => {
    try {
      return unzipSync(bytes, { filter });
    } catch (err) {
      if (err instanceof LimitError || err instanceof BadBundleError || err instanceof BadPathError) throw err;
      throw new BadBundleError("the body is not a readable zip file");
    }
  };
  const dry = { names: 0, unpacked: 0 };
  unzip((file) => (check(file, dry), false));
  const real = { names: 0, unpacked: 0 };
  return unzip((file) => check(file, real));
}

export async function importBundle(
  db: Database, cfg: Config, owner: string, author: string, bytes: Uint8Array,
): Promise<{ id: string }> {
  const entries = unpack(cfg, bytes);
  const manifest = entries[MANIFEST];
  if (manifest === undefined) throw new BadBundleError(`the zip has no ${MANIFEST}`);
  const info = readInfo(manifest);

  const files: FileIn[] = [];
  let page: Uint8Array | undefined;
  for (const [name, data] of Object.entries(entries)) {
    if (name === MANIFEST) continue;
    const path = safePath(name);
    if (path === INDEX) page = data;
    else files.push({ path, data });
  }
  if (page === undefined) throw new BadBundleError(`the zip has no ${INDEX}`);
  const { id } = await createArtifact(db, cfg, {
    owner, author, page, files,
    title: info.title, description: info.description ?? undefined, icon: info.icon ?? undefined,
    capabilities: info.capabilities ?? undefined,
  });
  return { id };
}
