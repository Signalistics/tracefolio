// Config: the one place environment variables become typed settings, and where the token secret
// comes from: the environment, else a file in the data directory that is made on first start.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { SAFE_CAP_ALIAS } from "./domain/files/rules";
import { isLoopbackHost } from "./domain/hosts";
import { NAME } from "./domain/tokens"; // FOLIO_ADMINS names follow the same rule as every other name: one home for it
import { isObject } from "./domain/values";

export { SAFE_CAP_ALIAS };

export type McpServerConfig =
  | { transport: "stdio"; command: string; args: string[]; env?: Record<string, string>; cwd?: string }
  | { transport: "http"; url: string; headers?: Record<string, string> };

export type Limits = {
  pageBytes: number;
  textBytes: number;
  binaryBytes: number;
  videoBytes: number;
  filesPerVersion: number;
  assetFiles: number; // per artifact
  assetBytes: number; // per artifact
};

export type AuthMode = "builtin" | "gateway";

export type Config = {
  appPort: number;
  contentPort: number;
  dataDir: string;
  auth: AuthMode;
  trustProxy: boolean; // read here, used by the built-in sign-in's throttle
  gatewayKey: string | null; // non-null exactly in gateway mode
  tokenSecret: Uint8Array; // signs view links
  idSecret: Uint8Array; // derives the page ids of people; separate, so rotating one never changes the other
  modelSecret: Uint8Array; // seals the model providers' API keys at rest; losing it makes the saved keys unreadable, nothing else
  publicAppOrigin: string;
  publicContentOrigin: string;
  chromePath: string | null; // null: no browser found, exports are off
  exportBrowserIdleMs: number;
  viewTokenTtlSec: number;
  limits: Limits;
  cdnAllowlist: string[];
  updateUrl: string; // where the update check asks for the latest release
  gatewayAdmins: string[]; // gateway mode's admins (FOLIO_ADMINS); built-in mode reads the accounts' roles
  webhookAllowLocal: boolean; // FOLIO_WEBHOOK_ALLOW_LOCAL=1 lets webhooks target loopback and private-network hosts
  filesRoots: Record<string, string>; // FOLIO_FILES_ROOTS: named read-only directories for the `files` capability
  mcpServers: Record<string, McpServerConfig>; // FOLIO_MCP_SERVERS: named MCP servers for the `mcp` capability
};

export type Env = Record<string, string | undefined>;

// A setting that is missing or not valid. Everything loadConfig refuses about the settings is one of
// these, so a start can print the message alone; any other error is a bug and keeps its stack.
export class SettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingError";
  }
}

const MiB = 2 ** 20;
const MIN_SECRET_BYTES = 32;
const DEFAULT_VIEW_TOKEN_TTL_SEC = 12 * 60 * 60;
const DEFAULT_EXPORT_BROWSER_IDLE_MS = 60_000;
const DEFAULT_UPDATE_URL = "https://api.github.com/repos/Signalistics/tracefolio/releases/latest";

const DEFAULT_LIMITS: Limits = {
  pageBytes: 16 * MiB,
  textBytes: 16 * MiB,
  binaryBytes: 15 * MiB,
  videoBytes: 4 * 2 ** 30,
  filesPerVersion: 511,
  assetFiles: 1000,
  assetBytes: 20 * 2 ** 30,
};

// Env names for each limit, so tests can shrink them (FOLIO_LIMIT_VIDEO_BYTES=1048576).
const LIMIT_ENV: Record<keyof Limits, string> = {
  pageBytes: "FOLIO_LIMIT_PAGE_BYTES",
  textBytes: "FOLIO_LIMIT_TEXT_BYTES",
  binaryBytes: "FOLIO_LIMIT_BINARY_BYTES",
  videoBytes: "FOLIO_LIMIT_VIDEO_BYTES",
  filesPerVersion: "FOLIO_LIMIT_FILES_PER_VERSION",
  assetFiles: "FOLIO_LIMIT_ASSET_FILES",
  assetBytes: "FOLIO_LIMIT_ASSET_BYTES",
};

