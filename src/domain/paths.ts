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
