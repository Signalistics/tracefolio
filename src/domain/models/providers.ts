// Domain rule: model providers and the keys saved for them. Owns the model_providers table: the
// instance's providers (owner null, set by an admin, any address) and each person's own keys (owner
// set, a service from the cloud list). A key is stored sealed (crypto.ts) and leaves this module only
// through providerKey, which the ask path alone calls; a Provider carries its last four characters.
import type { Database } from "bun:sqlite";
import type { Config } from "../../config";
import { newId } from "../ids";
import { NAME, NAME_IN_WORDS } from "../tokens";
import { API_STYLES, CATALOG, isRemote, type ApiStyle } from "./catalog";
import { decryptKey, encryptKey } from "./crypto";
import { ModelError } from "./errors";

export type Provider = {
  id: string;
  owner: string | null; // null: the instance's, shared by everyone
  catalogId: string | null; // set exactly when owner is
  name: string;
  baseUrl: string;
  api: ApiStyle;
  hasKey: boolean; // a key is saved (a short one has no last four to show)
  keyLast4: string | null;
  models: string[]; // found by asking the provider
  manualModels: string[]; // typed in by hand, for providers that list nothing
  pickable: string[]; // every model id to offer when choosing: found and typed in, each once
  discoveredAt: string | null;
  remote: boolean; // whether a request leaves the local network
};

type Secret = Pick<Config, "modelSecret">;
type Row = {
  id: string; owner: string | null; catalog_id: string | null; name: string; base_url: string; api: ApiStyle;
  key_enc: string | null; key_last4: string | null; models: string; manual_models: string; discovered_at: string | null;
};

const COLUMNS = "id, owner, catalog_id, name, base_url, api, key_enc, key_last4, models, manual_models, discovered_at";
const LAST4_MIN_KEY = 8; // a shorter key would show most of itself

const toProvider = (r: Row): Provider => {
  const models = JSON.parse(r.models) as string[];
  const manualModels = JSON.parse(r.manual_models) as string[];
  return {
    id: r.id,
    owner: r.owner,
    catalogId: r.catalog_id,
    name: r.name,
    baseUrl: r.base_url,
    api: r.api,
    hasKey: r.key_enc !== null,
    keyLast4: r.key_last4,
    models,
    manualModels,
    pickable: modelIdsAmong([...models, ...manualModels]),
    discoveredAt: r.discovered_at,
    remote: r.owner !== null || isRemote(r.base_url), // a personal key always goes to a cloud service
  };
};

const rowOf = (db: Database, id: string): Row | null => db.query(`SELECT ${COLUMNS} FROM model_providers WHERE id = ?`).get(id) as Row | null;

function instanceRow(db: Database, id: string): Row {
  const row = rowOf(db, id);
  if (row === null || row.owner !== null) throw new ModelError("not_found", "no such provider");
  return row;
}

// What a provider name may contain, in the words the refusal and the provider form's hint both use.
export const PROVIDER_NAME_RULE = NAME_IN_WORDS;

function checkedName(name: unknown): string {
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new ModelError("bad_request", `a provider name is ${PROVIDER_NAME_RULE}`);
  }
  return name;
}

function checkedApi(api: unknown): ApiStyle {
  const style = API_STYLES.find((a) => a === api);
  if (style === undefined) throw new ModelError("bad_request", `api must be one of ${API_STYLES.join(", ")}`);
  return style;
}

