import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../src/config";
import { createAccount, updateAccount } from "../src/domain/accounts";
import { createArtifact, publishVersion, trashArtifact } from "../src/domain/artifacts";
import { newAssetId } from "../src/domain/ids";
import { applyStorageOps } from "../src/domain/storage";
import { mintViewToken, verifyViewToken } from "../src/domain/viewtoken";
import { buildRuntime, contentHandler } from "../src/http/content";
import { putBlob } from "../src/store/blobs";
import { openDb } from "../src/store/db";

const CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors http://localhost:8796; sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
const BASE = "http://content.test";

let dir: string;
let db: Database;
let cfg: Config;
let handle: (req: Request) => Promise<Response>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "folio-content-"));
  cfg = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_DATA: dir });
  db = openDb(dir);
  handle = contentHandler(db, cfg);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const enc = (s: string) => new TextEncoder().encode(s);
// The viewer's storage rides in front of the runtime (tests/storage.test.ts); these tests are about where the runtime goes.
const STORAGE_SCRIPT = /<script>window\.__folioStorage=[^<]*<\/script>/;
const withoutStorage = (html: string) => html.replace(STORAGE_SCRIPT, "");
const get = (path: string, init: RequestInit = {}) => handle(new Request(BASE + path, init));
// 0..255 as a file, so a byte range is easy to check by value.
const BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);

async function publishTwo(): Promise<string> {
  const { id } = await createArtifact(db, cfg, {
    owner: "bob", author: "bob",
    page: enc("<title>T</title><p>hello</p>"),
    files: [
      { path: "data.json", data: enc('{"a":1}') },
      { path: "bin/data.bin", data: BYTES, contentType: "application/octet-stream" },
    ],
  });
  await publishVersion(db, cfg, id, { author: "bob", baseVersion: 1, files: [{ path: "v2only.txt", data: enc("two") }] });
  return id;
}

const tokenFor = (artifactId: string, version: number, ttlSec?: number) =>
  mintViewToken(cfg, { artifactId, version, user: "bob", epoch: 0, ttlSec });

async function errorCode(res: Response): Promise<string> {
  const body = (await res.json()) as { error: { code: string; message: string } };
  expect(typeof body.error.message).toBe("string");
  return body.error.code;
}

async function addAsset(artifactId: string, data: Uint8Array, type: string): Promise<string> {
  const { sha, size } = await putBlob(dir, data);
  const assetId = newAssetId();
  db.query("INSERT INTO assets (id, artifact_id, sha, content_type, size, uploader, filename, created_at) VALUES (?, ?, ?, ?, ?, 'bob', 'f', 'now')")
    .run(assetId, artifactId, sha, type, size);
  return assetId;
}

