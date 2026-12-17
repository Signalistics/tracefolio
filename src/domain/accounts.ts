// Domain rule: built-in sign-in accounts. Owns the `accounts` table (the sign-in facts: password,
// role, disabled), the one-time links (setup, invite, reset) and the sign-in itself (the throttle,
// the password check, then a session from signins.ts). A person's display name, email and
// groups stay in `people`, written through people.ts. Accounts are disabled, never deleted, so a name
// is never reused; creating one for a name that already owns data needs an explicit adopt.
import type { Database } from "bun:sqlite";
import type { AuthMode, Config } from "../config";
import { actingUser, countCollectionsOwnedBy, countGrantsToUser } from "./access";
import { countOwnedBy } from "./artifacts";
import { emitPersonChange } from "./changes";
import type { Viewer } from "./identity";
import { getPerson, setPerson } from "./people";
import { randomToken, sha256Hex } from "./secrets";
import { endSessionsOf, startSession } from "./signins";
import { signinKeys, type Throttle } from "./throttle";
import { NAME, countTokensActingFor } from "./tokens";
import { noticeFor, type UpdateNotice } from "./updates";

export type Role = "admin" | "member";
export const ROLES: readonly Role[] = ["admin", "member"];
export type Account = {
  name: string; displayName: string; email: string | null; role: Role; groups: string[];
  disabled: boolean; hasPassword: boolean;
};
export type LinkKind = "setup" | "invite" | "reset";
export type NewAccount = { name: string; displayName?: string; email?: string | null; role: Role; adopt?: boolean };

export type AccountErrorCode =
  | "invalid_name" | "taken" | "weak_password" | "wrong_password" | "throttled" | "not_found" | "last_admin" | "owns_data"
  | "link_invalid" | "needs_person";

export class AccountError extends Error {
  constructor(readonly code: AccountErrorCode, message: string) {
    super(message);
    this.name = "AccountError";
  }
}

const MIN_PASSWORD = 10;
const MAX_PASSWORD = 1024;
const LINK_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

type Row = { name: string; password_hash: string | null; role: Role; disabled: number; created_at: string };

// Only ASCII letters are folded: toLowerCase would also turn U+212A (Kelvin sign) into "k", so a
// name that is not plain ASCII must fail the name rule rather than become someone else's name.
const lower = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

// The stored form of a name, or null when it is not a valid name. No trimming: a name with a stray
// space is refused, not quietly corrected.
function normalize(name: string): string | null {
  const stored = lower(name);
  return NAME.test(stored) ? stored : null;
}

function rowOf(db: Database, name: string): Row | null {
  return db.query("SELECT name, password_hash, role, disabled, created_at FROM accounts WHERE name = ?").get(name) as Row | null;
}

