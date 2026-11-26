// Domain rule: the db capability's access rules (docs/page-api.md, "db"). Parses the
// rules a page declares at publish, and decides whether a viewer at a db level may read or write a
// path. Paths use the store's segment grammar (./paths). Which version's rules are in force is
// ./index.ts's (it reads versions); this module reads nothing.
//
// This module and ../capabilities import each other: capabilities validates `db.rules` with
// parseRules, and a refused rule is its CapabilityError. Both sides use the other only inside
// function bodies, so the cycle is safe to load.
import type { Level } from "../access";
import { CapabilityError } from "../capabilities";
import { isObject } from "../values";
import { pathShapeProblem } from "./paths";

export const DB_LEVELS = ["view", "interact", "admin", "owner"] as const; // lowest first
export type DbLevel = (typeof DB_LEVELS)[number];
export type RuleLevel = DbLevel | "self";
export type Rule = { path: string; segments: string[]; read?: RuleLevel; write?: RuleLevel };
export type Access = { read: boolean; write: boolean };

const SELF = "{self}";
export const MAX_RULES = 64;
// The order of the levels. `self` ranks above `owner` and no viewer ever acts at it, so a rule that
// needs it admits no viewer at all; a viewer reaches their own subtree through its {self} rule (requirement()).
const RANK: Record<RuleLevel, number> = { view: 1, interact: 2, admin: 3, owner: 4, self: 5 };
const ROOT_DEFAULT = { read: "view", write: "interact" } as const satisfies Required<Pick<Rule, "read" | "write">>;
// Each viewer's own data/users/<id>/ subtree is private unless a page declares otherwise.
const USERS_SELF: Rule = { path: "data/users/{self}", segments: ["data", "users", SELF] };
const NONE: Access = { read: false, write: false };

// Folio sharing levels to db levels: a Commenter reads like a Viewer.
export function dbLevel(level: Level): DbLevel {
  return level === "comment" ? "view" : level;
}

// ---- parsing (at publish) ----

const isLevel = (value: unknown): value is RuleLevel => typeof value === "string" && Object.hasOwn(RANK, value);

function refuse(message: string): never {
  throw new CapabilityError(`capabilities.db.rules ${message}`);
}

// The message for the first rule a rule path breaks, or null. "" is the root; `{self}` may only be
// last, and not alone (a root {self} would put every top-level path in someone's subtree). The rest is
// the store's own path grammar, checked on the whole path with `{self}` swapped for a valid segment.
function rulePathProblem(path: string): string | null {
  if (path === "") return null;
  if (path === SELF) return "{self} may not be the whole path";
  const segments = path.split("/");
  const at = segments.indexOf(SELF);
  if (at !== -1 && at !== segments.length - 1) return "{self} may only be the last segment";
  return pathShapeProblem(segments.map((s) => (s === SELF ? "x" : s)).join("/"));
}

const isSelfRule = (rule: Rule): boolean => rule.segments.at(-1) === SELF;
const prefixOf = (rule: Rule): string => rule.segments.slice(0, -1).join("/");
// Whether `segments` starts with a {self} rule's prefix (its path up to the {self}).
const startsWithPrefix = (rule: Rule, segments: readonly string[]): boolean => rule.segments.slice(0, -1).every((s, i) => s === segments[i]);

function parseRule(raw: unknown, i: number): Rule {
  const where = `[${i}]`;
  if (!isObject(raw)) refuse(`${where} must be an object`);
  for (const key of Object.keys(raw)) {
    if (key !== "path" && key !== "read" && key !== "write") refuse(`${where} has unknown key ${JSON.stringify(key)}`);
  }
  const { path, read, write } = raw;
  if (typeof path !== "string") refuse(`${where}.path must be a string`);
  const problem = rulePathProblem(path);
  if (problem !== null) refuse(`${where}.path ${JSON.stringify(path)}: ${problem}`);
  for (const [key, value] of [["read", read], ["write", write]] as const) {
    if (value !== undefined && !isLevel(value)) refuse(`${where}.${key} must be one of view, interact, admin, owner, self`);
  }
  const rule: Rule = { path, segments: path === "" ? [] : path.split("/") };
  if (read !== undefined) rule.read = read as RuleLevel;
  if (write !== undefined) rule.write = write as RuleLevel;
  if (rule.read !== undefined && rule.write !== undefined && RANK[rule.write] < RANK[rule.read]) {
    refuse(`${where} (${JSON.stringify(path)}): write may not be below read`);
  }
  if (rule.read === "self" && rule.write !== "self") refuse(`${where} (${JSON.stringify(path)}): read "self" needs write "self"`);
  return rule;
}

