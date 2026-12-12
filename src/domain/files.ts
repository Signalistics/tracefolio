// Domain: read-only, allowlisted host directory access for artifacts declaring `capabilities.files`.
// Enforces server-side root allowlists (FOLIO_FILES_ROOTS), per-viewer consent, version-pinned
// declarations, symlink containment via realpath + O_NOFOLLOW/O_NONBLOCK + fstatSync, sensitive-file
// blocking, and strict size/scan/walk caps. Never exposes host filesystem paths to callers/browsers.
import type { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import type { Config } from "../config";
import { getVersion } from "./artifacts";
import { configOf } from "./capabilities";
import {
  declaredFilesTarget, FILES_LIMITS, filesTargetsEqual, isBlockedSegment, normalizeRelativePath,
  type FilesErrorCode, type FilesTarget,
} from "./files/rules";
import type { Viewer } from "./identity";
import { getConsent } from "./permissions";
import { isObject } from "./values";

export { FILES_LIMITS, filesConfigProblem, isBlockedSegment } from "./files/rules";
export type { FilesErrorCode } from "./files/rules";

export class FilesError extends Error {
  constructor(readonly code: FilesErrorCode, message: string) {
    super(message);
    this.name = "FilesError";
  }
}

export type FilesTargetDetail = {
  root: string | null;
  path: string;
  configured: boolean;
};

export type FileEntry = {
  name: string;
  path: string;
  kind: "file" | "dir";
  size: number;
  modifiedAt: string;
};

export type FileSearchMatch = {
  path: string;
  line: number;
  column: number;
  preview: string;
};

function isWithin(base: string, target: string): boolean {
  if (target === base) return true;
  const prefix = base === sep ? sep : base + sep;
  return target.startsWith(prefix);
}

function hasBlockedRelativeSegment(base: string, target: string): boolean {
  const rel = relative(base, target);
  if (rel === "") return false;
  return rel.split(sep).some((seg) => seg !== "" && isBlockedSegment(seg));
}

function resolveRealDirectory(dir: string): string | null {
  try {
    const real = realpathSync(dir);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function resolveBaseDir(cfg: Config, target: FilesTarget): string | null {
  if (!Object.hasOwn(cfg.filesRoots, target.root)) return null;
  const realRoot = resolveRealDirectory(cfg.filesRoots[target.root]!);
  if (realRoot === null) return null;
  if (target.path === "") return realRoot;
  const parsed = normalizeRelativePath(target.path);
  if (!parsed.ok) return null;
  try {
    const realSub = realpathSync(join(realRoot, ...parsed.segments));
    if (!isWithin(realRoot, realSub) || hasBlockedRelativeSegment(realRoot, realSub)) return null;
    return statSync(realSub).isDirectory() ? realSub : null;
  } catch {
    return null;
  }
}

// Live target summary shown in the consent prompt and Permissions dialog (never exposes host paths).
export function filesTargetInfo(db: Database, cfg: Config, artifactId: string, v?: number): FilesTargetDetail {
  const current = declaredFilesTarget(configOf(getVersion(db, artifactId, undefined)?.capabilities ?? null, "files"));
  const viewed = v === undefined ? current : declaredFilesTarget(configOf(getVersion(db, artifactId, v)?.capabilities ?? null, "files"));
  if (current === null || viewed === null || !filesTargetsEqual(viewed, current)) {
    return { root: null, path: "", configured: false };
  }
  return {
    root: current.root,
    path: current.path,
    configured: resolveBaseDir(cfg, current) !== null,
  };
}

type FilesContext = {
  root: string;
  declaredPath: string;
  realBase: string;
};

function requireFilesContext(db: Database, cfg: Config, viewer: Viewer, artifactId: string, v: number): FilesContext {
  if (viewer.kind !== "user") {
    throw new FilesError("not_granted", "files access is only available to signed-in people");
  }
  const viewedCaps = getVersion(db, artifactId, v)?.capabilities ?? null;
  const currentCaps = getVersion(db, artifactId, undefined)?.capabilities ?? null;
  const viewed = declaredFilesTarget(configOf(viewedCaps, "files"));
  const current = declaredFilesTarget(configOf(currentCaps, "files"));
  if (!filesTargetsEqual(viewed, current) || current === null) {
    throw new FilesError("unavailable", "files declaration is no longer active on this artifact");
  }
  if (getConsent(db, viewer.name, artifactId, "files") !== "granted") {
    throw new FilesError("not_granted", "files access has not been granted for this page");
  }
  const realBase = resolveBaseDir(cfg, current);
  if (realBase === null) {
    throw new FilesError("unavailable", `files root ${JSON.stringify(current.root)} is not available on this server`);
  }
  return { root: current.root, declaredPath: current.path, realBase };
}

function resolveSafeTarget(realBase: string, rawPath: string): { realPath: string; relPath: string; kind: "file" | "dir"; size: number; modifiedAt: string } {
  const parsed = normalizeRelativePath(rawPath);
  if (!parsed.ok) throw new FilesError(parsed.code, parsed.message);
  const candidate = parsed.segments.length === 0 ? realBase : join(realBase, ...parsed.segments);
  let realPath: string;
  try {
    realPath = realpathSync(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new FilesError("not_found", "path not found");
    throw new FilesError("unavailable", "could not access path");
  }
  if (!isWithin(realBase, realPath)) {
    throw new FilesError("not_granted", "path escapes the allowed directory");
  }
  if (hasBlockedRelativeSegment(realBase, realPath)) {
    throw new FilesError("not_granted", "access to sensitive files is not allowed");
  }
  let st;
  try {
    st = statSync(realPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new FilesError("not_found", "path not found");
    throw new FilesError("unavailable", "could not access path");
  }
  if (!st.isFile() && !st.isDirectory()) {
    throw new FilesError("unsupported_type", "only regular files and directories can be read");
  }
  return {
    realPath,
    relPath: parsed.normalized,
    kind: st.isDirectory() ? "dir" : "file",
    size: st.isDirectory() ? 0 : st.size,
    modifiedAt: st.mtime.toISOString(),
  };
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function readBoundedUtf8(realPath: string, maxBytes: number): { text: string; size: number } {
  let fd: number;
  try {
    fd = openSync(realPath, OPEN_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new FilesError("not_granted", "symlink changed during read");
    if (code === "ENOENT" || code === "ENOTDIR") throw new FilesError("not_found", "path not found");
    throw new FilesError("unavailable", "could not open file for reading");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new FilesError("unsupported_type", "only regular files can be read");
    }
    if (st.size > maxBytes) {
      throw new FilesError("too_large", `file exceeds the ${maxBytes}-byte read limit`);
    }
    const allocLen = Math.min(Math.max(st.size + 1, 1), maxBytes + 1);
    const buf = Buffer.allocUnsafe(allocLen);
    let total = 0;
    while (total < buf.length) {
      let n: number;
      try {
        n = readSync(fd, buf, total, buf.length - total, null);
      } catch {
        throw new FilesError("unavailable", "could not read file");
      }
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) {
      throw new FilesError("too_large", `file exceeds the ${maxBytes}-byte read limit`);
    }
    const slice = buf.subarray(0, total);
    if (slice.includes(0)) {
      throw new FilesError("unsupported_type", "file appears to be binary and cannot be read as text");
    }
    try {
      return { text: utf8Fatal.decode(slice), size: total };
    } catch {
      throw new FilesError("unsupported_type", "file is not valid UTF-8 text");
    }
  } finally {
    closeSync(fd);
  }
}

function listDir(realBase: string, rawPath: string): { path: string; entries: FileEntry[]; truncated: boolean } {
  const target = resolveSafeTarget(realBase, rawPath);
  if (target.kind !== "dir") {
    throw new FilesError("invalid_argument", "list requires a directory path");
  }
  let names: string[];
  try {
    names = readdirSync(target.realPath);
  } catch {
    throw new FilesError("unavailable", "could not read directory");
  }
  const entries: FileEntry[] = [];
  let truncated = false;
  let scanned = 0;
  for (const name of names) {
    if (scanned >= FILES_LIMITS.maxListScanEntries) {
      truncated = true;
      break;
    }
    scanned++;
    if (isBlockedSegment(name)) continue;
    const childRel = target.relPath === "" ? name : posix.join(target.relPath, name);
    let childReal: string;
    try {
      childReal = realpathSync(join(target.realPath, name));
    } catch {
      continue;
    }
    if (!isWithin(realBase, childReal) || hasBlockedRelativeSegment(realBase, childReal)) continue;
    let st;
    try {
      st = statSync(childReal);
    } catch {
      continue;
    }
    if (!st.isFile() && !st.isDirectory()) continue;
    entries.push({
      name,
      path: childRel,
      kind: st.isDirectory() ? "dir" : "file",
      size: st.isDirectory() ? 0 : st.size,
      modifiedAt: st.mtime.toISOString(),
    });
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  if (entries.length > FILES_LIMITS.maxListEntries) {
    entries.length = FILES_LIMITS.maxListEntries;
    truncated = true;
  }
  return { path: target.relPath, entries, truncated };
}

function searchFiles(
  realBase: string,
  query: string,
  opts: { path?: string; maxResults?: number; caseSensitive?: boolean },
): { matches: FileSearchMatch[]; truncated: boolean; filesSearched: number } {
  const start = resolveSafeTarget(realBase, opts.path ?? "");
  const maxResults = opts.maxResults ?? 100;
  const caseSensitive = opts.caseSensitive === true;
  const needle = caseSensitive ? query : query.toLowerCase();

  const matches: FileSearchMatch[] = [];
  let truncated = false;
  let filesSearched = 0;
  let dirsVisited = 0;
  let entriesScanned = 0;
  const visitedDirs = new Set<string>();

  const scanFile = (realPath: string, relPath: string, size: number) => {
    if (filesSearched >= FILES_LIMITS.maxSearchFiles) {
      truncated = true;
      return;
    }
    if (size > FILES_LIMITS.maxSearchFileBytes) return;
    filesSearched++;
    let text: string;
    try {
      text = readBoundedUtf8(realPath, FILES_LIMITS.maxSearchFileBytes).text;
    } catch {
      return;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      const haystack = caseSensitive ? lineText : lineText.toLowerCase();
      const idx = haystack.indexOf(needle);
      if (idx === -1) continue;
      if (matches.length >= maxResults) {
        truncated = true;
        return;
      }
      const preview = lineText.length > FILES_LIMITS.maxPreviewChars
        ? `${lineText.slice(0, FILES_LIMITS.maxPreviewChars)}…`
        : lineText;
      matches.push({ path: relPath, line: i + 1, column: idx + 1, preview });
    }
  };

  if (start.kind === "file") {
    scanFile(start.realPath, start.relPath, start.size);
    return { matches, truncated, filesSearched };
  }

  const queue: { realPath: string; relPath: string; depth: number }[] = [
    { realPath: start.realPath, relPath: start.relPath, depth: 0 },
  ];
  visitedDirs.add(start.realPath);

  while (queue.length > 0 && !truncated) {
    if (dirsVisited >= FILES_LIMITS.maxSearchDirs) {
      truncated = true;
      break;
    }
    dirsVisited++;
    const dir = queue.shift()!;
    let names: string[];
    try {
      names = readdirSync(dir.realPath).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (truncated) break;
      if (entriesScanned >= FILES_LIMITS.maxSearchEntries) {
        truncated = true;
        break;
      }
      entriesScanned++;
      if (isBlockedSegment(name)) continue;
      const childRel = dir.relPath === "" ? name : posix.join(dir.relPath, name);
      let childReal: string;
      try {
        childReal = realpathSync(join(dir.realPath, name));
      } catch {
        continue;
      }
      if (!isWithin(realBase, childReal) || hasBlockedRelativeSegment(realBase, childReal)) continue;
      let st;
      try {
        st = statSync(childReal);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (dir.depth + 1 <= FILES_LIMITS.maxSearchDepth && !visitedDirs.has(childReal)) {
          visitedDirs.add(childReal);
          queue.push({ realPath: childReal, relPath: childRel, depth: dir.depth + 1 });
        }
      } else if (st.isFile()) {
        scanFile(childReal, childRel, st.size);
      }
    }
  }

  return { matches, truncated, filesSearched };
}

const SEARCH_OPT_KEYS = new Set(["path", "maxResults", "caseSensitive"]);

export function runFilesCall(
  db: Database,
  cfg: Config,
  viewer: Viewer,
  artifactId: string,
  v: number,
  method: string,
  args: unknown[],
): unknown {
  const ctx = requireFilesContext(db, cfg, viewer, artifactId, v);
  switch (method) {
    case "info":
      if (args.length > 0) throw new FilesError("invalid_argument", "files.info takes no arguments");
      return { root: ctx.root, path: ctx.declaredPath, readOnly: true };
    case "list": {
      if (args.length > 1 || (args.length === 1 && typeof args[0] !== "string")) {
        throw new FilesError("invalid_argument", "files.list takes an optional relative directory path string");
      }
      return listDir(ctx.realBase, (args[0] as string | undefined) ?? "");
    }
    case "stat": {
      if (args.length > 1 || (args.length === 1 && typeof args[0] !== "string")) {
        throw new FilesError("invalid_argument", "files.stat takes an optional relative path string");
      }
      const target = resolveSafeTarget(ctx.realBase, (args[0] as string | undefined) ?? "");
      return { path: target.relPath, kind: target.kind, size: target.size, modifiedAt: target.modifiedAt };
    }
    case "read": {
      if (args.length !== 1 || typeof args[0] !== "string" || args[0] === "") {
        throw new FilesError("invalid_argument", "files.read takes a relative file path string");
      }
      const target = resolveSafeTarget(ctx.realBase, args[0]);
      if (target.kind !== "file") {
        throw new FilesError("invalid_argument", "files.read requires a regular file path");
      }
      if (target.size > FILES_LIMITS.maxReadBytes) {
        throw new FilesError("too_large", `file exceeds the ${FILES_LIMITS.maxReadBytes}-byte read limit`);
      }
      const { text, size } = readBoundedUtf8(target.realPath, FILES_LIMITS.maxReadBytes);
      return { path: target.relPath, text, size, modifiedAt: target.modifiedAt };
    }
    case "search": {
      if (args.length < 1 || args.length > 2 || typeof args[0] !== "string") {
        throw new FilesError("invalid_argument", "files.search takes a query string and optional {path?, maxResults?, caseSensitive?}");
      }
      const query = args[0];
      if (query.length === 0 || query.length > FILES_LIMITS.maxQueryChars) {
        throw new FilesError("invalid_argument", `query must be 1-${FILES_LIMITS.maxQueryChars} characters`);
      }
      const opts: { path?: string; maxResults?: number; caseSensitive?: boolean } = {};
      if (args.length === 2 && args[1] !== undefined) {
        const raw = args[1];
        if (!isObject(raw)) throw new FilesError("invalid_argument", "files.search options must be an object");
        for (const key of Object.keys(raw)) {
          if (!SEARCH_OPT_KEYS.has(key)) throw new FilesError("invalid_argument", `files.search takes no option ${JSON.stringify(key)}`);
        }
        if (raw.path !== undefined) {
          if (typeof raw.path !== "string") throw new FilesError("invalid_argument", "files.search path must be a string");
          opts.path = raw.path;
        }
        if (raw.maxResults !== undefined) {
          if (typeof raw.maxResults !== "number" || !Number.isInteger(raw.maxResults) || raw.maxResults < 1 || raw.maxResults > FILES_LIMITS.maxSearchMatches) {
            throw new FilesError("invalid_argument", `maxResults must be an integer from 1 to ${FILES_LIMITS.maxSearchMatches}`);
          }
          opts.maxResults = raw.maxResults;
        }
        if (raw.caseSensitive !== undefined) {
          if (typeof raw.caseSensitive !== "boolean") throw new FilesError("invalid_argument", "caseSensitive must be true or false");
          opts.caseSensitive = raw.caseSensitive;
        }
      }
      return searchFiles(ctx.realBase, query, opts);
    }
    default:
      throw new FilesError("invalid_argument", `files has no method ${JSON.stringify(method)}`);
  }
}
