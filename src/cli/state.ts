// The folio command's two files under its config dir: cli.json (which server, which token) and
// published.json (which artifact each page path was last published as, and at which version).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ARTIFACT_ID } from "../domain/ids";
import { isObject } from "../domain/values";

export type CliConfig = { server: string; token: string };

export type Published = { id: string; version: number };
export type State = Record<string, Published>;

// Something the user must fix (a missing token, a damaged file); the command reports it and exits 1.
export class ConfigError extends Error {}

export type Env = Record<string, string | undefined>;

export function configDir(env: Env): string {
  return env.FOLIO_CONFIG ?? join(env.HOME ?? homedir(), ".config", "folio");
}

function readJsonFile(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ConfigError(`${path} is not valid JSON; fix or delete it`);
  }
}

// FOLIO_SERVER and FOLIO_TOKEN override the file. The token is never echoed, in this or any message.
export function loadConfig(env: Env): CliConfig {
  const file = join(configDir(env), "cli.json");
  const raw = readJsonFile(file);
  if (raw !== undefined && (!isObject(raw))) {
    throw new ConfigError(`${file} must be a JSON object with "server" and "token"`);
  }
  const stored = (raw ?? {}) as { server?: unknown; token?: unknown };
  const server = env.FOLIO_SERVER ?? stored.server;
  const token = env.FOLIO_TOKEN ?? stored.token;
  if (typeof token !== "string" || token === "") {
    throw new ConfigError(`no token: set FOLIO_TOKEN or put one in ${file} (make one on your account page in TraceFolio, or on the server with: folio-admin token create <name> --for <user>)`);
  }
  if (typeof server !== "string" || server === "") {
    throw new ConfigError(`no server: set FOLIO_SERVER or put "server" in ${file}`);
  }
  return { server, token };
}

function statePath(env: Env): string {
  return join(configDir(env), "published.json");
}

export function loadState(env: Env): State {
  const path = statePath(env);
  const raw = readJsonFile(path);
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new ConfigError(`${path} must be a JSON object; fix or delete it`);
  for (const [page, entry] of Object.entries(raw)) {
    const e = entry as Partial<Published> | null;
    if (typeof e?.id !== "string" || !ARTIFACT_ID.test(e.id) || !Number.isInteger(e.version)) throw new ConfigError(`${path}: the entry for ${page} is not {id, version}; fix or delete it`);
  }
  return raw as State;
}

// Written to a temp file and renamed over the real one, so a crash never leaves half a file, and
// readable by the owner only.
export function recordPublish(env: Env, page: string, entry: Published): void {
  const path = statePath(env);
  const next: State = { ...loadState(env), [page]: entry };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}
