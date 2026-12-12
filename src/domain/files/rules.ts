// Pure, zero-dependency rules for the `files` capability: alias validation, sensitive-file
// blocklist, relative path normalization, and declaration config validation.
// Safe to import from both server modules and the compiled `folio` CLI binary.
import { isObject } from "../values";

export const SAFE_CAP_ALIAS = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const FILES_LIMITS = {
  maxReadBytes: 1_048_576, // 1 MiB per read
  maxListEntries: 200,
  maxListScanEntries: 5000,
  maxSearchMatches: 200,
  maxSearchFiles: 500,
  maxSearchDirs: 200,
  maxSearchEntries: 5000,
  maxSearchFileBytes: 256 * 1024,
  maxSearchDepth: 8,
  maxPathChars: 512,
  maxQueryChars: 200,
  maxPreviewChars: 240,
} as const;

export type FilesErrorCode =
  | "invalid_argument"
  | "not_granted"
  | "not_found"
  | "too_large"
  | "unsupported_type"
  | "unavailable";

const BLOCKED_EXACT = new Set([
  ".git",
  ".git-credentials",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".env",
  ".envrc",
  ".htpasswd",
  ".vault-token",
  ".npmrc",
  ".netrc",
  ".pypirc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "authorized_keys",
  "known_hosts",
  "terraform.tfstate",
  ".terraform.tfstate",
  "folio.db",
  "folio.db-wal",
  "folio.db-shm",
  "cli.json",
  "token-secret",
  "id-secret",
  "model-secrets.key",
]);

const BLOCKED_EXTENSIONS = [
  ".pem",
  ".key",
  ".p8",
  ".p12",
  ".pfx",
  ".ppk",
  ".jks",
  ".keystore",
  ".kdbx",
  ".age",
  ".gpg",
];

export function isBlockedSegment(name: string): boolean {
  const lower = name.toLowerCase();
  if (BLOCKED_EXACT.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  return BLOCKED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function normalizeRelativePath(
  raw: string,
): { ok: true; segments: string[]; normalized: string } | { ok: false; code: FilesErrorCode; message: string } {
  if (raw.length > FILES_LIMITS.maxPathChars) {
    return { ok: false, code: "invalid_argument", message: `path must be at most ${FILES_LIMITS.maxPathChars} characters` };
  }
  if (raw.includes("\0") || raw.includes("\\")) {
    return { ok: false, code: "invalid_argument", message: "path cannot contain NUL bytes or backslashes" };
  }
  if (raw === "" || raw === ".") return { ok: true, segments: [], normalized: "" };
  if (raw.startsWith("/")) {
    return { ok: false, code: "invalid_argument", message: "path must be relative, with no leading slash" };
  }
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return { ok: false, code: "invalid_argument", message: "path cannot contain empty, '.', or '..' segments" };
    }
    if (isBlockedSegment(seg)) {
      return { ok: false, code: "not_granted", message: "access to sensitive files is not allowed" };
    }
  }
  return { ok: true, segments, normalized: segments.join("/") };
}

const CONFIG_KEYS = new Set(["root", "path"]);

// Used by src/domain/capabilities.ts when validating an artifact's `capabilities.files` declaration.
export function filesConfigProblem(config: Record<string, unknown>): string | null {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) return `has unknown option ${JSON.stringify(key)}`;
  }
  if (typeof config.root !== "string" || !SAFE_CAP_ALIAS.test(config.root)) {
    return `root must be a configured root alias matching ${SAFE_CAP_ALIAS.source}`;
  }
  if (config.path !== undefined) {
    if (typeof config.path !== "string") return "path must be a relative string";
    const parsed = normalizeRelativePath(config.path);
    if (!parsed.ok) return `path is invalid: ${parsed.message}`;
  }
  return null;
}

export type FilesTarget = { root: string; path: string };

export function declaredFilesTarget(config: Record<string, unknown> | null): FilesTarget | null {
  if (config === null || typeof config.root !== "string" || !SAFE_CAP_ALIAS.test(config.root)) return null;
  const rawPath = typeof config.path === "string" ? config.path : "";
  const parsed = normalizeRelativePath(rawPath);
  if (!parsed.ok) return null;
  return { root: config.root, path: parsed.normalized };
}

export function filesTargetsEqual(a: FilesTarget | null, b: FilesTarget | null): boolean {
  return a !== null && b !== null && a.root === b.root && a.path === b.path;
}
