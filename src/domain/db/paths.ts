// Domain rule: the db capability's path grammar and error type. Plain TypeScript with no imports,
// because the browser runtime bundles this file to run the same check before a call is made.
// `pathProblem` returns the broken rule as text so the browser can wrap it in a TypeError while
// the server wraps it in a DbError.

export type DbErrorCode = "invalid_argument" | "resource_exhausted" | "quota_exceeded" | "unavailable" | "revoked";

export class DbError extends Error {
  constructor(readonly code: DbErrorCode, message: string) {
    super(message);
    this.name = "DbError";
  }
}

// Throws a DbError("invalid_argument"); the one way the db domain refuses client input.
export const invalid = (message: string): never => {
  throw new DbError("invalid_argument", message);
};

export const MAX_SEGMENT_BYTES = 200;
export const MAX_SEGMENTS = 16;
export const MAX_PATH_BYTES = 1000;

const SEGMENT_CHARS = /^[A-Za-z0-9_\-.~:@+]+$/;

export type PathKind = "document" | "collection";

// The message for the first grammar rule `path` breaks, apart from parity, or null. Access rules
// use it on their own paths, which may have either parity.
export function pathShapeProblem(path: unknown): string | null {
  if (typeof path !== "string") return "path must be a string";
  if (path === "") return "path is empty";
  // Every allowed character is one byte, so a longer string is over the byte limit or has a bad character.
  if (path.length > MAX_PATH_BYTES) return `path is longer than ${MAX_PATH_BYTES} bytes`;
  const segments = path.split("/");
  if (segments.length > MAX_SEGMENTS) return `path has ${segments.length} segments; the limit is ${MAX_SEGMENTS}`;
  for (const segment of segments) {
    if (segment === "") return "path has an empty segment (a leading, trailing or doubled slash)";
    if (segment === "." || segment === "..") return `path segment "${segment}" is not allowed`;
    if (!SEGMENT_CHARS.test(segment)) {
      return `path segment "${segment}" may use only letters, digits and _ - . ~ : @ +`;
    }
    if (segment.length > MAX_SEGMENT_BYTES) return `path segment is longer than ${MAX_SEGMENT_BYTES} bytes`;
  }
  return null;
}

// The message for the first rule `path` breaks, or null when it is a valid path of that kind.
export function pathProblem(path: unknown, kind: PathKind): string | null {
  const shape = pathShapeProblem(path);
  if (shape !== null) return shape;
  const count = (path as string).split("/").length;
  if (kind === "document" && count % 2 !== 0) {
    return `a document path needs an even number of segments; "${path}" has ${count}`;
  }
  if (kind === "collection" && count % 2 === 0) {
    return `a collection path needs an odd number of segments; "${path}" has ${count}`;
  }
  return null;
}

function segmentsOf(path: unknown, kind: PathKind): string[] {
  const problem = pathProblem(path, kind);
  if (problem !== null) invalid(problem);
  return (path as string).split("/");
}

export const docPath = (path: unknown): string[] => segmentsOf(path, "document");
export const collectionPath = (path: unknown): string[] => segmentsOf(path, "collection");
