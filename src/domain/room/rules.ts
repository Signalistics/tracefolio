// Domain rule: pure grammar, size/depth limits, presence merging, and topic-level rules for the `room`
// capability. Pure (no Bun or Node imports): the page runtime bundles this module directly so client
// and server share one authority.
import { isObject } from "../values";

export const TOPIC_RE = /^[a-z][a-z0-9_.-]{0,47}$/;
export const ROOM_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;
export type TopicLevel = "interact" | "admin";

export const ROOM_LIMITS = {
  maxTopics: 16,
  maxRoomsPerPeer: 16,
  maxPeersSnapshot: 256,
  maxJsonBytes: 4096,
  maxDepth: 32,
  ratePerSec: 40,
  rateBurst: 80,
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const encoder = new TextEncoder();
export const utf8Bytes = (s: string): number => encoder.encode(s).length;

export function topicProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || !TOPIC_RE.test(raw)) {
    return "topic must match ^[a-z][a-z0-9_.-]{0,47}$ (lowercase, colon-free, at most 48 characters)";
  }
  return null;
}

export function roomNameProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || !ROOM_NAME_RE.test(raw)) {
    return "room name must match ^[a-z0-9][a-z0-9_.-]{0,47}$ (lowercase, at most 48 characters)";
  }
  return null;
}

// Validates the options object of `capabilities.room` (`{}` or `{ topics: { ... } }`).
// Returns null when valid, else a human-readable error description (without the `capabilities.room ` prefix).
export function roomConfigProblem(config: Record<string, unknown>): string | null {
  for (const key of Object.keys(config)) {
    if (key !== "topics") return `has unknown option ${JSON.stringify(key)}; only "topics" is supported`;
  }
  if (config.topics === undefined) return null;
  if (!isObject(config.topics)) return "topics must be an object mapping topic names to \"interact\" or \"admin\"";
  const entries = Object.entries(config.topics);
  if (entries.length > ROOM_LIMITS.maxTopics) {
    return `topics may list at most ${ROOM_LIMITS.maxTopics} topics`;
  }
  for (const [topic, level] of entries) {
    if (FORBIDDEN_KEYS.has(topic) || !TOPIC_RE.test(topic)) {
      return `topic ${JSON.stringify(topic)} must match ^[a-z][a-z0-9_.-]{0,47}$`;
    }
    if (level !== "interact" && level !== "admin") {
      return `topic ${JSON.stringify(topic)} level must be "interact" or "admin"`;
    }
  }
  return null;
}

// Required access level to emit on `topic` given the current version's `room` config.
// Unlisted topics default to "admin" (Editor and above).
export function requiredTopicLevel(config: Record<string, unknown> | null, topic: string): TopicLevel {
  const topics = config?.topics;
  if (isObject(topics) && Object.hasOwn(topics, topic) && topics[topic] === "interact") return "interact";
  return "admin";
}

function checkValue(value: unknown, depth: number, seen: Set<object>): string | null {
  if (depth > ROOM_LIMITS.maxDepth) return `value nesting exceeds ${ROOM_LIMITS.maxDepth} levels`;
  if (value === null || typeof value === "boolean" || typeof value === "string") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : "numbers must be finite (no NaN or Infinity)";
  if (typeof value !== "object") return `value of type ${typeof value} is not valid JSON`;
  if (seen.has(value)) return "value contains a circular reference";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (!(i in value) || value[i] === undefined) return "array entries must be JSON values (not undefined)";
        const err = checkValue(value[i], depth + 1, seen);
        if (err !== null) return err;
      }
      return null;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return "objects must be plain JSON objects";
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) return `key ${JSON.stringify(k)} is not allowed`;
      if (v === undefined) return `property ${JSON.stringify(k)} cannot be undefined`;
      const err = checkValue(v, depth + 1, seen);
      if (err !== null) return err;
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

// Validates a JSON payload (for `emit(topic, data)`). `undefined` is allowed only when `optional` is true.
export function jsonPayloadProblem(value: unknown, opts: { optional?: boolean; maxBytes?: number } = {}): string | null {
  if (value === undefined) return opts.optional ? null : "value is required";
  const err = checkValue(value, 1, new Set());
  if (err !== null) return err;
  const maxBytes = opts.maxBytes ?? ROOM_LIMITS.maxJsonBytes;
  if (utf8Bytes(JSON.stringify(value)) > maxBytes) {
    return `payload exceeds the ${maxBytes}-byte JSON limit`;
  }
  return null;
}

// Validates a presence patch: plain object, safe keys, values valid JSON or null (removes key).
export function presencePatchProblem(patch: unknown): string | null {
  if (!isObject(patch)) return "presence patch must be a plain object";
  const err = checkValue(patch, 1, new Set());
  if (err !== null) return err;
  return null;
}

// Merges `patch` into `base` (top-level null removes keys) and checks the merged object stays within 4 KiB.
export function mergePresence(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): { ok: true; next: Record<string, unknown> } | { ok: false; message: string } {
  const err = presencePatchProblem(patch);
  if (err !== null) return { ok: false, message: err };
  const next: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (val === null) delete next[key];
    else next[key] = structuredClone(val);
  }
  if (utf8Bytes(JSON.stringify(next)) > ROOM_LIMITS.maxJsonBytes) {
    return { ok: false, message: `merged presence exceeds the ${ROOM_LIMITS.maxJsonBytes}-byte JSON limit` };
  }
  return { ok: true, next };
}
