// Domain rule: API keys at rest. AES-256-GCM with a fresh 12-byte IV per value, stored as
// base64url(iv | tag | ciphertext). The cipher key is the SHA-256 of the configured secret, so any
// secret length is accepted and the cipher always gets its 32 bytes. The row's id is the associated
// data: a sealed value copied onto another row fails to open, so one row's key never becomes another's.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { ModelError } from "./errors";

const IV_BYTES = 12;
const TAG_BYTES = 16;

const cipherKey = (secret: Uint8Array): Buffer => createHash("sha256").update(secret).digest();

export function encryptKey(secret: Uint8Array, key: string, aad: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(secret), iv);
  cipher.setAAD(Buffer.from(aad));
  const sealed = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
}

// Any failure is one answer: the key file was lost or replaced, or the value was damaged. The caller
// asks the person to enter the key again.
export function decryptKey(secret: Uint8Array, stored: string, aad: string): string {
  const raw = Buffer.from(stored, "base64url");
  try {
    if (raw.length <= IV_BYTES + TAG_BYTES) throw new Error("too short");
    const decipher = createDecipheriv("aes-256-gcm", cipherKey(secret), raw.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    throw new ModelError("key_unreadable", "the saved API key cannot be read (the key file changed or was lost): enter the key again");
  }
}
