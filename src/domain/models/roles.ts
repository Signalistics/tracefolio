// Domain rule: which model does a person get for a job. Owns the model_roles table: a person's choice
// per role (and "current", the one they have picked right now), and the admin's defaults behind them
// (owner ''). The fallback order lives here and nowhere else:
//   role R of person P: P's R, else the admin's R, else P's default, else the admin's default, else no_model.
//   "current": P's current, else whatever P's default resolves to.
// A choice names a provider by id; deleting the provider deletes the choice (ON DELETE CASCADE), so the
// role falls back as if it had never been set.
import type { Database } from "bun:sqlite";
import { NAME } from "../tokens";
import { ModelError } from "./errors";
import { instanceProviders, providersFor, type Provider } from "./providers";

export const ROLES = ["default", "smol", "think", "vision", "comments"] as const;
export type RoleName = (typeof ROLES)[number];
export type Slot = RoleName | "current";
export const LEVELS = ["off", "low", "medium", "high"] as const;
export type Level = (typeof LEVELS)[number];

export type ModelChoice = { providerId: string; model: string; level: Level | null };
export type Resolved = { choice: ModelChoice; provider: Provider; from: "you" | "admin" | "your-default" | "admin-default" };

// What a contract's three tiers ask for.
export const TIER_ROLES: Record<"default" | "quick" | "complex", RoleName> = { default: "default", quick: "smol", complex: "think" };

const ADMIN = ""; // the owner of the admin's default rows; a person is never this
const MAX_MODEL = 200;

type ChoiceRow = { provider_id: string; model: string; level: Level | null };

const isLevel = (v: unknown): v is Level => LEVELS.some((l) => l === v);
const slotsOf = (): Slot[] => [...ROLES, "current"];

function checkedPerson(person: unknown): string {
  if (typeof person !== "string" || person === ADMIN) throw new ModelError("bad_request", "a person is needed");
  return person;
}

function checkedSlot(slot: unknown): Slot {
  const found = slotsOf().find((s) => s === slot);
  if (found === undefined) throw new ModelError("bad_request", `a role is one of ${slotsOf().join(", ")}`);
  return found;
}

function checkedModel(model: unknown): string {
  if (typeof model !== "string" || model === "" || model.length > MAX_MODEL || /\s/.test(model)) {
    throw new ModelError("bad_request", `a model id is one run of up to ${MAX_MODEL} characters with no spaces`);
  }
  return model;
}

function checkedChoice(choice: ModelChoice): ModelChoice {
  if (typeof choice !== "object" || choice === null || typeof choice.providerId !== "string" || choice.providerId === "") {
    throw new ModelError("bad_request", "a choice needs a provider");
  }
  if (choice.level !== null && !isLevel(choice.level)) throw new ModelError("bad_request", `level must be one of ${LEVELS.join(", ")} or none`);
  return { providerId: choice.providerId, model: checkedModel(choice.model), level: choice.level };
}

// provider/model[:level]. The first "/" ends the provider (a provider name never holds one); a model id
// may hold "/" and ":", so only a trailing :off|low|medium|high counts as the level.
export function parseChoice(text: string): { providerName: string; model: string; level: Level | null } {
  if (typeof text !== "string") throw new ModelError("bad_request", "a choice is written provider/model or provider/model:level");
  const slash = text.indexOf("/");
  const providerName = text.slice(0, slash);
  if (slash < 0 || !NAME.test(providerName)) throw new ModelError("bad_request", "a choice is written provider/model or provider/model:level");
  let model = text.slice(slash + 1);
  let level: Level | null = null;
  const colon = model.lastIndexOf(":");
  if (colon >= 0 && isLevel(model.slice(colon + 1))) {
    level = model.slice(colon + 1) as Level;
    model = model.slice(0, colon);
  }
  return { providerName, model: checkedModel(model), level };
}

export function formatChoice(choice: { providerName: string; model: string; level: Level | null }): string {
  return `${choice.providerName}/${choice.model}${choice.level === null ? "" : `:${choice.level}`}`;
}

// provider/model[:level] as a choice, the provider being one of the instance's by name: what the admin
// types when setting a default.
export function choiceFromText(db: Database, text: string): ModelChoice {
  const { providerName, model, level } = parseChoice(text);
  const provider = instanceProviders(db).find((p) => p.name === providerName);
  if (provider === undefined) throw new ModelError("bad_request", `no provider named ${providerName}`);
  return { providerId: provider.id, model, level };
}