describe("view tokens", () => {
  test("a token names a user, and is never made for anything else", () => {
    const token = mintViewToken(cfg, { artifactId: "abc", version: 1, user: "alice", epoch: 0 });
    expect(verifyViewToken(cfg, token, new Date())).toEqual({ artifactId: "abc", version: 1, user: "alice", epoch: 0 });
    for (const bad of ["agent:cli", "", "Alice"]) expect(() => mintViewToken(cfg, { artifactId: "abc", version: 1, user: bad, epoch: 0 })).toThrow();
  });

  test("a link from before links named the user (it named an agent token) is answered as expired", async () => {
    const id = (await createArtifact(db, cfg, { owner: "alice", author: "alice", page: new TextEncoder().encode("<p>x</p>"), files: [] })).id;
    const payload = Buffer.from(JSON.stringify([id, 1, "agent:cli", Math.floor(Date.now() / 1000) + 3600, 0])).toString("base64url");
    const sig = createHmac("sha256", cfg.tokenSecret).update(`folio-view-token.v1.${payload}`).digest("base64url");
    expect(verifyViewToken(cfg, `${payload}.${sig}`, new Date())).toEqual({ error: "token_expired" });
    const res = await contentHandler(db, cfg)(new Request(`${BASE}/v/${payload}.${sig}/index.html`));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("token_expired");
  });

  test("round trip", () => {
    const token = mintViewToken(cfg, { artifactId: "abc", version: 3, user: "dave", epoch: 0 });
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/); // URL-path safe
    expect(verifyViewToken(cfg, token, new Date())).toEqual({ artifactId: "abc", version: 3, user: "dave", epoch: 0 });
  });

  test("expires after its ttl", () => {
    const token = mintViewToken(cfg, { artifactId: "abc", version: 1, user: "bob", epoch: 0, ttlSec: 60 });
    expect(verifyViewToken(cfg, token, new Date(Date.now() + 30_000))).toMatchObject({ artifactId: "abc" });
    expect(verifyViewToken(cfg, token, new Date(Date.now() + 61_000))).toEqual({ error: "token_expired" });
  });

  test("default ttl is 12 hours", () => {
    const token = mintViewToken(cfg, { artifactId: "abc", version: 1, user: "bob", epoch: 0 });
    expect(verifyViewToken(cfg, token, new Date(Date.now() + 43_100_000))).toMatchObject({ artifactId: "abc" });
    expect(verifyViewToken(cfg, token, new Date(Date.now() + 43_201_000))).toEqual({ error: "token_expired" });
  });

  test("another secret, garbage and tampering are invalid", () => {
    const token = mintViewToken(cfg, { artifactId: "abc", version: 1, user: "bob", epoch: 0 });
    const other = loadConfig({ FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k", FOLIO_TOKEN_SECRET: "t".repeat(32), FOLIO_DATA: dir });
    expect(verifyViewToken(other, token, new Date())).toEqual({ error: "token_invalid" });
    const [payload, sig] = token.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify(["abc", 2, "bob", 9_999_999_999])).toString("base64url");
    for (const bad of ["", ".", "abc", `${payload}.`, `.${sig}`, `${forged}.${sig}`, `${payload}.${sig}.x`, `${payload}.${sig}A`, `${payload}x.${sig}`]) {
      expect(verifyViewToken(cfg, bad, new Date())).toEqual({ error: "token_invalid" });
    }
  });

  test("an expired token that was tampered with is invalid, not expired", () => {
    const token = mintViewToken(cfg, { artifactId: "abc", version: 1, user: "bob", epoch: 0, ttlSec: -1 });
    expect(verifyViewToken(cfg, token, new Date())).toEqual({ error: "token_expired" });
    expect(verifyViewToken(cfg, `${token.slice(0, -2)}AA`, new Date())).toEqual({ error: "token_invalid" });
  });
});

