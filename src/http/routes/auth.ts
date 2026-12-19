// HTTP routes: auth.
import { actingUser } from "../../domain/access";
import {
  ROLES, accountView, canManagePeople, changePassword, completeLink, inspectLink, invite, isAdmin, issueLink, listAccounts,
  requirePerson, signIn, updateAccount, welcomeLink, type Role,
} from "../../domain/accounts";
import { sessionCookie, sessionSetCookie, type Viewer } from "../../domain/identity";
import { endSession, endSessionOf, listSessions } from "../../domain/signins";
import { createAgentToken, listAgentTokensFor, revokeAgentToken } from "../../domain/tokens";
import { isObject } from "../../domain/values";
import { HttpError } from "../errors";
import {
  SESSION_ID, SIGNIN_JSON_BYTES, WRONG_CREDENTIALS, badRequest, byMethod, clientAddress, isRole, json, noContent, notFound,
  optionalString, readFields, readJson, type AddressSource, type AppContext,
} from "../helpers";

export function createAuthRoutes(ctx: AppContext) {
  const { db, cfg, builtin, throttle, artifactUrl, collectionUrl, restartForUpdate, thumbnails, transcoder } = ctx;
  const startedSession = (req: Request, cookie: string): Response => {
    const old = sessionCookie(req.headers, cfg);
    if (old !== null) endSession(db, old);
    return noContent({ "Set-Cookie": sessionSetCookie(cfg, cookie) });
  };

  // A new session every time.
  const signin = async (req: Request, server: AddressSource): Promise<Response> => {
    const body = await readJson(req, SIGNIN_JSON_BYTES);
    const { name, password } = isObject(body) ? body : ({} as Record<string, unknown>);
    if (typeof name !== "string" || typeof password !== "string") throw badRequest('send {"name": ..., "password": ...}');
    const result = await signIn(db, throttle, { name, password, address: clientAddress(req, server, cfg), agent: req.headers.get("user-agent") ?? "" }, new Date());
    if ("refused" in result) {
      throw result.refused === "throttled" ? new HttpError(429, "throttled", WRONG_CREDENTIALS) : new HttpError(401, "bad_credentials", WRONG_CREDENTIALS);
    }
    return startedSession(req, result.cookie);
  };

  // A link's token is a 256-bit secret, so guessing one is not worth throttling; what matters is that every
  // bad one answers alike (accounts.ts), and that the token travels in a body, never in a URL.
  const welcomeBody = async (req: Request): Promise<{ token: string; body: Record<string, unknown> }> => {
    const body = await readJson(req, SIGNIN_JSON_BYTES);
    if (!isObject(body) || typeof body.token !== "string") throw badRequest('send {"token": ...}');
    return { token: body.token, body };
  };

  // The link makes the first admin, or sets the password of the account it was made for, and signs them in.
  const welcome = async (req: Request, server: AddressSource): Promise<Response> => {
    const { token, body } = await welcomeBody(req);
    const { name, displayName, password } = body;
    if (typeof password !== "string" || !optionalString(name) || !optionalString(displayName)) {
      throw badRequest('send {"token": ..., "password": ..., and for the setup link "name": ..., "displayName": ...}');
    }
    const { cookie } = await completeLink(
      db, token, { name, displayName, password },
      { address: clientAddress(req, server, cfg), agent: req.headers.get("user-agent") ?? "" }, new Date(),
    );
    return startedSession(req, cookie);
  };

  // What the link is for, so the page knows which fields to show; nothing is used up.
  const welcomeCheck = async (req: Request): Promise<Response> => {
    const { kind, name } = inspectLink(db, (await welcomeBody(req)).token, new Date());
    return json(name === null ? { kind } : { kind, name });
  };

  const signout = (req: Request): Response => {
    const cookie = sessionCookie(req.headers, cfg);
    if (cookie !== null) endSession(db, cookie);
    return noContent({ "Set-Cookie": sessionSetCookie(cfg, null) });
  };

  // ---- the account page: the viewer's own account, sessions and agent tokens ----

  // Passwords, sessions and people belong to the built-in sign-in; behind a gateway these routes do not exist.
  const requireBuiltin = (): void => {
    if (!builtin) throw new HttpError(404, "not_in_gateway_mode", "the gateway signs people in here, so this is not available");
  };

  // The sign-in session the viewer came in by; an agent has none.
  const sessionOf = (viewer: Viewer): string | undefined => (viewer.kind === "user" ? viewer.session : undefined);

  const password = async (req: Request, server: AddressSource, viewer: Viewer): Promise<Response> => {
    const usage = 'send {"current": ..., "password": ...}';
    const { current, password } = await readFields(req, ["current", "password"], usage);
    if (typeof current !== "string" || typeof password !== "string") throw badRequest(usage);
    const address = clientAddress(req, server, cfg);
    await changePassword(db, throttle, { name: actingUser(viewer), current, password, address, keep: sessionOf(viewer) }, new Date());
    return noContent();
  };

  const sessions = (viewer: Viewer): Response =>
    json({ sessions: listSessions(db, actingUser(viewer), sessionOf(viewer)) });

  const endOwnSession = (id: string, viewer: Viewer): Response => {
    if (!SESSION_ID.test(id) || !endSessionOf(db, actingUser(viewer), id)) throw notFound();
    return noContent();
  };

  // A token acts for whoever made it here: the viewer, or the user an agent acts for.
  const makeToken = async (req: Request, viewer: Viewer): Promise<Response> => {
    const usage = 'send {"name": ...}';
    const { name } = await readFields(req, ["name"], usage);
    if (typeof name !== "string") throw badRequest(usage);
    return json({ token: createAgentToken(db, name, actingUser(viewer)) }, 201);
  };

  const tokens = (viewer: Viewer): Response =>
    json({ tokens: listAgentTokensFor(db, actingUser(viewer)).map(({ name, createdAt, lastUsedAt }) => ({ name, createdAt, lastUsedAt })) });

  // Someone else's token answers as a missing one would, so whether it exists is not told.
  const revokeOwnToken = (name: string, viewer: Viewer): Response => {
    if (!revokeAgentToken(db, name, actingUser(viewer))) throw notFound();
    return noContent();
  };

  // Who I am answers an agent too (a read); the rest needs the person (requirePerson).
  const account = (req: Request, server: AddressSource, rest: string, viewer: Viewer): Promise<Response> | Response => {
    if (rest === "") return byMethod(req, { GET: () => json(accountView(db, viewer, cfg)) });
    if (rest !== "/tokens" && !rest.startsWith("/tokens/")) requireBuiltin();
    requirePerson(viewer);
    if (rest === "/tokens") return byMethod(req, { GET: () => tokens(viewer), POST: () => makeToken(req, viewer) });
    const token = /^\/tokens\/([^/]+)$/.exec(rest)?.[1];
    if (token !== undefined) return byMethod(req, { DELETE: () => revokeOwnToken(token, viewer) });
    if (rest === "/password") return byMethod(req, { POST: () => password(req, server, viewer) });
    if (rest === "/sessions") return byMethod(req, { GET: () => sessions(viewer) });
    const session = /^\/sessions\/([^/]+)$/.exec(rest)?.[1];
    if (session !== undefined) return byMethod(req, { DELETE: () => endOwnSession(session, viewer) });
    throw notFound();
  };

  // ---- the people page: admins add and change accounts ----

  const addPerson = async (req: Request): Promise<Response> => {
    const usage = 'send {"name": ..., "role": "admin" | "member", and optionally "displayName": ..., "email": ...}';
    const { name, displayName, email, role } = await readFields(req, ["name", "displayName", "email", "role"], usage);
    if (typeof name !== "string" || !isRole(role) || !optionalString(displayName) || !optionalString(email)) throw badRequest(usage);
    const { link } = invite(db, { name, displayName, email, role }, cfg.publicAppOrigin, new Date());
    return json({ link }, 201);
  };

  const changePerson = async (req: Request, name: string): Promise<Response> => {
    const usage = 'send any of {"role": "admin" | "member", "disabled": true | false, "groups": [...]}';
    const { role, disabled, groups } = await readFields(req, ["role", "disabled", "groups"], usage);
    const groupsOk = groups === undefined || (Array.isArray(groups) && groups.every((g) => typeof g === "string"));
    if ((role !== undefined && !isRole(role)) || (disabled !== undefined && typeof disabled !== "boolean") || !groupsOk) throw badRequest(usage);
    return json(updateAccount(db, name, { role, disabled, groups: groups as string[] | undefined }));
  };

  const people = (req: Request, rest: string, viewer: Viewer): Promise<Response> | Response => {
    requireBuiltin();
    requirePerson(viewer);
    if (!canManagePeople(db, viewer, cfg)) throw new HttpError(403, "not_admin", "only an admin can manage people");
    if (rest === "") return byMethod(req, { GET: () => json({ people: listAccounts(db) }), POST: () => addPerson(req) });
    const m = /^\/([^/]+)(\/reset)?$/.exec(rest);
    if (!m) throw notFound();
    const name = m[1]!;
    if (m[2] !== undefined) {
      return byMethod(req, { POST: () => json({ link: welcomeLink(cfg.publicAppOrigin, issueLink(db, "reset", name, new Date())) }) });
    }
    return byMethod(req, { PATCH: () => changePerson(req, name) });
  };

  // ---- updates: admins see the install's update state and manage its checks ----

  return { signin, welcome, welcomeCheck, signout, requireBuiltin, account, people };
}