export function parseRules(raw: unknown[]): Rule[] {
  if (!Array.isArray(raw)) refuse("must be an array");
  if (raw.length > MAX_RULES) refuse(`has ${raw.length} rules; the limit is ${MAX_RULES}`);
  const rules = raw.map(parseRule);
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.path)) refuse(`declare path ${JSON.stringify(rule.path)} more than once`);
    seen.add(rule.path);
  }
  // A {self} rule's id position must stay free: no {self} rule may sit below another's prefix, where a
  // literal would stand in the id slot (the implicit data/users/{self} counts). The one exception is
  // data/users/{self} itself beside data/{self}, the one nesting Folio allows; after this check
  // requirement()'s walk meets nested prefixes only in that case.
  const selfRules = withImplicit(rules).filter(isSelfRule);
  for (const rule of rules.filter(isSelfRule)) {
    if (rule.path === USERS_SELF.path) continue;
    const inside = selfRules.some((o) => o !== rule && o.segments.length < rule.segments.length && startsWithPrefix(o, rule.segments));
    if (inside) refuse(`${JSON.stringify(rule.path)}: a {self} rule may not sit inside another {self} rule's subtree`);
  }
  // A level of `self` is allowed on one kind of rule only: one whose path is a declared {self} rule's path
  // minus its last segment. So never the root, nor data/users unless data/users/{self} is declared. Every
  // such prefix rule, the implicit data/users/{self}'s included, sets both levels.
  const declaredPrefixes = new Set(rules.filter(isSelfRule).map(prefixOf));
  const allPrefixes = new Set(withImplicit(rules).filter(isSelfRule).map(prefixOf));
  for (const rule of rules) {
    const label = JSON.stringify(rule.path);
    if ((rule.read === "self" || rule.write === "self") && (rule.path === "" || !declaredPrefixes.has(rule.path))) {
      refuse(`${label}: "self" may be set only on a rule whose path is a declared {self} rule's path minus "/{self}", and not on the root`);
    }
    if (allPrefixes.has(rule.path) && (rule.read === undefined || rule.write === undefined)) {
      refuse(`${label} is the prefix of a {self} rule, so it must set both read and write`);
    }
  }
  return rules;
}

// ---- deciding (per call) ----

function withImplicit(rules: Rule[]): Rule[] {
  return rules.some((r) => r.path === USERS_SELF.path) ? rules : [...rules, USERS_SELF];
}

// True when the rule's path is a prefix of `segments`; a {self} segment matches only the viewer's id.
function covers(rule: Rule, segments: string[], viewerId: string | null): boolean {
  if (rule.segments.length > segments.length) return false;
  return rule.segments.every((s, i) => (s === SELF ? viewerId !== null && segments[i] === viewerId : s === segments[i]));
}

// Shallow to deep. At equal depth (only when a viewer's id equals a literal segment beside a {self}
// rule) the literal rule comes last, so a path a page names outright keeps the levels it was given.
function depthOrder(a: Rule, b: Rule): number {
  return a.segments.length - b.segments.length || Number(isSelfRule(b)) - Number(isSelfRule(a));
}

type Need = { read: RuleLevel; write: RuleLevel };

// The levels at `segments`: the root default, then each covering rule from shallow to deep overriding
// the levels it sets. Writing implies reading, so write is raised to read.
function effective(rules: Rule[], segments: string[], viewerId: string | null): Need {
  const need: Need = { ...ROOT_DEFAULT };
  for (const rule of rules.filter((r) => covers(r, segments, viewerId)).sort(depthOrder)) {
    if (rule.read !== undefined) need.read = rule.read;
    if (rule.write !== undefined) need.write = rule.write;
  }
  if (RANK[need.write] < RANK[need.read]) need.write = need.read;
  return need;
}

const lower = (a: RuleLevel, b: RuleLevel): RuleLevel => (RANK[a] <= RANK[b] ? a : b);
const lowerOf = (a: Need, b: Need): Need => ({ read: lower(a.read, b.read), write: lower(a.write, b.write) });

// What `segments` requires, or null when it is invisible. parseRules allows nesting only as data/{self}
// with data/users/{self} (declared or implicit), so the walk crosses at most those two prefixes; it
// is written for any depth all the same. Walks the {self} prefixes the path crosses,
// shallow to deep. The first one whose next segment is not the viewer's id is someone else's subtree:
// only a rule declared at that prefix applies there (it may reach into deeper {self} subtrees), and
// with none the path is invisible, except that the viewer's own subtree stays reachable (the rescue,
// with or without a rule at the sibling prefix). A path in the viewer's own subtree under the deepest
// {self} rule needs, per action, the lower of two levels: the one all the rules set and the one they set
// with that {self} rule left out. When the walk stopped at a sibling prefix, the lower of that and its rule.
function requirement(rules: Rule[], segments: string[], viewerId: string | null): Need | null {
  const crossed = rules
    .filter((r) => isSelfRule(r) && segments.length >= r.segments.length && startsWithPrefix(r, segments))
    .sort((a, b) => a.segments.length - b.segments.length);
  if (crossed.length === 0) return effective(rules, segments, viewerId);
  const ownsAt = (rule: Rule): boolean => viewerId !== null && segments[rule.segments.length - 1] === viewerId;
  const deepest = crossed.at(-1)!;
  const own = ownsAt(deepest)
    ? lowerOf(effective(rules, segments, viewerId), effective(rules.filter((r) => r !== deepest), segments, viewerId))
    : null;
  const sibling = crossed.find((r) => !ownsAt(r));
  if (sibling === undefined) return own;
  if (!rules.some((r) => r.path === prefixOf(sibling))) return own;
  const opened = effective(rules, sibling.segments.slice(0, -1), viewerId);
  return own === null ? opened : lowerOf(opened, own);
}

// May a viewer (null: no id, so no subtree of their own) at `level` read and write `path`? `path` is a
// document or collection path, or "" for the root; one that breaks the grammar gets neither.
export function access(rules: Rule[], path: string, viewerId: string | null, level: DbLevel): Access {
  if (path !== "" && pathShapeProblem(path) !== null) return NONE;
  const need = requirement(withImplicit(rules), path === "" ? [] : path.split("/"), viewerId);
  if (need === null) return NONE;
  return { read: RANK[level] >= RANK[need.read], write: RANK[level] >= RANK[need.write] };
}

// Is `level` enough to write at the root itself, where only the root rule (or the default) applies?
// This is `user.can("data.write")`.
export function canWriteRoot(rules: Rule[], level: DbLevel): boolean {
  return access(rules, "", null, level).write;
}