describe("/v/:token/", () => {
  test("serves index with runtime first", async () => {
    const id = await publishTwo();
    const res = await get(`/v/${tokenFor(id, 2)}/index.html`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = withoutStorage(await res.text());
    const head = /<head>([\s\S]*)<\/head>/.exec(html)![1]!;
    expect(head.startsWith('<script src="/_runtime/0.2.99.js"></script>')).toBe(true);
    expect(/<script[^>]*>/.exec(head)![0]).toBe('<script src="/_runtime/0.2.99.js">');
    expect(html).toContain("<p>hello</p>");
  });

  test("bare token path and trailing slash serve index.html", async () => {
    const id = await publishTwo();
    const token = tokenFor(id, 1);
    for (const path of [`/v/${token}`, `/v/${token}/`]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(withoutStorage(await res.text())).toContain('<script src="/_runtime/0.2.99.js"></script>');
    }
  });

  test("csp and cors", async () => {
    const id = await publishTwo();
    const res = await get(`/v/${tokenFor(id, 1)}/data.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("private, max-age=300");
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res.text()).toBe('{"a":1}');
  });

  test("binary files keep their type without a charset", async () => {
    const id = await publishTwo();
    const res = await get(`/v/${tokenFor(id, 1)}/bin/data.bin`);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
  });

  test("percent-encoded paths are decoded", async () => {
    const id = await publishTwo();
    const res = await get(`/v/${tokenFor(id, 1)}/bin%2Fdata%2ebin`);
    expect(res.status).toBe(200);
  });

  test("expired token", async () => {
    const id = await publishTwo();
    const res = await get(`/v/${tokenFor(id, 1, -1)}/index.html`);
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("token_expired");
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("tampered token", async () => {
    const id = await publishTwo();
    const token = tokenFor(id, 1);
    const res = await get(`/v/${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}/index.html`);
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("token_invalid");
  });

  test("token for v1 cannot read v2-only file", async () => {
    const id = await publishTwo();
    expect((await get(`/v/${tokenFor(id, 2)}/v2only.txt`)).status).toBe(200);
    const res = await get(`/v/${tokenFor(id, 1)}/v2only.txt`);
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("not_found");
  });

  test("unknown version, unknown or trashed artifact are 404", async () => {
    const id = await publishTwo();
    expect((await get(`/v/${tokenFor(id, 3)}/index.html`)).status).toBe(404);
    expect((await get(`/v/${tokenFor("nope", 1)}/index.html`)).status).toBe(404);
    trashArtifact(db, id);
    expect((await get(`/v/${tokenFor(id, 1)}/index.html`)).status).toBe(404);
  });

  test("unsafe and inherited-property paths are 404", async () => {
    const id = await publishTwo();
    const token = tokenFor(id, 1);
    for (const path of ["%2e%2e%2fx", "a/%2e%2e%2f%2e%2e%2fx", "a//b", "%00", "a%5Cb", "%E0%A4%A", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const res = await get(`/v/${token}/${path}`);
      expect(res.status, path).toBe(404);
      expect(await errorCode(res)).toBe("not_found");
    }
  });

  test("HEAD sends headers only", async () => {
    const id = await publishTwo();
    const res = await get(`/v/${tokenFor(id, 1)}/data.json`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await res.text()).toBe("");
  });

  test("range", async () => {
    const id = await publishTwo();
    const token = tokenFor(id, 1);
    const res = await get(`/v/${token}/bin/data.bin`, { headers: { Range: "bytes=10-19" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 10-19/256");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES.slice(10, 20));
    const past = await get(`/v/${token}/bin/data.bin`, { headers: { Range: "bytes=999999-" } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */256");
  });
});

describe("index.html without a <head>", () => {
  async function servedIndex(html: string): Promise<string> {
    const { id } = await createArtifact(db, cfg, { owner: "bob", author: "bob", page: enc(html), files: [] });
    return withoutStorage(await (await get(`/v/${tokenFor(id, 1)}/`)).text());
  }
  const TAG = '<script src="/_runtime/0.2.99.js"></script>';

  test("goes first inside <html>", async () => {
    expect(await servedIndex("<!doctype html><html lang=en><body>x</body></html>")).toBe(
      `<!doctype html><html lang=en>${TAG}<body>x</body></html>`,
    );
  });

  test("goes after the doctype when there is no <html> either", async () => {
    expect(await servedIndex("<!DOCTYPE html>\n<body>x</body></html>")).toBe(`<!DOCTYPE html>${TAG}\n<body>x</body></html>`);
  });
});

describe("ranges", () => {
  async function blobUrl(): Promise<string> {
    const id = await publishTwo();
    return `/_blob/${await addAsset(id, BYTES, "application/octet-stream")}`;
  }
  const ranged = async (url: string, range: string) => get(url, { headers: { Range: range } });

  test("no range sends the whole file with Accept-Ranges", async () => {
    const res = await get(await blobUrl());
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-length")).toBe("256");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
  });

  test("open-ended and suffix ranges", async () => {
    const url = await blobUrl();
    const open = await ranged(url, "bytes=250-");
    expect(open.status).toBe(206);
    expect(open.headers.get("content-range")).toBe("bytes 250-255/256");
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(BYTES.slice(250));
    const suffix = await ranged(url, "bytes=-4");
    expect(suffix.headers.get("content-range")).toBe("bytes 252-255/256");
    expect(suffix.headers.get("content-length")).toBe("4");
    const longSuffix = await ranged(url, "bytes=-1000");
    expect(longSuffix.headers.get("content-range")).toBe("bytes 0-255/256");
    const clamped = await ranged(url, "bytes=200-999");
    expect(clamped.headers.get("content-range")).toBe("bytes 200-255/256");
  });

  test("multiple ranges are ignored", async () => {
    const res = await ranged(await blobUrl(), "bytes=0-1, 5-6");
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(256);
  });

  test("invalid ranges are 416", async () => {
    const url = await blobUrl();
    for (const range of ["bytes=20-10", "bytes=-0", "bytes=-", "bytes=256-", "items=0-1", "bytes=a-b", "bytes=1-2-3"]) {
      const res = await ranged(url, range);
      expect(res.status, range).toBe(416);
      expect(res.headers.get("content-range")).toBe("bytes */256");
    }
  });

  test("ranges stream over a real socket", async () => {
    const big = new Uint8Array(3 * 2 ** 20);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7) & 0xff;
    const id = await publishTwo();
    const assetId = await addAsset(id, big, "video/mp4");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle });
    try {
      const url = `http://127.0.0.1:${server.port}/_blob/${assetId}`;
      const part = await fetch(url, { headers: { Range: "bytes=1048576-2097151" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-length")).toBe(String(2 ** 20));
      expect(part.headers.get("content-range")).toBe(`bytes 1048576-2097151/${big.length}`);
      expect(new Uint8Array(await part.arrayBuffer())).toEqual(big.slice(2 ** 20, 2 * 2 ** 20));
      const whole = await fetch(url);
      expect(whole.status).toBe(200);
      expect((await whole.arrayBuffer()).byteLength).toBe(big.length);
      const head = await fetch(url, { method: "HEAD" });
      expect(head.headers.get("content-length")).toBe(String(big.length));
      expect((await head.arrayBuffer()).byteLength).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

describe("/_blob/ and /_cdn/", () => {
  test("blob by asset id needs no token", async () => {
    const id = await publishTwo();
    const assetId = await addAsset(id, enc("<svg/>"), "image/svg+xml");
    const res = await get(`/_blob/${assetId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    expect(await res.text()).toBe("<svg/>");
  });

  test("unknown blob id is 404", async () => {
    for (const path of [`/_blob/${"0".repeat(32)}`, "/_blob/nope", "/_blob/"]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(await errorCode(res)).toBe("not_found");
    }
  });

  test("an asset of a trashed artifact is 404", async () => {
    const id = await publishTwo();
    const assetId = await addAsset(id, enc("x"), "text/plain");
    trashArtifact(db, id);
    expect((await get(`/_blob/${assetId}`)).status).toBe(404);
  });

  test("cdn file by sha with its recorded type", async () => {
    const { sha } = await putBlob(dir, enc("body{}"));
    db.query("INSERT INTO cdn_cache (url, sha, content_type, fetched_at) VALUES ('https://unpkg.com/x@1.0.0/a.css', ?, 'text/css', 'now')").run(sha);
    const res = await get(`/_cdn/${sha}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.text()).toBe("body{}");
  });

  test("cdn sha not in the cache is 404, even when the blob exists", async () => {
    const { sha } = await putBlob(dir, enc("not a cdn file"));
    expect((await get(`/_cdn/${sha}`)).status).toBe(404);
    expect((await get("/_cdn/xyz")).status).toBe(404);
  });
});

describe("the runtime goes on navigations only (R32)", () => {
  const TAG = '<script src="/_runtime/0.2.99.js"></script>';
  const latin = (s: string) => Uint8Array.from(Buffer.from(s, "latin1"));
  const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());

  async function stored(page: Uint8Array, files: { path: string; data: Uint8Array }[] = []): Promise<string> {
    const { id } = await createArtifact(db, cfg, { owner: "bob", author: "bob", page, files });
    return tokenFor(id, 1);
  }
  const asDest = (token: string, dest: string | null, path = "index.html") =>
    get(`/v/${token}/${path}`, dest === null ? {} : { headers: { "Sec-Fetch-Dest": dest } });

  test("document, iframe and a missing header get the runtime", async () => {
    const token = await stored(enc("<!doctype html><html><head><title>N</title></head></html>"));
    for (const dest of ["document", "iframe", null]) {
      expect(withoutStorage(await (await asDest(token, dest)).text())).toContain(`<head>${TAG}<title>N</title>`);
    }
  });

  test("a fetch of an HTML file gets its exact stored bytes", async () => {
    const part = enc("\uFEFF<!doctype html><html><head><title>Exact</title></head><body>caf\u00e9</body></html>");
    const token = await stored(enc("<title>Index</title>"), [{ path: "part.html", data: part }]);
    for (const dest of ["empty", "script", "image"]) {
      expect(await bytesOf(await asDest(token, dest, "part.html"))).toEqual(part);
    }
    expect(await (await asDest(token, "empty")).text()).not.toContain("_runtime");
  });

  test("the two answers are cached apart", async () => {
    const token = await stored(enc("<title>V</title>"));
    for (const dest of ["document", "empty"]) {
      expect((await asDest(token, dest)).headers.get("vary")).toContain("Sec-Fetch-Dest");
    }
  });

  describe("a document that is not UTF-8", () => {
    const served = async (source: string) =>
      latin(withoutStorage(Buffer.from(await bytesOf(await asDest(await stored(latin(source)), "document"))).toString("latin1")));

    test("gets the tag after <head>, every other byte untouched", async () => {
      const before = '<!doctype html><html><head data-a="x>y">';
      const after = '<meta charset="windows-1252"><title>caf\xE9</title></head><body>\xE9\xFF\x80</body></html>';
      expect(await served(before + after)).toEqual(latin(before + TAG + after));
    });

    test("is not told it is UTF-8, so its own charset applies", async () => {
      const res = await asDest(await stored(latin("<head><meta charset=latin1></head>\xE9")), "document");
      expect(res.headers.get("content-type")).toBe("text/html");
    });

    test("a <head> inside a comment is not the head", async () => {
      const before = "<!-- <head> --><html><head>";
      const after = "<title>\xE9</title></head>";
      expect(await served(before + after)).toEqual(latin(before + TAG + after));
    });

    test("with no <head> the tag goes after the doctype", async () => {
      expect(await served("<!DOCTYPE html>\n<body>\xE9</body>")).toEqual(latin(`<!DOCTYPE html>${TAG}\n<body>\xE9</body>`));
    });

    test("with neither the tag goes at the start, after a UTF-8 BOM", async () => {
      expect(await served("<p>\xE9</p>")).toEqual(latin(`${TAG}<p>\xE9</p>`));
      expect(await served("\xEF\xBB\xBF<p>\xE9</p>")).toEqual(latin(`\xEF\xBB\xBF${TAG}<p>\xE9</p>`));
    });

    test("a <headline> is not a <head>", async () => {
      expect(await served("<headline>\xE9</headline>")).toEqual(latin(`${TAG}<headline>\xE9</headline>`));
    });

    test("UTF-16 with a BOM keeps its bytes, without the runtime", async () => {
      for (const bom of ["\xFF\xFE", "\xFE\xFF"]) {
        const source = latin(`${bom}<\0h\0e\0a\0d\0>\0\xE9\0`);
        const res = await asDest(await stored(source), "document");
        expect(res.headers.get("content-type")).toBe("text/html");
        expect(await bytesOf(res)).toEqual(source);
      }
    });
  });
});

describe("runtime and routing", () => {
  test("every html file of a version gets the runtime; other files keep their bytes", async () => {
    const page = enc("<title>One</title>");
    const second = "<!doctype html><html><head><title>Two</title></head><body>two</body></html>";
    const { id } = await createArtifact(db, cfg, {
      owner: "bob", author: "bob", page,
      files: [{ path: "sub/second.html", data: enc(second) }, { path: "notes.txt", data: enc("<head>plain</head>") }],
    });
    const token = tokenFor(id, 1);
    const html = withoutStorage(await (await get(`/v/${token}/sub/second.html`)).text());
    expect(html).toContain('<head><script src="/_runtime/0.2.99.js"></script><title>Two</title>');
    expect(await (await get(`/v/${token}/notes.txt`)).text()).toBe("<head>plain</head>");
    const head = await get(`/v/${token}/sub/second.html`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  test("runtime served at 0.2.99", async () => {
    const res = await get("/_runtime/0.2.99.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    const source = await res.text();
    // A top-level window: its own parent, so the bridge has no shell to ask and `use` answers null at once.
    const win: { claude?: { use: (name: string) => Promise<unknown> }; addEventListener: () => void; location: { href: string }; parent?: unknown } =
      { addEventListener() {}, location: { href: "http://content.test/v/t/index.html" } };
    win.parent = win;
    new Function("window", source)(win);
    expect(source).toContain("RTCPeerConnection");
    expect(Object.isFrozen(win.claude)).toBe(true);
    expect(await win.claude!.use("db")).toBeNull();
  });

  test("the runtime is built once and the served bytes are that build", async () => {
    expect(await buildRuntime()).toBe(await buildRuntime());
    expect(await (await get("/_runtime/0.2.99.js")).text()).toBe(await buildRuntime());
  });

  test("runtime removes webrtc from the window, for good", async () => {
    const names = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate"];
    const win: Record<string, unknown> = {
      ...Object.fromEntries(names.map((n) => [n, class {}])), addEventListener() {}, location: { href: "http://content.test/v/t/index.html" },
    };
    win.parent = win;
    new Function("window", await buildRuntime())(win);
    for (const name of names) {
      expect(win[name]).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(win, name)).toMatchObject({ configurable: false, writable: false });
    }
  });

  test("unknown routes are 404 with the security headers", async () => {
    for (const path of ["/", "/v/", "/_runtime/0.2.97.js", "/index.html"]) {
      const res = await get(path);
      expect(res.status, path).toBe(404);
      expect(await errorCode(res)).toBe("not_found");
      expect(res.headers.get("content-security-policy")).toBe(CSP);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("methods other than GET and HEAD are 405", async () => {
    const id = await publishTwo();
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await get(`/v/${tokenFor(id, 1)}/index.html`, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(await errorCode(res)).toBe("method_not_allowed");
    }
  });
});

describe("CORS preflight", () => {
  const preflight = (path: string, requestHeaders?: string) =>
    get(path, {
      method: "OPTIONS",
      headers: {
        Origin: "null", "Access-Control-Request-Method": "GET",
        ...(requestHeaders === undefined ? {} : { "Access-Control-Request-Headers": requestHeaders }),
      },
    });

  test("page, blob and cdn routes answer a preflight without reading anything", async () => {
    // No token check and no lookup: a preflight returns no content, so it reveals nothing.
    for (const path of ["/v/not-a-token/data.json", "/_blob/0123456789abcdef0123456789abcdef", `/_cdn/${"a".repeat(64)}`]) {
      const res = await preflight(path, "x-requested-with, content-type");
      expect(res.status, path).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-methods")).toBe("GET, HEAD");
      expect(res.headers.get("access-control-allow-headers")).toBe("x-requested-with, content-type");
      expect(res.headers.get("access-control-max-age")).toBe("600");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await res.text()).toBe("");
    }
  });

  test("a malformed header list is not echoed", async () => {
    for (const bad of ["x-a;b", "x a", "x-a,,", "(x)", "x-a: 1"]) {
      const res = await preflight("/v/t/data.json", bad);
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-headers"), bad).toBeNull();
    }
    expect((await preflight("/v/t/data.json")).headers.get("access-control-allow-headers")).toBeNull();
  });

  test("OPTIONS elsewhere is still 405", async () => {
    for (const path of ["/_runtime/0.2.99.js", "/elsewhere"]) {
      const res = await preflight(path, "x-requested-with");
      expect(res.status, path).toBe(405);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});

describe("an anonymous render (RF3)", () => {
  const navigate = (h: (req: Request) => Promise<Response>, path: string) =>
    h(new Request(BASE + path, { headers: { "sec-fetch-dest": "document" } }));

  test("the owner's saved storage is in the page for the plain handler and never for the anonymous one", async () => {
    const id = await publishTwo();
    applyStorageOps(db, "bob", id, "local", null, [["set", "SECRET", "s3cret"]]);
    const path = `/v/${tokenFor(id, 1)}/`;
    expect(await (await navigate(contentHandler(db, cfg), path)).text()).toContain("s3cret");
    const anonymous = await navigate(contentHandler(db, cfg, { anonymous: true }), path);
    expect(anonymous.status).toBe(200);
    const html = await anonymous.text();
    expect(html).not.toContain("s3cret");
    expect(html).toContain("window.__folioStorage=");
  });

  test("a disabled owner's link is refused by the plain handler and served to the anonymous one", async () => {
    const id = await publishTwo();
    createAccount(db, { name: "bob", role: "member", adopt: true });
    updateAccount(db, "bob", { disabled: true });
    const path = `/v/${tokenFor(id, 1)}/`;
    expect((await navigate(contentHandler(db, cfg), path)).status).toBe(401);
    expect((await navigate(contentHandler(db, cfg, { anonymous: true }), path)).status).toBe(200);
  });
});