// Requests are made to <base>/<path>, so the address is an http(s) one with no login, query or fragment,
// stored without trailing slashes. No guessing: anything else is refused, not repaired.
function checkedBaseUrl(value: unknown): string {
  let url: URL;
  try {
    if (typeof value !== "string") throw new TypeError("not text");
    url = new URL(value);
  } catch {
    throw new ModelError("bad_request", "base_url must be an http or https address");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ModelError("bad_request", "base_url must be an http or https address");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new ModelError("bad_request", "base_url must have no login, query or fragment: the key goes in the key field");
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

// A key goes out in a request header, which carries printable ASCII (0x21 to 0x7E) and nothing else:
// a pasted zero-width space or a letter outside ASCII would make every request with it fail. Never
// echoes the key: its message names the field only.
const KEY_CHARS = /^[\x21-\x7E]+$/;

function checkedKey(key: unknown): string {
  if (typeof key !== "string" || !KEY_CHARS.test(key)) {
    throw new ModelError("bad_request", "an API key is printable ASCII only: letters, digits and punctuation, with no spaces or other characters");
  }
  return key;
}

// The one rule for a model id, wherever one comes from: typed in, found by asking a provider, or chosen
// for a role. 1 to 256 characters, none of them whitespace or a control character.
const MODEL_ID = /^[^\s\p{Cc}]{1,256}$/u;
export const isModelId = (v: unknown): v is string => typeof v === "string" && MODEL_ID.test(v);

export function checkedModelId(v: unknown): string {
  if (!isModelId(v)) throw new ModelError("bad_request", "a model id is 1 to 256 characters with no spaces or control characters");
  return v;
}

// The model ids among these values, each once, in the order given; anything else is left out. For a
// provider's own list, which is read rather than typed in: one odd entry does not lose the rest.
export function modelIdsAmong(values: unknown[]): string[] {
  return [...new Set(values.filter(isModelId))];
}

// Typed in by hand: anything that is not a model id is refused, not dropped.
function checkedModels(models: unknown): string[] {
  if (!Array.isArray(models) || !models.every(isModelId)) throw new ModelError("bad_request", "models must be a list of model ids");
  return modelIdsAmong(models);
}

// The key as stored: sealed under the provider's id (so a copy of the value on another row is unreadable)
// and its last four characters, which are all that is ever shown.
function seal(cfg: Secret, id: string, key: unknown): { enc: string; last4: string | null } {
  const clear = checkedKey(key);
  return { enc: encryptKey(cfg.modelSecret, clear, id), last4: clear.length >= LAST4_MIN_KEY ? clear.slice(-4) : null };
}

// The unique indexes are the rule (instance names, one key per service per person); a clash, even one a
// second process wins a moment after this one looked, is a refusal and never a server error.
function refuseClash<T>(write: () => T, message: string): T {
  try {
    return write();
  } catch (err) {
    if ((err as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") throw new ModelError("bad_request", message);
    throw err;
  }
}

function checkedOwner(owner: unknown): string {
  if (typeof owner !== "string" || owner === "") throw new ModelError("bad_request", "a personal key needs its owner");
  return owner;
}

const nameTaken = (name: string): string => `a provider named ${name} already exists`;

export function addInstanceProvider(
  db: Database,
  cfg: Secret,
  input: { name: string; baseUrl: string; api: ApiStyle; key?: string; manualModels?: string[] },
): Provider {
  const name = checkedName(input.name);
  const baseUrl = checkedBaseUrl(input.baseUrl);
  const api = checkedApi(input.api);
  const manual = input.manualModels === undefined ? [] : checkedModels(input.manualModels);
  const id = newId();
  const key = input.key === undefined ? null : seal(cfg, id, input.key);
  refuseClash(() => db.query(
    `INSERT INTO model_providers (id, name, base_url, api, key_enc, key_last4, manual_models, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, name, baseUrl, api, key?.enc ?? null, key?.last4 ?? null, JSON.stringify(manual), new Date().toISOString()), nameTaken(name));
  return toProvider(instanceRow(db, id));
}

const serverOf = (baseUrl: string): string => new URL(baseUrl).origin;

// A field left out stays as it is; `key: null` removes the key. The models found at an old address or
// under an old style say nothing about the new one, so changing either clears them. A saved key was
// given for the server it was saved with: an address on another server (scheme, host or port) takes
// the key again or its removal, or the next request would hand the old server's key to the new one.
export function updateInstanceProvider(
  db: Database,
  cfg: Secret,
  id: string,
  patch: { name?: string; baseUrl?: string; api?: ApiStyle; key?: string | null; manualModels?: string[] },
): Provider {
  const row = instanceRow(db, id);
  const name = patch.name === undefined ? row.name : checkedName(patch.name);
  const baseUrl = patch.baseUrl === undefined ? row.base_url : checkedBaseUrl(patch.baseUrl);
  const api = patch.api === undefined ? row.api : checkedApi(patch.api);
  const manual = patch.manualModels === undefined ? row.manual_models : JSON.stringify(checkedModels(patch.manualModels));
  if (row.key_enc !== null && patch.key === undefined && serverOf(baseUrl) !== serverOf(row.base_url)) {
    throw new ModelError("bad_request", "the address is on another server: enter the key again for it, or remove the key");
  }
  let keyEnc = row.key_enc;
  let keyLast4 = row.key_last4;
  if (patch.key === null) {
    keyEnc = keyLast4 = null;
  } else if (patch.key !== undefined) {
    const sealed = seal(cfg, id, patch.key);
    keyEnc = sealed.enc;
    keyLast4 = sealed.last4;
  }
  const moved = baseUrl !== row.base_url || api !== row.api;
  refuseClash(() => db.query(
    `UPDATE model_providers SET name = ?, base_url = ?, api = ?, key_enc = ?, key_last4 = ?, manual_models = ?,
       models = CASE WHEN ? THEN '[]' ELSE models END, discovered_at = CASE WHEN ? THEN NULL ELSE discovered_at END WHERE id = ?`,
  ).run(name, baseUrl, api, keyEnc, keyLast4, manual, moved ? 1 : 0, moved ? 1 : 0, id), nameTaken(name));
  return toProvider(instanceRow(db, id));
}

// Instance providers only: a person's own key goes through removePersonalKey, so an admin's id never
// reaches into someone's keys.
export function removeProvider(db: Database, id: string): void {
  instanceRow(db, id);
  db.query("DELETE FROM model_providers WHERE id = ?").run(id); // model_roles rows go with it (ON DELETE CASCADE)
}

// One key per service per person: saving again replaces the key and keeps the provider, so roles that
// use it carry on. Models typed by hand (for a service that will not list them for this key) replace the
// ones typed before; left out, those stay.
export function addPersonalKey(db: Database, cfg: Secret, owner: string, catalogId: string, key: string, manualModels?: string[]): Provider {
  checkedOwner(owner);
  const entry = CATALOG.find((c) => c.id === catalogId);
  if (entry === undefined) throw new ModelError("bad_request", `catalog_id must be one of ${CATALOG.map((c) => c.id).join(", ")}`);
  const manual = manualModels === undefined ? null : JSON.stringify(checkedModels(manualModels));
  const existing = db.query("SELECT id FROM model_providers WHERE owner = ? AND catalog_id = ?").get(owner, catalogId) as { id: string } | null;
  const id = existing?.id ?? newId();
  const sealed = seal(cfg, id, key);
  if (existing === null) {
    refuseClash(() => db.query(
      `INSERT INTO model_providers (id, owner, catalog_id, name, base_url, api, key_enc, key_last4, manual_models, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, owner, catalogId, entry.name, entry.baseUrl, entry.api, sealed.enc, sealed.last4, manual ?? "[]", new Date().toISOString()), "that key was just saved: try again");
  } else {
    db.query("UPDATE model_providers SET key_enc = ?, key_last4 = ?, manual_models = COALESCE(?, manual_models) WHERE id = ?").run(sealed.enc, sealed.last4, manual, id);
  }
  return toProvider(rowOf(db, id)!);
}

// The one answer for another person's key and for an id that is not there, so a refusal never says
// whether someone else's key exists.
const NO_SUCH_KEY = "no such key";

// The models typed by hand for a person's own key, changed without the key being entered again.
export function setPersonalModels(db: Database, owner: string, id: string, manualModels: string[]): Provider {
  const manual = JSON.stringify(checkedModels(manualModels));
  const result = db.query("UPDATE model_providers SET manual_models = ? WHERE id = ? AND owner = ?").run(manual, id, owner);
  if (result.changes === 0) throw new ModelError("not_found", NO_SUCH_KEY);
  return toProvider(rowOf(db, id)!);
}

export function removePersonalKey(db: Database, owner: string, id: string): void {
  const result = db.query("DELETE FROM model_providers WHERE id = ? AND owner = ?").run(id, owner);
  if (result.changes === 0) throw new ModelError("not_found", NO_SUCH_KEY);
}

// The instance's providers, then the person's own.
export function providersFor(db: Database, person: string): Provider[] {
  const rows = db.query(`SELECT ${COLUMNS} FROM model_providers WHERE owner IS NULL OR owner = ? ORDER BY owner IS NOT NULL, rowid`).all(person) as Row[];
  return rows.map(toProvider);
}

// A provider the person may use: the instance's or their own. Anything else is "forbidden", whether it
// belongs to someone else or does not exist: the answer never says whether another person's key is there.
export function usableProvider(db: Database, person: string, id: string): Provider {
  const provider = providersFor(db, person).find((p) => p.id === id);
  if (provider === undefined) throw new ModelError("forbidden", "that provider is not yours to use");
  return provider;
}

// Any provider by id, whoever owns it: for the work that is not done for a person (refreshing a model
// list). Who may ask for that is the caller's check.
export function providerById(db: Database, id: string): Provider {
  const row = rowOf(db, id);
  if (row === null) throw new ModelError("not_found", "no such provider");
  return toProvider(row);
}

export function instanceProviders(db: Database): Provider[] {
  return (db.query(`SELECT ${COLUMNS} FROM model_providers WHERE owner IS NULL ORDER BY rowid`).all() as Row[]).map(toProvider);
}

// One of the instance's providers by its (unique) name: how an admin names one at a command line.
export function instanceProviderByName(db: Database, name: string): Provider {
  const provider = instanceProviders(db).find((p) => p.name === name);
  if (provider === undefined) throw new ModelError("bad_request", `no provider named ${name}`);
  return provider;
}

// The clear key, for the one place that sends it to its provider. Null when the provider has none.
export function providerKey(db: Database, cfg: Secret, id: string): string | null {
  const row = rowOf(db, id);
  if (row === null) throw new ModelError("not_found", "no such provider");
  return row.key_enc === null ? null : decryptKey(cfg.modelSecret, row.key_enc, id);
}

export function setDiscovered(db: Database, id: string, models: string[], at: Date): void {
  const result = db.query("UPDATE model_providers SET models = ?, discovered_at = ? WHERE id = ?").run(JSON.stringify(checkedModels(models)), at.toISOString(), id);
  if (result.changes === 0) throw new ModelError("not_found", "no such provider");
}
