// Domain rule: identifier shapes. Ids come from crypto randomness, never from counters or clocks.
// Pure (Web Crypto and URL only): the page runtime bundles it for the ids it makes in the browser.

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ID_LENGTH = 22;
// The shape of an artifact id: also what makes one safe to use as a path segment and a URL segment.
export const ARTIFACT_ID = /^[0-9A-Za-z]{22}$/;
// A link to an artifact: an http(s) URL whose path ends /a/<id> (what publish prints and the viewer shows).
const ARTIFACT_LINK_PATH = /\/a\/([0-9A-Za-z]{22})\/?$/;
// A link to a collection: an http(s) URL whose path ends /c/<id>.
const COLLECTION_LINK_PATH = /\/c\/([0-9A-Za-z]{22})\/?$/;
// Largest multiple of 62 that fits in a byte; bytes at or above it are redrawn so each
// character is uniform (256 % 62 != 0).
const UNBIASED_LIMIT = 248;

// `length` characters of base62, each uniform.
export function randomBase62(length: number): string {
  let id = "";
  while (id.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      if (byte < UNBIASED_LIMIT && id.length < length) id += BASE62[byte % 62];
    }
  }
  return id;
}

// `bytes` random bytes as lowercase hex.
export function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function newId(): string {
  return randomBase62(ID_LENGTH);
}

export function newAssetId(): string {
  return randomHex(16);
}

// The artifact id a reference names: a bare id, or a link whose path ends /a/<id>. The id is all that
// counts; whatever host the link names is ignored. Null for anything else.
export function artifactIdFrom(ref: string): string | null {
  if (ARTIFACT_ID.test(ref)) return ref;
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return ARTIFACT_LINK_PATH.exec(url.pathname)?.[1] ?? null;
}

// The collection id a reference names: a bare 22-char base62 id, or a link whose path ends /c/<id>.
export function collectionIdFrom(ref: string): string | null {
  if (ARTIFACT_ID.test(ref)) return ref;
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return COLLECTION_LINK_PATH.exec(url.pathname)?.[1] ?? null;
}