function assemble(db: Database, row: Row): Account {
  const person = getPerson(db, row.name);
  return {
    name: row.name, displayName: person?.displayName ?? row.name, email: person?.email ?? null, role: row.role,
    groups: person?.groups ?? [], disabled: row.disabled === 1, hasPassword: row.password_hash !== null,
  };
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

// What the name already owns, as a sentence part list; empty when it owns nothing. Read through the
// modules that own artifacts, grants and tokens.
function ownedBy(db: Database, name: string): string[] {
  const owned: [number, string][] = [
    [countOwnedBy(db, name), "artifact"],
    [countCollectionsOwnedBy(db, name), "collection"],
    [countGrantsToUser(db, name), "grant"],
    [countTokensActingFor(db, name), "agent token"],
  ];
  return owned.filter(([n]) => n > 0).map(([n, noun]) => plural(n, noun));
}

export function getAccount(db: Database, name: string): Account | null {
  const stored = normalize(name);
  const row = stored === null ? null : rowOf(db, stored);
  return row ? assemble(db, row) : null;
}

export function listAccounts(db: Database): Account[] {
  return (db.query("SELECT name, password_hash, role, disabled, created_at FROM accounts ORDER BY name").all() as Row[]).map((r) => assemble(db, r));
}

// True when a sign-in can be made by an administrator: at least one enabled admin exists.
export function anyAdmin(db: Database): boolean {
  return db.query("SELECT 1 FROM accounts WHERE role = 'admin' AND disabled = 0 LIMIT 1").get() !== null;
}

// Managing an account (its password, sessions and agent tokens) and managing people needs the person
// themself: a signed-in user (a session cookie, or the gateway's word), never an agent. An agent has
// its user's rights over artifacts, but a leaked agent token must not make more tokens, change the
// password, end sessions or hand out reset links. Reading who the viewer is (accountView) stays open.
export function requirePerson(viewer: Viewer): void {
  if (viewer.kind !== "user") throw new AccountError("needs_person", "this needs you signed in yourself, not an agent token");
}

// The settings that decide who is an admin.
export type AdminConfig = Pick<Config, "auth" | "gatewayAdmins">;

// Whether the viewer is an admin: with built-in accounts, an enabled account with the admin role;
// behind a gateway, where nobody has a role, a name in FOLIO_ADMINS (an account's role means nothing
// there). An agent counts as the user it acts for (its user's role is shown on the account page), but
// the admin routes take a person first (requirePerson).
export function isAdmin(db: Database, viewer: Viewer, cfg: AdminConfig): boolean {
  const name = actingUser(viewer);
  if (cfg.auth === "gateway") return cfg.gatewayAdmins.includes(name);
  const row = rowOf(db, name);
  return row !== null && row.role === "admin" && row.disabled === 0;
}

// Whether the viewer may manage people (the People page and its routes): only with built-in accounts,
// only the person themself (never an agent, see requirePerson), and only an enabled admin.
export function canManagePeople(db: Database, viewer: Viewer, cfg: AdminConfig): boolean {
  return cfg.auth === "builtin" && viewer.kind === "user" && isAdmin(db, viewer, cfg);
}

export type AccountView = {
  name: string; displayName: string; email: string | null; role: Role | null; mode: AuthMode; canManagePeople: boolean;
  isAdmin: boolean; updateNotice: UpdateNotice | null;
};

// Who the viewer is, for the account page and the gallery's header: an agent is shown as the user it
// acts for. Behind a gateway nobody has a role (no one manages people there), so role is null, but
// FOLIO_ADMINS may still make them an admin. canManagePeople and updateNotice are decided here, so a
// page shows the People link and the update notice from them and decides nothing. The notice is for
// the admin themself, never their agent (agents do not manage updates).
export function accountView(db: Database, viewer: Viewer, cfg: AdminConfig): AccountView {
  const name = actingUser(viewer);
  const person = getPerson(db, name);
  const admin = isAdmin(db, viewer, cfg);
  return {
    name, displayName: person?.displayName ?? name, email: person?.email ?? null,
    role: cfg.auth === "builtin" ? (admin ? "admin" : "member") : null, mode: cfg.auth,
    canManagePeople: canManagePeople(db, viewer, cfg),
    isAdmin: admin,
    updateNotice: admin && viewer.kind === "user" ? noticeFor(db, name) : null,
  };
}

// Who a share or a transfer may name, for the instance's sign-in mode. Either way the name must be
// in its stored form (NAME: lower case): getAccount folds case, so "Bob" would otherwise find bob
// while the caller went on to write "Bob", a name no one can sign in as. Behind a gateway, any such
// name: people arrive from the gateway, so they may be named before their first visit. With built-in
// accounts, only a name that has an account, so a typo never waits for whoever takes the name later.
export function personExists(db: Database, auth: AuthMode): (name: string) => boolean {
  return auth === "gateway" ? (name) => NAME.test(name) : (name) => NAME.test(name) && getAccount(db, name) !== null;
}

// True when the user has an account and it is disabled. A user with no account at all is a
// gateway-mode person, which this does not refuse.
export function isDisabled(db: Database, name: string): boolean {
  return (db.query("SELECT disabled FROM accounts WHERE name = ?").get(name) as { disabled: number } | null)?.disabled === 1;
}

// A name that already owns artifacts, grants or agent tokens is refused unless `adopt` says the
// caller means to take them over: the account would otherwise inherit someone else's data by name.
export function createAccount(db: Database, a: NewAccount): Account {
  const name = normalize(a.name);
  if (name === null) throw new AccountError("invalid_name", `a user name must match ${NAME.source}, got ${JSON.stringify(a.name)}`);
  db.transaction(() => {
    if (rowOf(db, name)) throw new AccountError("taken", `an account named "${name}" already exists`);
    const owned = ownedBy(db, name);
    if (owned.length > 0 && a.adopt !== true) {
      throw new AccountError(
        "owns_data",
        `"${name}" already owns ${owned.join(", ")}; to take them over, add the account on the server with: folio-admin user add ${name} --adopt`,
      );
    }
    db.query("INSERT INTO accounts (name, password_hash, role, disabled, created_at) VALUES (?, NULL, ?, 0, ?)").run(name, a.role, new Date().toISOString());
    // Only what was given, so an adopted gateway person keeps the display name they have.
    setPerson(db, name, { displayName: a.displayName, email: a.email });
  }).immediate();
  return getAccount(db, name)!;
}

// The one password length rule, in characters (code points). A code point is one or two UTF-16
// units, so a string longer than twice the maximum is out without counting it.
function passwordLengthOk(password: string): boolean {
  if (password.length > MAX_PASSWORD * 2) return false;
  const length = Array.from(password).length;
  return length >= MIN_PASSWORD && length <= MAX_PASSWORD;
}

// The password's hash, after the length rule: the slow part, kept apart from storing it so a caller
// can hash first and then store inside a transaction.
async function hashPassword(password: string): Promise<string> {
  if (!passwordLengthOk(password)) throw new AccountError("weak_password", `a password is ${MIN_PASSWORD} to ${MAX_PASSWORD} characters`);
  return Bun.password.hash(password, "argon2id");
}

// Stores a hash made by hashPassword. Ends the account's sign-in sessions but `keep` (the id of the
// session that made the change, which goes on).
function storePassword(db: Database, name: string, hash: string, keep?: string): void {
  const stored = normalize(name);
  if (stored === null || db.query("UPDATE accounts SET password_hash = ? WHERE name = ?").run(hash, stored).changes === 0) {
    throw new AccountError("not_found", `no account named ${JSON.stringify(name)}`);
  }
  endSessionsOf(db, stored, keep);
}

export async function setPassword(db: Database, name: string, password: string, keep?: string): Promise<void> {
  storePassword(db, name, await hashPassword(password), keep);
}


// Bun skips the argon2 work for an empty password, so what is verified is never empty.
const NO_ACCOUNT_GUESS = "no such account";
// Verified against this when there is no real hash to check, so an unknown, disabled or password-less
// name costs the same time as a wrong password. Made by warmPasswordCheck at server start, else on
// first use, never at import. A failed attempt is not kept, so the next check tries again rather than
// every unknown name failing differently from a known one.
let dummyHash: Promise<string> | null = null;
function dummy(): Promise<string> {
  dummyHash ??= Bun.password.hash(randomToken(), "argon2id").catch((err: unknown) => {
    dummyHash = null;
    throw err;
  });
  return dummyHash;
}

// Makes the dummy hash now, synchronously, so the server does not start until it exists (and does not
// start at all if it cannot be made). The server calls it at start.
export function warmPasswordCheck(): void {
  dummyHash = Promise.resolve(Bun.password.hashSync(randomToken(), "argon2id"));
}

// The account when the name and password are right and the account is enabled; null otherwise, with
// no way to tell from outside which of those it was.
export async function checkPassword(db: Database, name: string, password: string): Promise<Account | null> {
  const stored = normalize(name);
  const row = stored === null ? null : rowOf(db, stored);
  const usable = row !== null && row.disabled === 0 && row.password_hash !== null && passwordLengthOk(password);
  const matched = await Bun.password.verify(usable ? password : NO_ACCOUNT_GUESS, usable ? row.password_hash! : await dummy());
  return usable && matched ? assemble(db, row) : null;
}

export function updateAccount(
  db: Database, name: string,
  change: { role?: Role; disabled?: boolean; displayName?: string; email?: string | null; groups?: string[] },
): Account {
  const stored = normalize(name);
  for (const g of change.groups ?? []) {
    if (!NAME.test(g)) throw new AccountError("invalid_name", `a group name must match ${NAME.source}, got ${JSON.stringify(g)}`);
  }
  // Set inside the transaction, so not narrowed here.
  let turnedOff = null as string | null;
  let regrouped = null as string | null;
  db.transaction(() => {
    const row = stored === null ? null : rowOf(db, stored);
    if (row === null) throw new AccountError("not_found", `no account named ${JSON.stringify(name)}`);
    const role = change.role ?? row.role;
    const disabled = change.disabled === undefined ? row.disabled === 1 : change.disabled;
    const wasEnabledAdmin = row.role === "admin" && row.disabled === 0;
    if (wasEnabledAdmin && (role !== "admin" || disabled)) {
      const enabledAdmins = (db.query("SELECT count(*) AS n FROM accounts WHERE role = 'admin' AND disabled = 0").get() as { n: number }).n;
      if (enabledAdmins === 1) throw new AccountError("last_admin", `"${row.name}" is the last enabled admin`);
    }
    const groupsBefore = getPerson(db, row.name)?.groups ?? [];
    db.query("UPDATE accounts SET role = ?, disabled = ? WHERE name = ?").run(role, disabled ? 1 : 0, row.name);
    setPerson(db, row.name, { displayName: change.displayName, email: change.email, groups: change.groups });
    if (disabled && row.disabled === 0) turnedOff = row.name;
    if (change.groups !== undefined && JSON.stringify(change.groups) !== JSON.stringify(groupsBefore)) regrouped = row.name;
  }).immediate();
  // Once the disable is committed: its sessions end, and so does anything live it had open (its
  // agents' too). Until then identity.ts already refuses the account.
  if (turnedOff !== null) {
    endSessionsOf(db, turnedOff);
    emitPersonChange({ type: "disabled", name: turnedOff });
  }
  // Once new groups are committed, the person's open views re-ask what they may see.
  if (regrouped !== null) emitPersonChange({ type: "groups-changed", name: regrouped });
  return getAccount(db, name)!;
}

// ---- signing in ----

export type SignInResult = { cookie: string } | { refused: "throttled" | "bad_credentials" };

// The password check behind a sign-in, through the server's throttle: refused unasked ("throttled")
// while its name-and-address pair or its address is throttled; otherwise it waits its turn (at most a
// few checks run at once). The account when the password is right on an enabled account, else null.
// The attempt is counted as a failure before its check, so attempts already waiting see it; a success
// takes it back.
async function throttledCheck(
  db: Database, throttle: Throttle, attempt: { name: string; password: string; address: string }, now: Date,
): Promise<Account | "throttled" | null> {
  const { allowAttempt, recordFailure, clear, forgive, queueCheck } = throttle;
  const { pair, addr } = signinKeys(lower(attempt.name), attempt.address);
  const at = now.getTime();
  const allowed = () => allowAttempt(pair, at) && allowAttempt(addr, at);
  if (!allowed()) return "throttled";
  return queueCheck(async () => {
    if (!allowed()) return "throttled";
    recordFailure(pair, at);
    recordFailure(addr, at);
    const account = await checkPassword(db, attempt.name, attempt.password);
    if (account === null) return null;
    clear(pair);
    forgive(addr, at);
    return account;
  });
}

// A sign-in attempt: a right password, through the throttle, starts a session.
export async function signIn(
  db: Database, throttle: Throttle, attempt: { name: string; password: string; address: string; agent: string }, now: Date,
): Promise<SignInResult> {
  const account = await throttledCheck(db, throttle, attempt, now);
  if (account === "throttled") return { refused: "throttled" };
  if (account === null) return { refused: "bad_credentials" };
  return { cookie: startSession(db, account.name, now, { address: attempt.address, agent: attempt.agent }) };
}

// A person changing their own password: the current one must be right, checked through the same
// throttle as a sign-in (a wrong one counts as a failure; a throttled attempt checks nothing). Their
// other sessions end; `keep` (the session making the change) goes on.
export async function changePassword(
  db: Database, throttle: Throttle, change: { name: string; current: string; password: string; address: string; keep?: string }, now: Date,
): Promise<void> {
  const account = await throttledCheck(db, throttle, { name: change.name, password: change.current, address: change.address }, now);
  if (account === "throttled") throw new AccountError("throttled", "too many wrong passwords; try again later");
  if (account === null) throw new AccountError("wrong_password", "the current password is not right");
  await setPassword(db, account.name, change.password, change.keep);
}

// ---- one-time links ----

// Where a link's token is redeemed, on the app's origin. The token rides in the fragment, so the
// browser never sends it in a request line and it stays out of access logs.
export const WELCOME_PATH = "/welcome";
export const welcomeLink = (origin: string, token: string): string => `${origin}${WELCOME_PATH}#${token}`;

// Adds a person: their account, and the invite link that sets its password (the only time the link
// exists outside the caller's hands). One transaction, so a person is never added without a link.
export function invite(db: Database, a: NewAccount, origin: string, now: Date): { account: Account; link: string } {
  return db.transaction(() => {
    const account = createAccount(db, a);
    return { account, link: welcomeLink(origin, issueLink(db, "invite", account.name, now)) };
  }).immediate();
}

// Returns the raw token: this is the only time it exists outside the caller's hands. The setup link
// has no name; an invite or reset is for an existing account. A new link voids the older ones it
// replaces (a user's invite and reset links; earlier setup links), and expired links are cleared.
export function issueLink(db: Database, kind: LinkKind, name: string | null, now: Date): string {
  let stored: string | null = null;
  if (kind === "setup") {
    if (name !== null) throw new Error("the setup link is for no one in particular: name must be null");
  } else {
    if (name === null) throw new Error(`a ${kind} link needs the name of the account it is for`);
    stored = normalize(name);
    if (stored === null || rowOf(db, stored) === null) throw new AccountError("not_found", `no account named ${JSON.stringify(name)}`);
  }
  const token = randomToken();
  const at = now.toISOString();
  const expires = kind === "setup" ? null : new Date(now.getTime() + LINK_DAYS * DAY_MS).toISOString();
  db.transaction(() => {
    db.query("DELETE FROM account_links WHERE expires_at IS NOT NULL AND expires_at <= ?").run(at);
    if (stored === null) db.query("DELETE FROM account_links WHERE kind = 'setup'").run();
    else db.query("DELETE FROM account_links WHERE name = ? AND kind IN ('invite', 'reset')").run(stored);
    db.query("INSERT INTO account_links (hash, kind, name, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").run(sha256Hex(token), kind, stored, expires, at);
  }).immediate();
  return token;
}

// Whether a link row may still be used: not past its expiry, and a setup link only while no admin
// exists. Read by the redeem and by the look that does not consume.
function linkUsable(db: Database, row: { kind: LinkKind; expires_at: string | null }, now: Date): boolean {
  if (row.expires_at !== null && row.expires_at <= now.toISOString()) return false;
  return !(row.kind === "setup" && anyAdmin(db));
}

// Single use: the one DELETE both reads and consumes the row, so two requests cannot both redeem it.
// A link past its expiry is consumed too and gives null, and a setup link gives null once any
// admin exists.
export function redeemLink(db: Database, token: string, kind: LinkKind, now: Date): { name: string | null } | null {
  const row = db.query("DELETE FROM account_links WHERE hash = ? AND kind = ? RETURNING name, expires_at").get(sha256Hex(token), kind) as
    { name: string | null; expires_at: string | null } | null;
  if (row === null) return null;
  return linkUsable(db, { kind, expires_at: row.expires_at }, now) ? { name: row.name } : null;
}

// One body for every link that cannot be used (unknown, used, expired, a setup link once an admin
// exists, an account that is disabled), so a bad token tells a guesser nothing.
const linkInvalid = () => new AccountError("link_invalid", "this link is not valid any more; ask for a new one");

// What the link is for, without using it up: its kind, and the account an invite or reset is for.
// Throws link_invalid for a link that could not be used now. A link for a disabled account cannot
// (it would sign them in).
export function inspectLink(db: Database, token: string, now: Date): { kind: LinkKind; name: string | null } {
  const row = db.query("SELECT kind, name, expires_at FROM account_links WHERE hash = ?").get(sha256Hex(token)) as
    { kind: LinkKind; name: string | null; expires_at: string | null } | null;
  if (row === null || !linkUsable(db, row, now)) throw linkInvalid();
  if (row.name !== null && rowOf(db, row.name)?.disabled !== 0) throw linkInvalid();
  return { kind: row.kind, name: row.name };
}

// Uses a link up and signs the person in: a setup link makes the first admin `name` (with
// `displayName`), an invite or reset sets the password of the account it was made for. The password
// is checked before the link is touched, so a weak one never burns it. Everything that can refuse
// (the link, the name, the password) is decided in one transaction with the redeem, so a refusal uses
// nothing up, and two requests with one setup token make one admin. A new session is started for the
// person; their older sessions end (a reset's, and any password change's).
export async function completeLink(
  db: Database, token: string,
  input: { name?: string; displayName?: string; password: string },
  meta: { address: string; agent: string }, now: Date,
): Promise<{ cookie: string }> {
  const first = inspectLink(db, token, now); // before the slow hash, so a wrong token costs almost nothing
  if (first.kind !== "setup" && (input.name !== undefined || input.displayName !== undefined)) {
    throw new AccountError("invalid_name", "this link is for an existing account; send a password only");
  }
  const hash = await hashPassword(input.password);
  return db.transaction(() => {
    const { kind, name: linked } = inspectLink(db, token, now); // what changed while hashing
    if (redeemLink(db, token, kind, now) === null) throw linkInvalid();
    let name: string;
    if (linked === null) {
      if (input.name === undefined) throw new AccountError("invalid_name", "the first admin needs a name");
      name = createAccount(db, { name: input.name, displayName: input.displayName, role: "admin" }).name;
    } else {
      name = linked;
    }
    storePassword(db, name, hash);
    return { cookie: startSession(db, name, now, meta) };
  }).immediate();
}