const AUTH_MODES: readonly AuthMode[] = ["builtin", "gateway"];
const CHROME_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

const CDN_ALLOWLIST = [
  "cdnjs.cloudflare.com",
  "cdn.jsdelivr.net/npm/",
  "unpkg.com",
  "cdn.tailwindcss.com",
  "code.jquery.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
];

function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new SettingError(`${name} is required`);
  return value;
}

// Unset or empty means "use the default"; anything else must be a plain non-negative integer in [min, max].
function integer(
  env: Env,
  name: string,
  fallback: number,
  { min = 0, max = Number.MAX_SAFE_INTEGER } = {},
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new SettingError(`${name} must be a non-negative integer, got "${raw}"`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new SettingError(`${name} is out of range: ${raw}`);
  }
  return value;
}

// An origin is joined with "/path", so one trailing slash is dropped to keep a pasted "https://x/" working.
function origin(env: Env, name: string, fallback: string): string {
  return text(env, name, fallback).replace(/\/$/, "");
}

function text(env: Env, name: string, fallback: string): string {
  const value = env[name];
  return value === undefined || value === "" ? fallback : value;
}

function authMode(env: Env): AuthMode {
  const raw = text(env, "FOLIO_AUTH", "builtin");
  const mode = AUTH_MODES.find((m) => m === raw);
  if (mode === undefined) throw new SettingError(`FOLIO_AUTH must be "builtin" or "gateway", got "${raw}"`);
  return mode;
}

// FOLIO_TRUST_PROXY is "1" (a proxy in front sets X-Forwarded-For), "0" (no proxy, or accept that every
// client shares the proxy's address), or unset. Unset is only a choice where nothing can be in front:
// in builtin mode with a public origin that is not loopback, a proxy is almost certainly there, and
// trusting the socket would put every client behind one address, so one person's typos would throttle
// everyone. That is refused at start rather than found out later.
function trustProxy(env: Env, auth: AuthMode, publicAppOrigin: string): boolean {
  const raw = text(env, "FOLIO_TRUST_PROXY", "");
  if (raw === "1" || raw === "0") return raw === "1";
  if (raw !== "") throw new SettingError(`FOLIO_TRUST_PROXY must be "1" or "0", got "${raw}"`);
  if (auth === "builtin" && !isLoopback(publicAppOrigin)) {
    throw new SettingError(
      `FOLIO_PUBLIC_APP_ORIGIN is ${publicAppOrigin}, not this machine, so sign-ins may come through a proxy: set ` +
        "FOLIO_TRUST_PROXY=1 if a proxy in front sets X-Forwarded-For, or FOLIO_TRUST_PROXY=0 to accept that all clients share one address's sign-in limits",
    );
  }
  return false;
}

