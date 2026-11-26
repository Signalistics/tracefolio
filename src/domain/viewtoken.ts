// Domain rule: view tokens. A token names one version of one artifact for one user until it
// expires or the artifact's access changes, signed so the content port can trust it. The user is the
// one whose rights and page storage apply (an agent's link names the user it acts for), so serving a
// page never looks an agent token up: revoking the token that opened it changes nothing until the
// link expires or its user is disabled. The epoch is the artifact's access epoch when it was minted:
// the port compares it, so a grant change or a trash ends every link already out with one lookup per
// artifact and none per viewer. Shape:
// base64url(JSON [artifactId, version, user, exp, epoch]) "." base64url(HMAC-SHA256(secret, purpose + payload)).
// Both halves are base64url, so a token is safe as a URL path segment.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Config } from "../config";
import { NAME } from "./tokens";

export type ViewGrant = { artifactId: string; version: number; user: string; epoch: number };
export type ViewTokenError = { error: "token_expired" | "token_invalid" };

// Keeps a view token's signature from ever matching an HMAC the same secret makes for another purpose.
const PURPOSE = "folio-view-token.v1.";
const B64URL = /^[A-Za-z0-9_-]+$/;
const INVALID: ViewTokenError = { error: "token_invalid" };
const EXPIRED: ViewTokenError = { error: "token_expired" };

function sign(cfg: Pick<Config, "tokenSecret">, payload: string): Buffer {
  return createHmac("sha256", cfg.tokenSecret).update(PURPOSE + payload).digest();
}

// The token and the moment it stops working (ISO-8601), so a caller never re-derives the expiry.
// The lifetime is the configured one unless the caller names another.
export function issueViewToken(
  cfg: Pick<Config, "tokenSecret" | "viewTokenTtlSec">,
  { artifactId, version, user, epoch, ttlSec = cfg.viewTokenTtlSec }: ViewGrant & { ttlSec?: number },
): { token: string; expiresAt: string } {
  if (artifactId === "") throw new Error("a view token needs an artifact");
  if (!NAME.test(user)) throw new Error(`a view token names a user, got ${JSON.stringify(user)}`);
  if (!Number.isSafeInteger(version) || version < 1) throw new Error(`version must be a positive integer, got ${version}`);
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error(`epoch must be a non-negative integer, got ${epoch}`);
  if (!Number.isSafeInteger(ttlSec)) throw new Error(`ttlSec must be an integer, got ${ttlSec}`);
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = Buffer.from(JSON.stringify([artifactId, version, user, exp, epoch])).toString("base64url");
  return { token: `${payload}.${sign(cfg, payload).toString("base64url")}`, expiresAt: new Date(exp * 1000).toISOString() };
}

export function mintViewToken(cfg: Pick<Config, "tokenSecret" | "viewTokenTtlSec">, grant: ViewGrant & { ttlSec?: number }): string {
  return issueViewToken(cfg, grant).token;
}

// The signature is checked before anything in the payload is believed, so a forged or altered
// token is always token_invalid, never token_expired.
export function verifyViewToken(cfg: Pick<Config, "tokenSecret">, token: string, now: Date): ViewGrant | ViewTokenError {
  const parts = token.split(".");
  if (parts.length !== 2) return INVALID;
  const [payload, sig] = parts as [string, string];
  if (!B64URL.test(payload) || !B64URL.test(sig)) return INVALID;
  const given = Buffer.from(sig, "base64url");
  // Re-encoding rejects a signature whose unused trailing bits were changed: one token, one spelling.
  if (given.toString("base64url") !== sig) return INVALID;
  const expected = sign(cfg, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return INVALID;

  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return INVALID;
  }
  if (!Array.isArray(value) || value.length !== 5) return INVALID;
  const [artifactId, version, user, exp, epoch] = value as unknown[];
  if (typeof artifactId !== "string" || typeof user !== "string") return INVALID;
  if (!Number.isSafeInteger(version) || !Number.isSafeInteger(exp) || !Number.isSafeInteger(epoch)) return INVALID;
  if ((exp as number) <= Math.floor(now.getTime() / 1000)) return EXPIRED;
  // A link made before links named the user named "agent:<token>": ours, but no longer served. It
  // gets the expired answer, so the viewer shell asks for a new one.
  if (!NAME.test(user)) return EXPIRED;
  return { artifactId, version: version as number, user, epoch: epoch as number };
}
