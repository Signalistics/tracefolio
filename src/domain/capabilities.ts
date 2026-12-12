// Domain: what an artifact declares it may use (its `capabilities`). Owns the set of names and each
// capability's config shape; a publish with anything else is refused. Plain values in and out; no HTTP types.
import type { Capabilities } from "./artifacts";
import { parseRules } from "./db/rules";
import { filesConfigProblem } from "./files/rules";
import { mcpConfigProblem } from "./mcp/rules";
import { roomConfigProblem } from "./room/rules";
import { isObject } from "./values";

export class CapabilityError extends Error {
  readonly code = "bad_capabilities";
  constructor(message: string) {
    super(message);
    this.name = "CapabilityError";
  }
}

// `permissions` is built in to every page, so it is not here: declaring it is refused.
// `self` is the older name of `artifact`, and the two mean the same declaration.
// SERVED: the declarable names Folio serves. NOT_SERVED: names a page may declare that Folio keeps with
// the version but does not serve yet. runtime/types/claude.d.ts types the same two sets (a test holds it to them).
export const SERVED = ["artifact", "self", "assets", "camera", "db", "dictation", "downloads", "files", "location", "mcp", "motion", "room", "sample", "screen", "tts", "user"] as const;
export const NOT_SERVED = ["comments"] as const;
const NAMES: ReadonlySet<string> = new Set([...SERVED, ...NOT_SERVED]);
const ALIAS: Record<string, string> = { self: "artifact" };

// Whether a page may declare `name` at all: the one list a publish holds a declaration to.
export function isDeclarable(name: string): boolean {
  return NAMES.has(name);
}

function fail(name: string, expected: string): never {
  throw new CapabilityError(`capabilities.${name} ${expected}`);
}

function checkBoolean(name: string, config: Record<string, unknown>, key: string): void {
  if (config[key] !== undefined && typeof config[key] !== "boolean") fail(name, `${key} must be true or false`);
}

// Each returns normally for a valid config. Names with no entry take any object (or true): they are not
// served, and are kept with the page as declared.
const CHECKS: Record<string, (name: string, config: Record<string, unknown>) => void> = {
  artifact: (name, config) => checkBoolean(name, config, "publish"),
  assets: (name, config) => {
    if (config.upload !== undefined && config.upload !== "interact" && config.upload !== "admin") fail(name, 'upload must be "interact" or "admin"');
  },
  user: (name, config) => {
    const scopes = config.scopes;
    if (scopes === undefined) return;
    if (!Array.isArray(scopes) || !scopes.every((s) => s === "profile" || s === "email")) fail(name, 'scopes must be an array of "profile" and "email"');
  },
  // The rules themselves are checked by the db domain (it throws CapabilityError); the declaration is kept as written.
  db: (name, config) => {
    if (config.rules === undefined) return;
    if (!Array.isArray(config.rules)) fail(name, "rules must be an array");
    parseRules(config.rules);
  },
  downloads: (name, config) => {
    if (Object.keys(config).length > 0) fail(name, "takes no options");
  },
  room: (name, config) => {
    const problem = roomConfigProblem(config);
    if (problem !== null) fail(name, problem);
  },
  sample: (name, config) => {
    if (Object.keys(config).length > 0) fail(name, "takes no options");
  },
  tts: (name, config) => {
    if (Object.keys(config).length > 0) fail(name, "takes no options");
  },
  dictation: (name, config) => {
    if (Object.keys(config).length > 0) fail(name, "takes no options");
  },
  camera: (name, config) => {
    if (Object.keys(config).length > 0) fail(name, "takes no options");
  },
  location: (name, config) => {
    if (Object.keys(config).length > 0) fail(name, "takes no options");
  },
  screen: (name, config) => {
    if (Object.keys(config).length > 0) fail(name, "takes no options");
  },
  motion: (name, config) => {
    if (Object.keys(config).length > 0) fail(name, "takes no options");
  },
  files: (name, config) => {
    const problem = filesConfigProblem(config);
    if (problem !== null) fail(name, problem);
  },
  mcp: (name, config) => {
    const problem = mcpConfigProblem(config);
    if (problem !== null) fail(name, problem);
  },
};

const PLAIN: ReadonlySet<string> = new Set(["downloads", "room", "sample", "tts", "dictation", "camera", "location", "screen", "motion", ...NOT_SERVED]);

export function parseCapabilities(raw: unknown): Capabilities {
  if (!isObject(raw)) throw new CapabilityError("capabilities must be a JSON object");
  if (Object.hasOwn(raw, "self") && Object.hasOwn(raw, "artifact")) {
    throw new CapabilityError("self and artifact are the same capability: declare only artifact");
  }
  for (const [name, value] of Object.entries(raw)) {
    if (!isDeclarable(name)) {
      throw new CapabilityError(name === "permissions" ? "permissions is built in and cannot be declared" : `unknown capability ${JSON.stringify(name)}`);
    }
    // `true` is the same declaration as `{}` for the capabilities that take no config.
    if (value === true && PLAIN.has(name)) continue;
    if (!isObject(value)) fail(name, PLAIN.has(name) ? "must be true or an object" : "must be an object");
    CHECKS[canonical(name)]?.(name, value);
  }
  return raw;
}

function canonical(name: string): string {
  return Object.hasOwn(ALIAS, name) ? ALIAS[name]! : name;
}

function declaredKey(caps: Capabilities, name: string): string | undefined {
  return Object.keys(caps).find((key) => canonical(key) === canonical(name));
}

export function declares(caps: Capabilities | null, name: string): boolean {
  return caps !== null && declaredKey(caps, name) !== undefined;
}

// The declaration's options as an object (`true` and `{}` both give {}), or null when it is not declared.
export function configOf(caps: Capabilities | null, name: string): Record<string, unknown> | null {
  if (caps === null) return null;
  const key = declaredKey(caps, name);
  if (key === undefined) return null;
  const value = caps[key];
  return isObject(value) ? value : {};
}

// Whether a page of this version may publish itself (the artifact capability's publish, edit and
// sync): it declares artifact, under either name, without `publish: false`. Who may publish is the
// viewer's level, decided where the publish is made.
export function publishesItself(caps: Capabilities | null): boolean {
  const config = configOf(caps, "artifact");
  return config !== null && config.publish !== false;
}
