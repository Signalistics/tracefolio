// Domain rule: what a db query means. Filters and ordering run over documents already loaded, on
// top-level fields only. The caller decides which documents a viewer may see before they get here.
import { isObject } from "../values";
import { invalid } from "./paths";

export type Op = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not-in" | "array-contains";
export type Query = {
  where?: [field: string, op: Op, value: unknown][];
  orderBy?: [field: string, dir: "asc" | "desc"];
  limit?: number;
};
export type Row = { id: string; data: Record<string, unknown> };

export const MAX_FILTERS = 10;
export const MAX_IN_VALUES = 30;
export const MAX_LIMIT = 1000;

const OPS: ReadonlySet<string> = new Set(["==", "!=", "<", "<=", ">", ">=", "in", "not-in", "array-contains"]);

// Refuses a malformed query with invalid_argument. The bridge runs it on a page's query before any
// document is loaded; runQuery runs it again for its other callers.
export function checkQuery(q: Query): void {
  if (!isObject(q)) invalid("a query must be an object");
  if (q.where !== undefined && !Array.isArray(q.where)) invalid("where must be a list of filters");
  const where = q.where ?? [];
  if (where.length > MAX_FILTERS) invalid(`a query takes at most ${MAX_FILTERS} filters`);
  for (const f of where) {
    if (!Array.isArray(f) || f.length !== 3) invalid("a filter is [field, op, value]");
    const [field, op, value] = f;
    if (typeof field !== "string" || field === "") invalid("a filter field must be a non-empty string");
    if (!OPS.has(op)) invalid(`unknown filter operator ${JSON.stringify(op)}`);
    if (op === "in" || op === "not-in") {
      if (!Array.isArray(value)) return invalid(`"${op}" needs an array`);
      if (value.length > MAX_IN_VALUES) invalid(`"${op}" takes at most ${MAX_IN_VALUES} values`);
    }
  }
  if (q.orderBy !== undefined) {
    if (!Array.isArray(q.orderBy) || q.orderBy.length !== 2) invalid("orderBy is [field, direction]");
    const [field, dir] = q.orderBy;
    if (typeof field !== "string" || field === "") invalid("orderBy needs a field name");
    if (dir !== "asc" && dir !== "desc") invalid('orderBy direction is "asc" or "desc"');
  }
  if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > MAX_LIMIT)) {
    invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}`);
  }
}

type JsonType = "null" | "boolean" | "number" | "string" | "array" | "object";
const TYPE_RANK: Record<JsonType, number> = { null: 0, boolean: 1, number: 2, string: 3, array: 4, object: 5 };

function typeOf(v: unknown): JsonType {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v as JsonType;
}

function deepEqual(a: unknown, b: unknown): boolean {
  const t = typeOf(a);
  if (t !== typeOf(b)) return false;
  if (t === "array") {
    const x = a as unknown[], y = b as unknown[];
    return x.length === y.length && x.every((v, i) => deepEqual(v, y[i]));
  }
  if (t === "object") {
    const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
    const keys = Object.keys(x);
    return keys.length === Object.keys(y).length && keys.every((k) => Object.hasOwn(y, k) && deepEqual(x[k], y[k]));
  }
  return a === b;
}

// Order of two values of one scalar type; undefined when the types differ or have no order (arrays, objects).
function compareSame(a: unknown, b: unknown): number | undefined {
  const t = typeOf(a);
  if (t !== typeOf(b)) return undefined;
  if (t === "null") return 0;
  if (t === "boolean" || t === "number" || t === "string") return a === b ? 0 : (a as number) < (b as number) ? -1 : 1;
  return undefined;
}

function matches(data: Record<string, unknown>, [field, op, value]: [string, Op, unknown]): boolean {
  if (!Object.hasOwn(data, field)) return false; // a missing field matches no filter, `!=` and `not-in` included
  const actual = data[field];
  switch (op) {
    case "==": return deepEqual(actual, value);
    case "!=": return !deepEqual(actual, value);
    case "in": return (value as unknown[]).some((v) => deepEqual(actual, v));
    case "not-in": return !(value as unknown[]).some((v) => deepEqual(actual, v));
    case "array-contains": return Array.isArray(actual) && actual.some((v) => deepEqual(v, value));
    default: {
      const c = compareSame(actual, value);
      if (c === undefined) return false;
      return op === "<" ? c < 0 : op === "<=" ? c <= 0 : op === ">" ? c > 0 : c >= 0;
    }
  }
}

// Across types: null < boolean < number < string < array < object. Within arrays and objects there is
// no order, so those tie and fall to the document id.
function compareValues(a: unknown, b: unknown): number {
  const ra = TYPE_RANK[typeOf(a)], rb = TYPE_RANK[typeOf(b)];
  return ra !== rb ? ra - rb : compareSame(a, b) ?? 0;
}

const byId = (a: Row, b: Row): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function runQuery<R extends Row>(rows: readonly R[], q: Query = {}): R[] {
  checkQuery(q);
  let out = rows.filter((r) => (q.where ?? []).every((f) => matches(r.data, f)));
  if (q.orderBy === undefined) {
    out = out.sort(byId);
  } else {
    const [field, dir] = q.orderBy;
    const sign = dir === "asc" ? 1 : -1;
    out = out.sort((a, b) => {
      const ha = Object.hasOwn(a.data, field), hb = Object.hasOwn(b.data, field);
      if (ha !== hb) return ha ? -1 : 1; // documents missing the field are last in either direction
      return (ha ? sign * compareValues(a.data[field], b.data[field]) : 0) || byId(a, b);
    });
  }
  return q.limit === undefined ? out : out.slice(0, q.limit);
}