// The model need not be in the provider's lists: they can be empty (a provider that lists nothing) or old.
function write(db: Database, owner: string, slot: string, choice: ModelChoice | null): void {
  if (choice === null) {
    db.query("DELETE FROM model_roles WHERE owner = ? AND role = ?").run(owner, slot);
    return;
  }
  db.query(
    `INSERT INTO model_roles (owner, role, provider_id, model, level) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (owner, role) DO UPDATE SET provider_id = excluded.provider_id, model = excluded.model, level = excluded.level`,
  ).run(owner, slot, choice.providerId, choice.model, choice.level);
}

// A provider that is not the person's to use is "forbidden", whether it belongs to someone else or does
// not exist: the answer never says whether another person's key is there.
export function setChoice(db: Database, person: string, slot: Slot, choice: ModelChoice | null): void {
  checkedPerson(person);
  checkedSlot(slot);
  const checked = choice === null ? null : checkedChoice(choice);
  if (checked !== null && !providersFor(db, person).some((p) => p.id === checked.providerId)) {
    throw new ModelError("forbidden", "that provider is not yours to use");
  }
  write(db, person, slot, checked);
}

export function setDefaultChoice(db: Database, role: RoleName, choice: ModelChoice | null): void {
  if (!ROLES.includes(role)) throw new ModelError("bad_request", `a default role is one of ${ROLES.join(", ")}`);
  const checked = choice === null ? null : checkedChoice(choice);
  if (checked !== null && !instanceProviders(db).some((p) => p.id === checked.providerId)) {
    throw new ModelError("forbidden", "a default can only use the instance's providers");
  }
  write(db, ADMIN, role, checked);
}

// The stored choice for one owner and slot, when its provider is one the person may use. A row naming
// anything else is ignored, not trusted, however it got there.
function stored(db: Database, owner: string, slot: Slot, usable: Provider[]): { choice: ModelChoice; provider: Provider } | null {
  const row = db.query("SELECT provider_id, model, level FROM model_roles WHERE owner = ? AND role = ?").get(owner, slot) as ChoiceRow | null;
  const provider = row === null ? undefined : usable.find((p) => p.id === row.provider_id);
  if (row === null || provider === undefined) return null;
  return { choice: { providerId: row.provider_id, model: row.model, level: row.level }, provider };
}

export function resolve(db: Database, person: string, slot: Slot): Resolved {
  checkedPerson(person);
  checkedSlot(slot);
  const usable = providersFor(db, person);
  const instance = usable.filter((p) => p.owner === null); // what an admin row may name
  const own = { owner: person, from: "you", among: usable } as const;
  const theirs = { owner: ADMIN, from: "admin", among: instance } as const;
  const steps: { owner: string; role: Slot; from: Resolved["from"]; among: Provider[] }[] =
    slot === "current"
      ? [{ ...own, role: "current" }, { ...own, role: "default", from: "your-default" }, { ...theirs, role: "default", from: "admin-default" }]
      : [
          { ...own, role: slot },
          { ...theirs, role: slot },
          { ...own, role: "default", from: "your-default" },
          { ...theirs, role: "default", from: "admin-default" },
        ];
  for (const step of steps) {
    const found = stored(db, step.owner, step.role, step.among);
    if (found !== null) return { ...found, from: step.from };
  }
  throw new ModelError("no_model", "no model is set for this: choose one in your settings, or ask the admin to set a default");
}

const tryResolve = (db: Database, person: string, slot: Slot): Resolved | null => {
  try {
    return resolve(db, person, slot);
  } catch (err) {
    if (err instanceof ModelError && err.code === "no_model") return null;
    throw err;
  }
};

// Every slot with what the person set themselves and what it comes to once the fallbacks are applied.
export function roleView(db: Database, person: string): { slot: Slot; own: ModelChoice | null; resolved: Resolved | null }[] {
  checkedPerson(person);
  const usable = providersFor(db, person);
  return slotsOf().map((slot) => ({
    slot,
    own: stored(db, person, slot, usable)?.choice ?? null,
    resolved: tryResolve(db, person, slot),
  }));
}

export function defaultsView(db: Database): { role: RoleName; choice: ModelChoice | null; provider: Provider | null }[] {
  const instance = instanceProviders(db);
  return ROLES.map((role) => {
    const found = stored(db, ADMIN, role, instance);
    return { role, choice: found?.choice ?? null, provider: found?.provider ?? null };
  });
}