// A URL setting: an http or https one, else refused naming the setting.
function httpUrl(name: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SettingError(`${name} must be a URL, got "${value}"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SettingError(`${name} must be an http or https URL, got "${value}"`);
  return url;
}

function isLoopback(originText: string): boolean {
  return isLoopbackHost(httpUrl("FOLIO_PUBLIC_APP_ORIGIN", originText).hostname);
}

// A page is kept away from the app only because it comes from another origin, so the two public
// origins must differ in scheme, host or port; and the app frames the content site, so both must be
// https or both http (a browser refuses an http frame in an https page as mixed content).
function checkOrigins(app: string, content: string): void {
  const a = httpUrl("FOLIO_PUBLIC_APP_ORIGIN", app);
  const c = httpUrl("FOLIO_PUBLIC_CONTENT_ORIGIN", content);
  if (a.origin === c.origin) {
    throw new SettingError(
      `FOLIO_PUBLIC_APP_ORIGIN and FOLIO_PUBLIC_CONTENT_ORIGIN must differ, but both are ${a.origin}: ` +
        "give the content site another host name or port",
    );
  }
  if (a.protocol !== c.protocol) {
    throw new SettingError(
      `FOLIO_PUBLIC_APP_ORIGIN (${app}) and FOLIO_PUBLIC_CONTENT_ORIGIN (${content}) must be both https or both http: ` +
        "the browser refuses an http page framed in an https one",
    );
  }
}

// FOLIO_UPDATE_URL: where the update check asks for the latest release, as given (checked, not rewritten).
function updateUrl(env: Env): string {
  const value = text(env, "FOLIO_UPDATE_URL", DEFAULT_UPDATE_URL);
  httpUrl("FOLIO_UPDATE_URL", value);
  return value;
}

// FOLIO_WEBHOOK_ALLOW_LOCAL is "1", "0", or unset (false). Leaving it off keeps webhooks from
// reaching loopback or private-network addresses by default.
function webhookAllowLocal(env: Env): boolean {
  const raw = text(env, "FOLIO_WEBHOOK_ALLOW_LOCAL", "");
  if (raw === "" || raw === "0") return false;
  if (raw === "1") return true;
  throw new SettingError(`FOLIO_WEBHOOK_ALLOW_LOCAL must be "1" or "0", got "${raw}"`);
}

const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function checkedStringMap(raw: unknown, label: string, opts: { httpHeaders?: boolean } = {}): Record<string, string> {
  if (!isObject(raw)) throw new SettingError(`${label} must be a JSON object of string values`);
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (k === "" || k.includes("\0") || typeof v !== "string" || v.includes("\0")) {
      throw new SettingError(`${label} entries must have non-empty string keys and string values with no NUL bytes`);
    }
    if (opts.httpHeaders) {
      if (!HTTP_HEADER_NAME.test(k)) {
        throw new SettingError(`${label} has invalid HTTP header name ${JSON.stringify(k)}`);
      }
      if (/[\r\n]/.test(v)) {
        throw new SettingError(`${label}[${k}] cannot contain CR or LF characters`);
      }
    }
    out[k] = v;
  }
  return out;
}

// FOLIO_FILES_ROOTS: allowlisted host directories for the read-only `files` capability.
// Accepts either a JSON object (`{"docs":"/srv/docs"}`) or comma-separated `alias=/abs/path` pairs.
function filesRoots(env: Env): Record<string, string> {
  const raw = text(env, "FOLIO_FILES_ROOTS", "").trim();
  const out: Record<string, string> = Object.create(null);
  if (raw === "") return out;
  const add = (alias: string, dir: string) => {
    if (!SAFE_CAP_ALIAS.test(alias)) {
      throw new SettingError(`FOLIO_FILES_ROOTS alias ${JSON.stringify(alias)} must match ${SAFE_CAP_ALIAS.source}`);
    }
    if (Object.hasOwn(out, alias)) {
      throw new SettingError(`FOLIO_FILES_ROOTS defines alias ${JSON.stringify(alias)} more than once`);
    }
    if (dir === "" || dir.includes("\0") || !isAbsolute(dir)) {
      throw new SettingError(`FOLIO_FILES_ROOTS[${alias}] must be an absolute path, got ${JSON.stringify(dir)}`);
    }
    out[alias] = resolve(dir);
  };
  if (raw.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new SettingError("FOLIO_FILES_ROOTS must be valid JSON or comma-separated alias=/abs/path pairs");
    }
    if (!isObject(parsed)) throw new SettingError("FOLIO_FILES_ROOTS JSON must be an object mapping alias to absolute path");
    for (const [alias, value] of Object.entries(parsed)) {
      if (typeof value !== "string") throw new SettingError(`FOLIO_FILES_ROOTS[${alias}] must be an absolute path string`);
      add(alias, value);
    }
    return out;
  }
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) throw new SettingError(`FOLIO_FILES_ROOTS entry ${JSON.stringify(part)} must be alias=/abs/path`);
    add(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
}

const STDIO_KEYS = new Set(["transport", "command", "args", "env", "cwd"]);
const HTTP_KEYS = new Set(["transport", "url", "headers"]);

// FOLIO_MCP_SERVERS: JSON object of named MCP servers reachable through the `mcp` capability broker.
function mcpServers(env: Env): Record<string, McpServerConfig> {
  const raw = text(env, "FOLIO_MCP_SERVERS", "").trim();
  const out: Record<string, McpServerConfig> = Object.create(null);
  if (raw === "") return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SettingError("FOLIO_MCP_SERVERS must be a JSON object");
  }
  if (!isObject(parsed)) throw new SettingError("FOLIO_MCP_SERVERS must be a JSON object");
  for (const [name, entry] of Object.entries(parsed)) {
    if (!SAFE_CAP_ALIAS.test(name)) {
      throw new SettingError(`FOLIO_MCP_SERVERS server name ${JSON.stringify(name)} must match ${SAFE_CAP_ALIAS.source}`);
    }
    if (!isObject(entry)) {
      throw new SettingError(`FOLIO_MCP_SERVERS[${name}] must be a JSON object`);
    }
    const label = `FOLIO_MCP_SERVERS[${name}]`;
    const hasCommand = entry.command !== undefined;
    const hasUrl = entry.url !== undefined;
    if (hasCommand === hasUrl) {
      throw new SettingError(`${label} must specify either "command" (stdio) or "url" (http), not both or neither`);
    }
    if (hasCommand) {
      for (const key of Object.keys(entry)) {
        if (!STDIO_KEYS.has(key)) throw new SettingError(`${label} has unknown stdio field ${JSON.stringify(key)}`);
      }
      if (entry.transport !== undefined && entry.transport !== "stdio") {
        throw new SettingError(`${label}.transport must be "stdio" when "command" is set`);
      }
      if (typeof entry.command !== "string" || entry.command.trim() === "" || entry.command.includes("\0")) {
        throw new SettingError(`${label}.command must be a non-empty string`);
      }
      let args: string[] = [];
      if (entry.args !== undefined) {
        if (!Array.isArray(entry.args) || !entry.args.every((a) => typeof a === "string" && !a.includes("\0"))) {
          throw new SettingError(`${label}.args must be an array of strings`);
        }
        args = entry.args;
      }
      const envMap = entry.env !== undefined ? checkedStringMap(entry.env, `${label}.env`) : undefined;
      let cwd: string | undefined;
      if (entry.cwd !== undefined) {
        if (typeof entry.cwd !== "string" || entry.cwd === "" || entry.cwd.includes("\0") || !isAbsolute(entry.cwd)) {
          throw new SettingError(`${label}.cwd must be an absolute path`);
        }
        cwd = resolve(entry.cwd);
      }
      out[name] = {
        transport: "stdio",
        command: entry.command,
        args,
        ...(envMap ? { env: envMap } : {}),
        ...(cwd ? { cwd } : {}),
      };
    } else {
      for (const key of Object.keys(entry)) {
        if (!HTTP_KEYS.has(key)) throw new SettingError(`${label} has unknown http field ${JSON.stringify(key)}`);
      }
      if (entry.transport !== undefined && entry.transport !== "http") {
        throw new SettingError(`${label}.transport must be "http" when "url" is set`);
      }
      if (typeof entry.url !== "string" || entry.url.includes("\0")) {
        throw new SettingError(`${label}.url must be an http or https URL`);
      }
      httpUrl(`${label}.url`, entry.url);
      const headers = entry.headers !== undefined ? checkedStringMap(entry.headers, `${label}.headers`, { httpHeaders: true }) : undefined;
      out[name] = {
        transport: "http",
        url: entry.url,
        ...(headers ? { headers } : {}),
      };
    }
  }
  return out;
}

// FOLIO_ADMINS: the names that are admins behind a gateway, comma-separated, each a name exactly as the
// gateway sends it. Nothing is trimmed or folded: an entry that is not a valid name is refused, so a
// typo never leaves someone quietly without the role (or gives it to the wrong name).
function gatewayAdmins(env: Env): string[] {
  const raw = text(env, "FOLIO_ADMINS", "");
  if (raw === "") return [];
  const names = raw.split(",");
  const bad = names.find((n) => !NAME.test(n));
  if (bad !== undefined) {
    throw new SettingError(`FOLIO_ADMINS is a comma-separated list of names, each matching ${NAME.source}; ${JSON.stringify(bad)} is not one`);
  }
  return names;
}

function chrome(env: Env, which: (cmd: string) => string | null): string | null {
  const named = text(env, "FOLIO_CHROME", "");
  if (named !== "") return named;
  for (const name of CHROME_NAMES) {
    const found = which(name);
    if (found !== null) return found;
  }
  return null;
}

function checkedSecret(value: string, source: string): Uint8Array {
  const secret = new TextEncoder().encode(value);
  if (secret.length < MIN_SECRET_BYTES) throw new SettingError(`${source} must be at least ${MIN_SECRET_BYTES} bytes`);
  return secret;
}

// The env value wins. Otherwise the secret lives in <dataDir>/<fileName>: 32 random bytes, hex encoded,
// made on first use (the directory 0700, the file 0600) and read back on every start after.
export function secretFor(dataDir: string, env: Env, envName: string, fileName: string): Uint8Array {
  const fromEnv = env[envName];
  if (fromEnv !== undefined && fromEnv !== "") return checkedSecret(fromEnv, envName);

  const file = join(dataDir, fileName);
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      const fd = openSync(file, "wx", 0o600); // "wx": two starting at once never overwrite each other's secret
      try {
        writeSync(fd, randomBytes(MIN_SECRET_BYTES).toString("hex"));
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  return checkedSecret(readFileSync(file, "utf8").trim(), file);
}

// $XDG_DATA_HOME/folio when that is set, else ~/.local/share/folio.
function defaultDataDir(env: Env): string {
  return join(text(env, "XDG_DATA_HOME", join(homedir(), ".local", "share")), "folio");
}

export function loadConfig(env: Env, opts: { which?: (cmd: string) => string | null } = {}): Config {
  const which = opts.which ?? ((cmd: string) => Bun.which(cmd));
  const auth = authMode(env);
  const gatewayKey = auth === "gateway" ? required(env, "FOLIO_GATEWAY_KEY") : null;
  const dataDir = text(env, "FOLIO_DATA", defaultDataDir(env));
  const tokenSecret = secretFor(dataDir, env, "FOLIO_TOKEN_SECRET", "token-secret");
  const idSecret = secretFor(dataDir, env, "FOLIO_ID_SECRET", "id-secret");
  const modelSecret = secretFor(dataDir, env, "FOLIO_MODEL_SECRET", "model-secrets.key");

  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(LIMIT_ENV) as (keyof Limits)[]) {
    limits[key] = integer(env, LIMIT_ENV[key], DEFAULT_LIMITS[key], { min: 1 });
  }

  const appPort = integer(env, "FOLIO_APP_PORT", 8796, { max: 65535 });
  const contentPort = integer(env, "FOLIO_CONTENT_PORT", 8797, { max: 65535 });
  const publicAppOrigin = origin(env, "FOLIO_PUBLIC_APP_ORIGIN", `http://localhost:${appPort}`);
  const publicContentOrigin = origin(env, "FOLIO_PUBLIC_CONTENT_ORIGIN", `http://127.0.0.1:${contentPort}`);
  checkOrigins(publicAppOrigin, publicContentOrigin);
  return {
    appPort,
    contentPort,
    dataDir,
    auth,
    trustProxy: trustProxy(env, auth, publicAppOrigin),
    gatewayKey,
    tokenSecret,
    idSecret,
    modelSecret,
    publicAppOrigin,
    publicContentOrigin,
    chromePath: chrome(env, which),
    exportBrowserIdleMs: integer(env, "FOLIO_EXPORT_BROWSER_IDLE_MS", DEFAULT_EXPORT_BROWSER_IDLE_MS, { min: 1 }),
    viewTokenTtlSec: integer(env, "FOLIO_VIEW_TOKEN_TTL", DEFAULT_VIEW_TOKEN_TTL_SEC, { min: 1 }),
    limits,
    cdnAllowlist: [...CDN_ALLOWLIST],
    updateUrl: updateUrl(env),
    gatewayAdmins: gatewayAdmins(env),
    webhookAllowLocal: webhookAllowLocal(env),
    filesRoots: filesRoots(env),
    mcpServers: mcpServers(env),
  };
}
