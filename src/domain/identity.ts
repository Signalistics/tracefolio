// Domain rule: who is asking. Reads request headers only (the gateway's, a bearer token, the session
// cookie); never decides what the viewer may do.
import type { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import type { Config } from "../config";
import { isDisabled } from "./accounts";
import { getPerson } from "./people";
import { sessionId, sessionUser } from "./signins";
import { NAME, checkToken } from "./tokens";

// `session` is the id of the sign-in session a builtin-mode user came in by.
export type Viewer =
  | { kind: "user"; name: string; groups: string[]; session?: string }
  | { kind: "agent"; name: string; actsFor: string };

const GATEWAY_KEY = "folio-gateway-key";
const BEARER = /^Bearer +(\S+)$/i;

// Constant-time for equal lengths; a length mismatch is refused up front (timingSafeEqual throws on it).
function keyMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

// The token of an `Authorization: Bearer <token>` header, or null when the request carries none.
export function bearerOf(headers: Headers): string | null {
  return BEARER.exec(headers.get("authorization") ?? "")?.[1] ?? null;
}

// True when the request speaks for itself with a bearer token alone: no gateway key beside it (which
// would make it a gateway user's request). Such a request is exempt from the cross-site check.
export function isBearerRequest(headers: Headers): boolean {
  return bearerOf(headers) !== null && headers.get(GATEWAY_KEY) === null;
}

// The browser keeps the cookie as long as it allows (400 days in Chrome); the server ends the session
// after 30 days unused, whatever the cookie says.
const COOKIE_MAX_AGE_SEC = 400 * 24 * 60 * 60;

// The session cookie's whole shape, in one place because its parts depend on each other: on an https
// origin it is `__Host-` (the browser then refuses it unless it is Secure, host-only and Path=/) and
// Secure; otherwise a plain name without Secure. Never a Domain, so it stays with the app's host.
function cookieShape(cfg: Pick<Config, "publicAppOrigin">): { name: string; attributes: string } {
  const https = cfg.publicAppOrigin.startsWith("https:");
  return {
    name: https ? "__Host-folio_session" : "folio_session",
    attributes: `Path=/; HttpOnly; SameSite=Lax${https ? "; Secure" : ""}`,
  };
}

// The Set-Cookie value that hands the browser a session, or with null clears it.
export function sessionSetCookie(cfg: Pick<Config, "publicAppOrigin">, value: string | null): string {
  const { name, attributes } = cookieShape(cfg);
  return `${name}=${value ?? ""}; Max-Age=${value === null ? 0 : COOKIE_MAX_AGE_SEC}; ${attributes}`;
}

// The first value the Cookie header gives the session cookie's name, or null.
export function sessionCookie(headers: Headers, cfg: Pick<Config, "publicAppOrigin">): string | null {
  const { name } = cookieShape(cfg);
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function groupsFrom(header: string | null): string[] {
  if (header === null) return [];
  return header.split(",").map((g) => g.trim()).filter((g) => NAME.test(g));
}

// The gateway's word is trusted only in gateway mode and only alongside the right key. A request
// carrying a wrong key is refused outright, even if it also has a valid bearer token: only a caller
// that is not Caddy would send one. In builtin mode the gateway headers mean nothing and the session
// cookie is read instead. A bearer header is the whole identity when present: a bad token is never
// rescued by a cookie (the cross-site check exempts bearer requests). A disabled account is refused
// whichever way it comes; a user with no account at all is a gateway-mode person.
export function resolveViewer(headers: Headers, cfg: Config, db: Database, now = new Date()): Viewer | null {
  const key = headers.get(GATEWAY_KEY);
  if (cfg.auth === "gateway" && key !== null) {
    if (cfg.gatewayKey === null || !keyMatches(key, cfg.gatewayKey)) return null;
    const name = headers.get("remote-user");
    if (name === null || !NAME.test(name) || isDisabled(db, name)) return null;
    return { kind: "user", name, groups: groupsFrom(headers.get("remote-groups")) };
  }

  const bearer = bearerOf(headers);
  if (bearer !== null) {
    const agent = checkToken(db, bearer);
    if (agent === null || isDisabled(db, agent.actsFor)) return null;
    return { kind: "agent", name: agent.name, actsFor: agent.actsFor };
  }

  if (cfg.auth !== "builtin") return null;
  const cookie = sessionCookie(headers, cfg);
  const name = cookie === null ? null : sessionUser(db, cookie, now);
  if (name === null || isDisabled(db, name)) return null;
  return { kind: "user", name, groups: accountGroups(db, name), session: sessionId(cookie!) };
}

// A builtin-mode user's groups are their account's, as people.ts holds them now.
function accountGroups(db: Database, name: string): string[] {
  return getPerson(db, name)?.groups ?? [];
}

// The viewer with the groups that hold now, for something that resolved it earlier and acts on it
// later (an open event stream). A builtin-mode user's groups are re-read from their account, so the
// copy taken when the viewer was resolved is never the authority. Behind a gateway, groups are the
// gateway's word on each request, so the viewer keeps the ones its request carried. An agent has no
// groups of its own.
export function withCurrentGroups(viewer: Viewer, cfg: Pick<Config, "auth">, db: Database): Viewer {
  if (viewer.kind !== "user" || cfg.auth !== "builtin") return viewer;
  return { ...viewer, groups: accountGroups(db, viewer.name) };
}

// The name a version records as its author: the user's, or "agent:<name>" for an agent.
export function actor(viewer: Viewer): string {
  return viewer.kind === "user" ? viewer.name : `agent:${viewer.name}`;
}
