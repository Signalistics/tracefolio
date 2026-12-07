// Domain rule: what a published file path may look like. One home for it, so every
// way a path enters Folio (publish, remove, upload) is judged the same.

export class BadPathError extends Error {
  readonly code = "bad_path";
  constructor(readonly path: string, reason: string) {
    super(`unsafe path ${JSON.stringify(path)}: ${reason}`);
    this.name = "BadPathError";
  }
}

// Returns p unchanged when it is a plain relative path of clean segments; anything else is
// refused, never repaired ("a//b" is not quietly turned into "a/b").
export function safePath(p: string): string {
  if (p === "") throw new BadPathError(p, "empty");
  if (p.startsWith("/")) throw new BadPathError(p, "absolute");
  if (p.includes("\\")) throw new BadPathError(p, "backslash");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) throw new BadPathError(p, "control character");
  for (const segment of p.split("/")) {
    if (segment === "") throw new BadPathError(p, "empty segment");
    if (segment === "." || segment === "..") throw new BadPathError(p, "dot segment");
  }
  return p;
}

// An artifact's entry file, its page: the one file every version has, and the file meant wherever
// none is named.
export const INDEX_FILE = "index.html";

// Where the content port serves a version's files: PAGE_PREFIX, then "<token>", "<token>/" or
// "<token>/<percent-encoded file path>". The token alone, or with a trailing slash, names INDEX_FILE.
export const PAGE_PREFIX = "/v/";

// What the rest of a page address after PAGE_PREFIX names: its view token, and the published path,
// or null when the rest is not a path a version could hold. Pure, so the page runtime bundles it too.
export function pageAddress(rest: string): { token: string; file: string | null } {
  const slash = rest.indexOf("/");
  const token = slash < 0 ? rest : rest.slice(0, slash);
  const encoded = slash < 0 ? "" : rest.slice(slash + 1);
  if (encoded === "") return { token, file: INDEX_FILE };
  try {
    return { token, file: safePath(decodeURIComponent(encoded)) };
  } catch {
    return { token, file: null }; // malformed escapes and unsafe paths alike are simply not found
  }
}
