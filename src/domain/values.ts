// Domain helper: the shape checks on plain JSON values that several modules make. Pure, no imports.

// A JSON object: not null, not an array.
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
