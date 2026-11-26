// Domain: the people an artifact's pages can name. Owns the `people` table (who the gateway has
// shown us), the per-artifact viewer ids, the colours, and who resolves for whom. Plain values in and
// out; the `user` capability (src/bridge/dispatch.ts) only maps a call onto these.
import type { Database } from "bun:sqlite";
import { createHash, createHmac } from "node:crypto";
import type { Config } from "../config";
import { ACTION_LEVELS, actingUser, atLeast, levelFor, listGrants, ownerOf } from "./access";
import { getVersion, type Capabilities } from "./artifacts";
import { configOf } from "./capabilities";
import { COLORS, NEUTRAL_COLOR } from "./colors";
import type { Viewer } from "./identity";

export type Scope = "profile" | "email";
// What the page declared: null when `user` is not declared at all, else the scopes it asked for.
export type Scopes = readonly Scope[] | null;

// The shapes a page reads are the page API's (runtime/types/user.d.ts), so they have one home.
type Profile = FolioProfile;
type Me = FolioViewer;

const MAX_NAME = 200;
const MAX_EMAIL = 320;
const SEARCH_HITS = 8; // a typeahead's worth

// Picked by the id, so a person keeps one colour across sessions.
export function colorFor(id: string): string {
  return COLORS[createHash("sha256").update(id).digest()[0]! % COLORS.length]!;
}

// Opaque, stable per (artifact, person), and unguessable without the server secret: ids from two
// artifacts never match, so a page cannot follow a person from one artifact to another.
export function viewerId(cfg: Pick<Config, "idSecret">, artifactId: string, userName: string): string {
  return createHmac("sha256", cfg.idSecret).update(`folio-user-id.v1.${artifactId}\0${userName}`).digest("base64url").slice(0, 22);
}

// The viewer's own id on the artifact: an agent has the id of the user it acts for.
export function viewerIdOf(cfg: Pick<Config, "idSecret">, artifactId: string, viewer: Viewer): string {
  return viewerId(cfg, artifactId, actingUser(viewer));
}

// The `user` declaration's scopes, or null when the version does not declare `user`.
function scopesOf(caps: Capabilities | null): Scopes {
  const config = configOf(caps, "user");
  if (config === null) return null;
  const scopes = Array.isArray(config.scopes) ? config.scopes : [];
  return scopes.filter((s): s is Scope => s === "profile" || s === "email");
}

// The scopes in force on the artifact: the current version's, whichever version the view shows. Any
// viewer may open an older version, so a scope (or the whole declaration) the owner dropped must not
// come back there.
export function scopesFor(db: Database, artifactId: string): Scopes {
  return scopesOf(getVersion(db, artifactId)?.capabilities ?? null);
}

const clean = (value: string | null, max: number): string | null => {
  const text = value?.trim() ?? "";
  return text === "" ? null : text.slice(0, max);
};

export type Person = { name: string; displayName: string; email: string | null; groups: string[] };

export function getPerson(db: Database, name: string): Person | null {
  const row = db.query("SELECT display_name, email, groups FROM people WHERE name = ?").get(name) as
    { display_name: string; email: string | null; groups: string } | null;
  return row ? { name, displayName: row.display_name, email: row.email, groups: JSON.parse(row.groups) as string[] } : null;
}

// The one write of a `people` row. Written only when something changed.
function writePerson(db: Database, known: Person | null, name: string, displayName: string, email: string | null, groups: string[]): void {
  if (known && known.displayName === displayName && known.email === email && JSON.stringify(known.groups) === JSON.stringify(groups)) return;
  db.query(
    `INSERT INTO people (name, display_name, email, groups, seen_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET display_name = excluded.display_name, email = excluded.email,
       groups = excluded.groups, seen_at = excluded.seen_at`,
  ).run(name, displayName, email, JSON.stringify(groups), new Date().toISOString());
}

// Remember what the gateway says about a signed-in person (its Remote-Name, Remote-Email and
// Remote-Groups), so a page can show a name and a group grant can reach them. Called for gateway
// requests only: a bearer token carries no such claim. A request without a name or email says nothing
// new and keeps what is known; groups are taken as sent. The row is written only when something changed.
export function recordPerson(db: Database, name: string, displayName: string | null, email: string | null, groups: string[]): void {
  const known = getPerson(db, name);
  writePerson(db, known, name, clean(displayName, MAX_NAME) ?? known?.displayName ?? name, clean(email, MAX_EMAIL) ?? known?.email ?? null, groups);
}

// Set exactly the fields given, leaving the rest as they are (an email of null clears it). For the
// owner of a person's details when they are not the gateway: the built-in accounts.
export function setPerson(db: Database, name: string, fields: { displayName?: string; email?: string | null; groups?: string[] }): void {
  const known = getPerson(db, name);
  writePerson(
    db, known, name,
    fields.displayName === undefined ? known?.displayName ?? name : clean(fields.displayName, MAX_NAME) ?? name,
    fields.email === undefined ? known?.email ?? null : clean(fields.email, MAX_EMAIL),
    fields.groups ?? known?.groups ?? [],
  );
}

