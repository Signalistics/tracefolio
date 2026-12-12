// Domain rule: what a person is shown of the models settings. Their own keys in full (the last four
// characters at most, never the key); the instance's providers in full to an admin, and to anyone else
// only what choosing a model needs, never the address or the key's end; and wherever a role or a
// default names its provider, only the provider's id, name and remote mark.
import type { Database } from "bun:sqlite";
import { API_STYLES, CATALOG } from "./catalog";
import { PROVIDER_NAME_RULE, providersFor, type Provider } from "./providers";
import { defaultProviders, defaultsView, LEVELS, roleView } from "./roles";
import { dictationSettingsView } from "../dictation";
import { ttsSettingsView } from "../tts";

type Brief = Pick<Provider, "id" | "name" | "remote">;
type ToPick = Brief & Pick<Provider, "pickable">;

const brief = (p: Provider): Brief => ({ id: p.id, name: p.name, remote: p.remote });
const toPick = (p: Provider): ToPick => ({ ...brief(p), pickable: p.pickable });

// An instance provider as a person who is not an admin sees it.
const shared = (p: Provider) => ({ id: p.id, owner: null, name: p.name, pickable: p.pickable, remote: p.remote });

export function rolesShown(db: Database, person: string) {
  return roleView(db, person).map((r) => ({
    ...r,
    resolved: r.resolved === null ? null : { choice: r.resolved.choice, from: r.resolved.from, provider: brief(r.resolved.provider) },
  }));
}

export function defaultsShown(db: Database) {
  return defaultsView(db).map((d) => ({ ...d, provider: d.provider === null ? null : brief(d.provider) }));
}

// Everything the Models page and the picker read, for this person. `admin` is the caller's answer to
// whether they are one. The levels, API styles, what a provider name may contain and (for an admin) the
// providers a default may name come with it, so a page offers only what the domain accepts.
export function modelsView(db: Database, person: string, admin: boolean) {
  const providers = providersFor(db, person).map((p) => (admin || p.owner !== null ? p : shared(p)));
  return {
    admin, catalog: CATALOG, levels: LEVELS, apiStyles: API_STYLES, providerNameRule: PROVIDER_NAME_RULE, providers, roles: rolesShown(db, person),
    tts: ttsSettingsView(db, person, admin),
    dictation: dictationSettingsView(db, person, admin),
    ...(admin ? { defaults: defaultsShown(db), defaultProviders: defaultProviders(db).map(toPick) } : {}),
  };
}
