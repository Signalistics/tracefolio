// Shared schema constants, error type, and validation helpers for built-in structured Artifact Types.
// Pure module with zero HTTP or UI imports.

export const TYPED_ARTIFACTS = ["docs", "slides", "spreadsheet", "dashboard", "design", "design-system"] as const;
export type TypedArtifactKind = (typeof TYPED_ARTIFACTS)[number];

export const DATA_FILE_FOR: Record<TypedArtifactKind, string> = {
  docs: "data/doc.md",
  slides: "data/slides.json",
  spreadsheet: "data/sheet.json",
  dashboard: "data/dashboard.json",
  design: "data/design.json",
  "design-system": "data/design-system.json",
};

export function isTypedArtifactKind(v: unknown): v is TypedArtifactKind {
  return typeof v === "string" && (TYPED_ARTIFACTS as readonly string[]).includes(v);
}

export class TypedError extends Error {
  constructor(readonly code: "bad_request", message: string) {
    super(message);
    this.name = "TypedError";
  }
}

export function bad(msg: string): never {
  throw new TypedError("bad_request", msg);
}

export function optStr(v: unknown, field: string, maxLen = 8000): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") bad(`${field} must be text`);
  if (v.length > maxLen) bad(`${field} is too long`);
  return v;
}

export function optStrList(v: unknown, field: string, maxItems = 40): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > maxItems || !v.every((x) => typeof x === "string" && x.length <= 2000)) {
    bad(`${field} must be an array of up to ${maxItems} strings`);
  }
  return v as string[];
}

export const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
export const CSS_TOKEN_RE = /^--[a-z0-9][a-z0-9-]{0,63}$/;

export function normalizeHex6(raw: string, field: string): string {
  if (!/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw)) {
    bad(`${field} must be a 3- or 6-digit hex color like #38bdf8`);
  }
  if (raw.length === 4) {
    const r = raw[1]!, g = raw[2]!, b = raw[3]!;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return raw.toLowerCase();
}

export function optHex(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !HEX_COLOR_RE.test(v)) bad(`${field} must be a hex color (#rgb, #rrggbb, or #rrggbbaa)`);
  return v.toLowerCase();
}

export function reqFinite(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    bad(`${field} must be a number between ${min} and ${max}`);
  }
  return v;
}

export function optFinite(v: unknown, field: string, min: number, max: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  return reqFinite(v, field, min, max);
}

export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (c) => ({
    "<": "\\u003c",
    ">": "\\u003e",
    "\u2028": "\\u2028",
    "\u2029": "\\u2029",
  }[c]!));
}
