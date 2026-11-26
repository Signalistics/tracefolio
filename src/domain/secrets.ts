// Domain rule: secret material handed out once. A token is 32 random bytes; only its SHA-256 is
// kept, so a copy of the database holds nothing that signs anyone in.

// 32 random bytes as base64url (43 characters).
export function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

// The form a token is stored in, and looked up by.
export function sha256Hex(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}