// Everyone who can open the artifact and whom Folio knows by name: the owner, each user it is shared
// with, and any recorded person the sharing reaches by user, group or `everyone` grant (a person's
// groups are the ones their last visit brought). The viewer counts by their own request.
function peopleWithAccess(db: Database, viewer: Viewer, artifactId: string): Person[] {
  const self = actingUser(viewer);
  const recorded = new Map<string, Person>();
  for (const r of db.query("SELECT name, display_name, email, groups FROM people").all() as
    { name: string; display_name: string; email: string | null; groups: string }[]) {
    recorded.set(r.name, { name: r.name, displayName: r.display_name, email: r.email, groups: JSON.parse(r.groups) as string[] });
  }
  const names = new Set<string>(recorded.keys());
  for (const { principal } of listGrants(db, artifactId)) if (principal.startsWith("user:")) names.add(principal.slice("user:".length));
  const owner = ownerOf(db, artifactId);
  if (owner !== null) names.add(owner);
  names.add(self);
  const out: Person[] = [];
  for (const name of names) {
    const person = recorded.get(name) ?? { name, displayName: name, email: null, groups: [] };
    const asViewer: Viewer = name === self ? viewer : { kind: "user", name, groups: person.groups };
    if (levelFor(db, asViewer, artifactId) !== null) out.push(person);
  }
  return out;
}

function unresolved(id: string, isMe = false): Profile {
  return { id, name: "", avatarUrl: "", color: colorFor(id), email: null, isMe, guest: false, roles: null };
}

function profileOf(cfg: Config, artifactId: string, person: Person, scopes: readonly Scope[], myId: string | null): Profile {
  const id = viewerId(cfg, artifactId, person.name);
  return {
    id, name: scopes.includes("profile") ? person.displayName : "", avatarUrl: "", color: colorFor(id),
    email: scopes.includes("email") ? person.email : null, isMe: id === myId, guest: false, roles: null,
  };
}

// The viewer, in the shape of `user.me()` (runtime/types/user.d.ts). Level facts hold with no declaration at all.
// canEdit is `user.can("files.write")` (publishing the page's own files and versions), the same
// level the versions route holds a publish to.
export function meFor(db: Database, cfg: Config, viewer: Viewer, artifactId: string, scopes: Scopes): Me {
  const level = levelFor(db, viewer, artifactId);
  const facts = { isOwner: level === "owner", canEdit: atLeast(level, ACTION_LEVELS["files.write"]) };
  if (scopes === null) return { id: null, name: "", avatarUrl: "", color: NEUTRAL_COLOR, email: null, ...facts };
  const self = actingUser(viewer);
  const id = viewerIdOf(cfg, artifactId, viewer);
  const known = db.query("SELECT display_name, email FROM people WHERE name = ?").get(self) as { display_name: string; email: string | null } | null;
  const profile = profileOf(cfg, artifactId, { name: self, displayName: known?.display_name ?? self, email: known?.email ?? null, groups: [] }, scopes, id);
  return { id, name: profile.name, avatarUrl: "", color: profile.color, email: profile.email, ...facts };
}

// Every id passed gets an entry; one that is not a person with access to this artifact (or any id,
// without the `profile` scope) comes back unresolved. A page that did not declare `user` has no
// identity of its own, so nothing is `isMe` there.
export function profilesFor(
  db: Database, cfg: Config, viewer: Viewer, artifactId: string, ids: string[], scopes: Scopes,
): Record<string, Profile> {
  const myId = scopes === null ? null : viewerIdOf(cfg, artifactId, viewer);
  const known = new Map<string, Profile>();
  if (scopes?.includes("profile")) {
    for (const person of peopleWithAccess(db, viewer, artifactId)) {
      const profile = profileOf(cfg, artifactId, person, scopes, myId);
      known.set(profile.id, profile);
    }
  }
  const out: Record<string, Profile> = {};
  for (const id of ids) out[id] = known.get(id) ?? unresolved(id, id === myId);
  return out;
}

// A typeahead over the people with access: a case-insensitive substring of the display name, names
// that start with the query first. Needs the `profile` scope; "" lists them (up to the typeahead's size).
export function searchPeople(
  db: Database, cfg: Config, viewer: Viewer, artifactId: string, query: string, scopes: Scopes,
): Profile[] {
  if (!scopes?.includes("profile")) return [];
  const myId = viewerIdOf(cfg, artifactId, viewer);
  const q = query.toLowerCase();
  const hits = peopleWithAccess(db, viewer, artifactId)
    .filter((p) => p.displayName !== "" && p.displayName.toLowerCase().includes(q))
    .sort((a, b) => {
      const [as, bs] = [a.displayName.toLowerCase().startsWith(q), b.displayName.toLowerCase().startsWith(q)];
      return as === bs ? a.displayName.localeCompare(b.displayName) || a.name.localeCompare(b.name) : as ? -1 : 1;
    });
  return hits.slice(0, SEARCH_HITS).map((p) => profileOf(cfg, artifactId, p, scopes, myId));
}
