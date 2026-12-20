// Domain: bounded unified line diff between two artifact versions.
// Pure module over version manifests and blob paths; zero HTTP or UI imports.
import { readFileSync } from "node:fs";
import type { Config } from "../config";
import { blobPath, hasBlob } from "../store/blobs";
import type { VersionRecord } from "./artifacts";
import { baseType } from "./mediatype";

const MAX_DIFF_BYTES = 512 * 1024;
const MAX_DIFF_LINES = 2500;
const CONTEXT_LINES = 3;

export type DiffLine = {
  kind: "context" | "add" | "del";
  text: string;
  oldLine?: number;
  newLine?: number;
};

export type FileDiff = {
  path: string;
  status: "added" | "removed" | "modified" | "binary" | "too_large";
  additions: number;
  deletions: number;
  hunks: DiffLine[][];
  truncated?: boolean;
};

export type VersionDiffResult = {
  from: number;
  to: number;
  summary: { added: number; removed: number; modified: number; additions: number; deletions: number };
  files: FileDiff[];
};

const TEXT_TYPES = new Set([
  "text/html",
  "text/css",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/javascript",
  "application/javascript",
  "application/json",
  "application/xml",
  "image/svg+xml",
]);

function isTextMedia(contentType: string): boolean {
  const base = baseType(contentType);
  return base.startsWith("text/") || TEXT_TYPES.has(base) || base.endsWith("+json") || base.endsWith("+xml");
}

function readUtf8(cfg: Config, sha: string, size: number, contentType: string): { ok: true; text: string } | { ok: false; reason: "binary" | "too_large" } {
  if (!isTextMedia(contentType)) return { ok: false, reason: "binary" };
  if (size > MAX_DIFF_BYTES) return { ok: false, reason: "too_large" };
  if (!hasBlob(cfg.dataDir, sha)) return { ok: true, text: "" };
  const buf = readFileSync(blobPath(cfg.dataDir, sha));
  if (buf.includes(0)) return { ok: false, reason: "binary" };
  return { ok: true, text: buf.toString("utf8") };
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// Myers-free bounded LCS line diff. Falls back to simple changed-block output if huge.
export function diffLines(oldText: string, newText: string): { hunks: DiffLine[][]; additions: number; deletions: number; truncated?: boolean } {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let truncated = false;
  const A = a.length > MAX_DIFF_LINES ? (truncated = true, a.slice(0, MAX_DIFF_LINES)) : a;
  const B = b.length > MAX_DIFF_LINES ? (truncated = true, b.slice(0, MAX_DIFF_LINES)) : b;

  // Trim matching prefix & suffix so edits in large files stay tiny and fast.
  let prefix = 0;
  while (prefix < A.length && prefix < B.length && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < A.length - prefix &&
    suffix < B.length - prefix &&
    A[A.length - 1 - suffix] === B[B.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = A.slice(prefix, A.length - suffix);
  const midB = B.slice(prefix, B.length - suffix);

  const ops: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: "context", text: A[i]!, oldLine: i + 1, newLine: i + 1 });

  let additions = 0;
  let deletions = 0;

  if (midA.length * midB.length > 400_000) {
    for (let i = 0; i < midA.length; i++) {
      ops.push({ kind: "del", text: midA[i]!, oldLine: prefix + i + 1 });
      deletions++;
    }
    for (let j = 0; j < midB.length; j++) {
      ops.push({ kind: "add", text: midB[j]!, newLine: prefix + j + 1 });
      additions++;
    }
  } else {
    const m = midA.length;
    const n = midB.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      const row = dp[i]!;
      const next = dp[i + 1]!;
      for (let j = n - 1; j >= 0; j--) {
        row[j] = midA[i] === midB[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: "context", text: midA[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ kind: "del", text: midA[i]!, oldLine: prefix + i + 1 });
        deletions++;
        i++;
      } else {
        ops.push({ kind: "add", text: midB[j]!, newLine: prefix + j + 1 });
        additions++;
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", text: midA[i]!, oldLine: prefix + i + 1 });
      deletions++;
      i++;
    }
    while (j < n) {
      ops.push({ kind: "add", text: midB[j]!, newLine: prefix + j + 1 });
      additions++;
      j++;
    }
  }

  for (let k = 0; k < suffix; k++) {
    const ai = A.length - suffix + k;
    const bi = B.length - suffix + k;
    ops.push({ kind: "context", text: A[ai]!, oldLine: ai + 1, newLine: bi + 1 });
  }

  // Group changed lines with CONTEXT_LINES padding into hunks.
  const changed = ops.map((op, idx) => (op.kind !== "context" ? idx : -1)).filter((idx) => idx >= 0);
  if (changed.length === 0) return { hunks: [], additions: 0, deletions: 0, ...(truncated ? { truncated: true } : {}) };

  const hunks: DiffLine[][] = [];
  let start = Math.max(0, changed[0]! - CONTEXT_LINES);
  let end = Math.min(ops.length - 1, changed[0]! + CONTEXT_LINES);
  for (let c = 1; c < changed.length; c++) {
    const nextStart = Math.max(0, changed[c]! - CONTEXT_LINES);
    const nextEnd = Math.min(ops.length - 1, changed[c]! + CONTEXT_LINES);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      hunks.push(ops.slice(start, end + 1));
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push(ops.slice(start, end + 1));

  return { hunks, additions, deletions, ...(truncated ? { truncated: true } : {}) };
}

export function diffVersions(cfg: Config, from: VersionRecord, to: VersionRecord): VersionDiffResult {
  const paths = [...new Set([...Object.keys(from.manifest), ...Object.keys(to.manifest)])].sort();
  const files: FileDiff[] = [];
  const summary = { added: 0, removed: 0, modified: 0, additions: 0, deletions: 0 };

  for (const path of paths) {
    const a = from.manifest[path];
    const b = to.manifest[path];
    if (a && b && a.sha === b.sha) continue;

    if (!a && b) {
      summary.added++;
      const read = readUtf8(cfg, b.sha, b.size, b.type);
      if (!read.ok) {
        files.push({ path, status: read.reason, additions: 0, deletions: 0, hunks: [] });
        continue;
      }
      const d = diffLines("", read.text);
      summary.additions += d.additions;
      files.push({ path, status: "added", ...d });
      continue;
    }

    if (a && !b) {
      summary.removed++;
      const read = readUtf8(cfg, a.sha, a.size, a.type);
      if (!read.ok) {
        files.push({ path, status: read.reason, additions: 0, deletions: 0, hunks: [] });
        continue;
      }
      const d = diffLines(read.text, "");
      summary.deletions += d.deletions;
      files.push({ path, status: "removed", ...d });
      continue;
    }

    if (a && b) {
      summary.modified++;
      const ra = readUtf8(cfg, a.sha, a.size, a.type);
      const rb = readUtf8(cfg, b.sha, b.size, b.type);
      if (!ra.ok || !rb.ok) {
        files.push({ path, status: ra.ok ? (rb.ok ? "binary" : rb.reason) : ra.reason, additions: 0, deletions: 0, hunks: [] });
        continue;
      }
      const d = diffLines(ra.text, rb.text);
      summary.additions += d.additions;
      summary.deletions += d.deletions;
      files.push({ path, status: "modified", ...d });
    }
  }

  return { from: from.n, to: to.n, summary, files };
}
