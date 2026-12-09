// Standard Webhooks signing (HMAC-SHA256 v1) and whsec_ secret generation.
// Spec: signature = "v1," + base64(HMAC-SHA256(secretBytes, `${webhookId}.${timestampSec}.${rawBody}`)).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SECRET_PREFIX = "whsec_";
const SECRET_BYTES = 32;

export function generateWebhookSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(SECRET_BYTES).toString("base64")}`;
}

export function secretHint(secret: string): string {
  const clean = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  return clean.slice(-4);
}

function secretBytes(secret: string): Buffer {
  const raw = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  return Buffer.from(raw, "base64");
}

export function signWebhook(secret: string, webhookId: string, timestampSec: number, rawBody: string): string {
  const payload = `${webhookId}.${timestampSec}.${rawBody}`;
  const digest = createHmac("sha256", secretBytes(secret)).update(payload, "utf8").digest("base64");
  return `v1,${digest}`;
}

export function verifyWebhookSignature(
  secret: string,
  webhookId: string,
  timestampSec: number,
  rawBody: string,
  signatureHeader: string,
): boolean {
  const expected = signWebhook(secret, webhookId, timestampSec, rawBody);
  const expectedBuf = Buffer.from(expected, "utf8");
  for (const part of signatureHeader.split(/\s+/)) {
    const candidate = Buffer.from(part, "utf8");
    if (candidate.length === expectedBuf.length && timingSafeEqual(candidate, expectedBuf)) return true;
  }
  return false;
}
