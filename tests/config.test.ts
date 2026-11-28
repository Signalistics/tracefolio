import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SettingError, loadConfig, secretFor } from "../src/config.ts";

// Both secrets are always set here, so no test writes a token-secret file into the working directory.
const base = { FOLIO_TOKEN_SECRET: "s".repeat(32), FOLIO_ID_SECRET: "i".repeat(32), FOLIO_MODEL_SECRET: "m".repeat(32) };
const gateway = { ...base, FOLIO_AUTH: "gateway", FOLIO_GATEWAY_KEY: "k" };
const noBrowser = { which: () => null };

describe("loadConfig", () => {
  test("defaults suit a laptop", () => {
    const cfg = loadConfig(base);
    expect(cfg.auth).toBe("builtin");
    expect(cfg.trustProxy).toBe(false);
    expect(cfg.gatewayKey).toBeNull();
    expect(cfg.appPort).toBe(8796);
    expect(cfg.contentPort).toBe(8797);
    expect(cfg.dataDir).toBe(join(homedir(), ".local", "share", "folio"));
    expect(cfg.idSecret).toEqual(new TextEncoder().encode("i".repeat(32)));
    expect(cfg.tokenSecret).toEqual(new TextEncoder().encode("s".repeat(32)));
    expect(cfg.publicAppOrigin).toBe("http://localhost:8796");
    expect(cfg.publicContentOrigin).toBe("http://127.0.0.1:8797");
    expect(cfg.viewTokenTtlSec).toBe(43200);
    expect(cfg.limits).toEqual({
      pageBytes: 16 * 2 ** 20,
      textBytes: 16 * 2 ** 20,
      binaryBytes: 15 * 2 ** 20,
      videoBytes: 4 * 2 ** 30,
      filesPerVersion: 511,
      assetFiles: 1000,
      assetBytes: 20 * 2 ** 30,
    });
    expect(cfg.cdnAllowlist).toEqual([
      "cdnjs.cloudflare.com",
      "cdn.jsdelivr.net/npm/",
      "unpkg.com",
      "cdn.tailwindcss.com",
      "code.jquery.com",
      "fonts.googleapis.com",
      "fonts.gstatic.com",
    ]);
  });

  test("the data folder follows XDG_DATA_HOME, else ~/.local/share", () => {
    expect(loadConfig({ ...base, XDG_DATA_HOME: "/x/share" }).dataDir).toBe("/x/share/folio");
    expect(loadConfig({ ...base, XDG_DATA_HOME: "" }).dataDir).toBe(join(homedir(), ".local", "share", "folio"));
    expect(loadConfig({ ...base, XDG_DATA_HOME: "/x/share", FOLIO_DATA: "/y" }).dataDir).toBe("/y");
  });

  test("the app and the content port are on different hosts, so a cookie of one never reaches the other", () => {
    const cfg = loadConfig(base);
    expect(new URL(cfg.publicAppOrigin).hostname).not.toBe(new URL(cfg.publicContentOrigin).hostname);
  });

  test("origins follow the ports", () => {
    const cfg = loadConfig({ ...base, FOLIO_APP_PORT: "9000", FOLIO_CONTENT_PORT: "9001" });
    expect(cfg.publicAppOrigin).toBe("http://localhost:9000");
    expect(cfg.publicContentOrigin).toBe("http://127.0.0.1:9001");
  });

  test("gateway mode keeps its key", () => {
    const cfg = loadConfig(gateway);
    expect(cfg.auth).toBe("gateway");
    expect(cfg.gatewayKey).toBe("k");
  });

  test("gateway mode needs its key", () => {
    expect(() => loadConfig({ ...base, FOLIO_AUTH: "gateway" })).toThrow("FOLIO_GATEWAY_KEY is required");
    expect(() => loadConfig({ ...gateway, FOLIO_GATEWAY_KEY: "" })).toThrow("FOLIO_GATEWAY_KEY is required");
  });

  test("builtin mode needs no gateway key", () => {
    expect(loadConfig({ ...base, FOLIO_AUTH: "builtin" }).gatewayKey).toBeNull();
  });

  test("unknown auth mode refused", () => {
    expect(() => loadConfig({ ...base, FOLIO_AUTH: "ldap" })).toThrow(/"builtin" or "gateway"/);
  });

  test("FOLIO_TRUST_PROXY is exactly 1 or 0", () => {
    expect(loadConfig({ ...base, FOLIO_TRUST_PROXY: "1" }).trustProxy).toBe(true);
    expect(loadConfig({ ...base, FOLIO_TRUST_PROXY: "0" }).trustProxy).toBe(false);
    expect(loadConfig({ ...base, FOLIO_TRUST_PROXY: "" }).trustProxy).toBe(false);
    for (const bad of ["true", "yes", "2", " 1", "on"]) {
      expect(() => loadConfig({ ...base, FOLIO_TRUST_PROXY: bad })).toThrow(/FOLIO_TRUST_PROXY must be "1" or "0"/);
    }
  });

  test("builtin mode with a public origin off this machine must say whether a proxy is trusted", () => {
    const off = { ...base, FOLIO_PUBLIC_APP_ORIGIN: "https://folio.example", FOLIO_PUBLIC_CONTENT_ORIGIN: "https://content.example" };
    expect(() => loadConfig(off)).toThrow(/FOLIO_TRUST_PROXY=1 .*FOLIO_TRUST_PROXY=0/);
    expect(() => loadConfig({ ...base, FOLIO_PUBLIC_APP_ORIGIN: "http://203.0.113.7:8796" })).toThrow(/FOLIO_TRUST_PROXY/);
    expect(loadConfig({ ...off, FOLIO_TRUST_PROXY: "1" }).trustProxy).toBe(true);
    expect(loadConfig({ ...off, FOLIO_TRUST_PROXY: "0" }).trustProxy).toBe(false);
    // Loopback origins need no word on it.
    for (const local of ["http://localhost:8796", "http://127.0.0.1:9000", "http://127.1.2.3", "http://[::1]:8796"]) {
      expect(loadConfig({ ...base, FOLIO_PUBLIC_APP_ORIGIN: local }).trustProxy).toBe(false);
    }
    // Gateway mode has no built-in sign-in to throttle.
    expect(loadConfig({ ...gateway, FOLIO_PUBLIC_APP_ORIGIN: "https://folio.example", FOLIO_PUBLIC_CONTENT_ORIGIN: "https://content.example" }).trustProxy).toBe(false);
  });

  test("chrome found on the path", () => {
    const only = (name: string) => (cmd: string) => (cmd === name ? `/x/${name}` : null);
    expect(loadConfig(base, { which: only("chromium") }).chromePath).toBe("/x/chromium");
    expect(loadConfig(base, noBrowser).chromePath).toBeNull();
  });

  test("chrome is looked for in order, and FOLIO_CHROME wins", () => {
    const asked: string[] = [];
    const which = (cmd: string) => (asked.push(cmd), cmd === "google-chrome" || cmd === "chromium" ? `/x/${cmd}` : null);
    expect(loadConfig(base, { which }).chromePath).toBe("/x/google-chrome");
    expect(asked).toEqual(["google-chrome"]);
    expect(loadConfig({ ...base, FOLIO_CHROME: "/opt/chrome" }, { which: () => "/x/other" }).chromePath).toBe("/opt/chrome");
  });

  test("env overrides", () => {
    const cfg = loadConfig({
      ...gateway,
      FOLIO_DATA: "/tmp/x",
      FOLIO_APP_PORT: "0",
      FOLIO_CONTENT_PORT: "0",
      FOLIO_CHROME: "/opt/chrome",
      FOLIO_PUBLIC_APP_ORIGIN: "https://a.example",
      FOLIO_PUBLIC_CONTENT_ORIGIN: "https://c.example",
      FOLIO_LIMIT_VIDEO_BYTES: String(2 ** 20),
    });
    expect(cfg.dataDir).toBe("/tmp/x");
    expect(cfg.appPort).toBe(0);
    expect(cfg.contentPort).toBe(0);
    expect(cfg.chromePath).toBe("/opt/chrome");
    expect(cfg.publicAppOrigin).toBe("https://a.example");
    expect(cfg.publicContentOrigin).toBe("https://c.example");
    expect(cfg.limits.videoBytes).toBe(2 ** 20);
    expect(cfg.limits.pageBytes).toBe(16 * 2 ** 20);
  });

  test("a trailing slash on a public origin is dropped", () => {
    const cfg = loadConfig({
      ...base,
      FOLIO_TRUST_PROXY: "1",
      FOLIO_PUBLIC_APP_ORIGIN: "https://a.example/",
      FOLIO_PUBLIC_CONTENT_ORIGIN: "https://c.example:8797/",
    });
    expect(cfg.publicAppOrigin).toBe("https://a.example");
    expect(cfg.publicContentOrigin).toBe("https://c.example:8797");
  });

  test("the app and content origins must differ: a page is kept from the app only by its origin", () => {
    const both = (app: string, content: string) => () =>
      loadConfig({ ...gateway, FOLIO_PUBLIC_APP_ORIGIN: app, FOLIO_PUBLIC_CONTENT_ORIGIN: content });
    expect(both("https://a.example", "https://a.example")).toThrow(/FOLIO_PUBLIC_APP_ORIGIN and FOLIO_PUBLIC_CONTENT_ORIGIN must differ/);
    expect(both("https://a.example", "https://A.example:443/")).toThrow(/must differ/); // the same scheme, host and port
    expect(both("http://localhost:8796", "http://LOCALHOST:8796")).toThrow(/must differ/);
    expect(both("https://a.example", "https://a.example/content")).toThrow(/must differ/); // a path is not another origin
    // Another port or another host is another origin.
    expect(both("https://a.example", "https://a.example:8443")().publicContentOrigin).toBe("https://a.example:8443");
    expect(both("https://a.example", "https://c.example")().publicContentOrigin).toBe("https://c.example");
    // The defaults differ.
    expect(loadConfig(base).publicContentOrigin).not.toBe(loadConfig(base).publicAppOrigin);
  });

  test("the app and content origins are both https or both http: the frame would be refused as mixed content", () => {
    const both = (app: string, content: string) => () =>
      loadConfig({ ...gateway, FOLIO_PUBLIC_APP_ORIGIN: app, FOLIO_PUBLIC_CONTENT_ORIGIN: content });
    expect(both("https://a.example", "http://c.example")).toThrow(/both https or both http/);
    expect(both("http://a.example", "https://c.example")).toThrow(/both https or both http/);
    expect(both("https://a.example", "http://127.0.0.1:8797")).toThrow(/both https or both http/);
    expect(both("http://a.example", "http://c.example")().publicAppOrigin).toBe("http://a.example");
  });

  test("a public origin that is not a URL is refused, naming the setting", () => {
    const content = (value: string) => () => loadConfig({ ...gateway, FOLIO_PUBLIC_CONTENT_ORIGIN: value });
    expect(content("content.example")).toThrow(/FOLIO_PUBLIC_CONTENT_ORIGIN must be a URL/);
    expect(() => loadConfig({ ...gateway, FOLIO_PUBLIC_APP_ORIGIN: "folio" })).toThrow(/FOLIO_PUBLIC_APP_ORIGIN must be a URL/);
    expect(content("ftp://content.example")).toThrow(/FOLIO_PUBLIC_CONTENT_ORIGIN must be an http or https URL/);
  });

  test("every setting it refuses is a SettingError, so a start can tell a bad setting from a bug", () => {
    const refusals: Record<string, string>[] = [
      { ...base, FOLIO_AUTH: "ldap" },
      { ...base, FOLIO_AUTH: "gateway" },
      { ...base, FOLIO_APP_PORT: "x" },
      { ...base, FOLIO_APP_PORT: "70000" },
      { ...base, FOLIO_TRUST_PROXY: "yes" },
      { ...base, FOLIO_PUBLIC_APP_ORIGIN: "https://folio.example", FOLIO_PUBLIC_CONTENT_ORIGIN: "https://c.example" },
      { ...base, FOLIO_PUBLIC_APP_ORIGIN: "not a url" },
      { ...base, FOLIO_TOKEN_SECRET: "short" },
      { ...gateway, FOLIO_PUBLIC_CONTENT_ORIGIN: "http://localhost:8796" },
    ];
    for (const env of refusals) expect(() => loadConfig(env)).toThrow(SettingError);
  });

  test("short token secret throws", () => {
    expect(() => loadConfig({ FOLIO_TOKEN_SECRET: "s".repeat(31) })).toThrow(/FOLIO_TOKEN_SECRET/);
  });

  test("token secret length is counted in UTF-8 bytes", () => {
    // 16 two-byte characters = 32 bytes
    expect(loadConfig({ ...base, FOLIO_TOKEN_SECRET: "é".repeat(16) }).tokenSecret.length).toBe(32);
  });

  test("malformed numbers are refused, not coerced", () => {
    expect(() => loadConfig({ ...base, FOLIO_APP_PORT: "80abc" })).toThrow(/FOLIO_APP_PORT/);
    expect(() => loadConfig({ ...base, FOLIO_APP_PORT: "70000" })).toThrow(/FOLIO_APP_PORT/);
    expect(() => loadConfig({ ...base, FOLIO_LIMIT_PAGE_BYTES: "-1" })).toThrow(/FOLIO_LIMIT_PAGE_BYTES/);
    expect(() => loadConfig({ ...base, FOLIO_LIMIT_FILES_PER_VERSION: "1.5" })).toThrow(
      /FOLIO_LIMIT_FILES_PER_VERSION/,
    );
  });

  test("zero limits are refused, zero ports are allowed", () => {
    expect(() => loadConfig({ ...base, FOLIO_LIMIT_PAGE_BYTES: "0" })).toThrow(/FOLIO_LIMIT_PAGE_BYTES/);
    expect(() => loadConfig({ ...base, FOLIO_LIMIT_FILES_PER_VERSION: "0" })).toThrow(
      /FOLIO_LIMIT_FILES_PER_VERSION/,
    );
    expect(loadConfig({ ...base, FOLIO_LIMIT_PAGE_BYTES: "1" }).limits.pageBytes).toBe(1);
    const cfg = loadConfig({ ...base, FOLIO_APP_PORT: "0", FOLIO_CONTENT_PORT: "0" });
    expect([cfg.appPort, cfg.contentPort]).toEqual([0, 0]);
  });

  test("view token ttl", () => {
    expect(loadConfig({ ...base, FOLIO_VIEW_TOKEN_TTL: "1" }).viewTokenTtlSec).toBe(1);
    expect(() => loadConfig({ ...base, FOLIO_VIEW_TOKEN_TTL: "0" })).toThrow(/FOLIO_VIEW_TOKEN_TTL/);
    expect(() => loadConfig({ ...base, FOLIO_VIEW_TOKEN_TTL: "1h" })).toThrow(/FOLIO_VIEW_TOKEN_TTL/);
  });
});

describe("secretFor", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "folio-secret-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const token = (env: Record<string, string> = {}) => secretFor(dir, env, "FOLIO_TOKEN_SECRET", "token-secret");

  test("secret made once", () => {
    const first = token();
    const file = join(dir, "token-secret");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toMatch(/^[0-9a-f]{64}$/);
    expect(first.length).toBeGreaterThanOrEqual(32);
    expect(token()).toEqual(first);
  });

  test("a missing data directory is made private", () => {
    const nested = join(dir, "a", "b");
    secretFor(nested, {}, "FOLIO_TOKEN_SECRET", "token-secret");
    expect(statSync(nested).mode & 0o777).toBe(0o700);
  });

  test("the env value wins and no file is written", () => {
    expect(token({ FOLIO_TOKEN_SECRET: "e".repeat(40) })).toEqual(new TextEncoder().encode("e".repeat(40)));
    expect(existsSync(join(dir, "token-secret"))).toBe(false);
  });

  test("a short env value is refused, not replaced by the file", () => {
    expect(() => token({ FOLIO_TOKEN_SECRET: "short" })).toThrow(/FOLIO_TOKEN_SECRET/);
    expect(existsSync(join(dir, "token-secret"))).toBe(false);
  });

  test("a damaged secret file is refused, not regenerated", async () => {
    await Bun.write(join(dir, "token-secret"), "tiny");
    expect(() => token()).toThrow(/token-secret must be at least 32 bytes/);
  });

  test("loadConfig makes both secrets in its data directory, and they differ", () => {
    const cfg = loadConfig({ FOLIO_DATA: dir });
    expect(cfg.tokenSecret).toEqual(token());
    expect(cfg.idSecret).toEqual(secretFor(dir, {}, "FOLIO_ID_SECRET", "id-secret"));
    expect(statSync(join(dir, "id-secret")).mode & 0o777).toBe(0o600);
    expect(cfg.idSecret).not.toEqual(cfg.tokenSecret);
  });

  test("an env id secret is independent of the token secret", () => {
    const cfg = loadConfig({ FOLIO_DATA: dir, FOLIO_ID_SECRET: "j".repeat(32) });
    expect(cfg.idSecret).toEqual(new TextEncoder().encode("j".repeat(32)));
    expect(existsSync(join(dir, "id-secret"))).toBe(false);
    expect(existsSync(join(dir, "token-secret"))).toBe(true);
  });

  test("the model secret is made like the others, in its own file, and differs from them", () => {
    const cfg = loadConfig({ FOLIO_DATA: dir });
    expect(cfg.modelSecret).toEqual(secretFor(dir, {}, "FOLIO_MODEL_SECRET", "model-secrets.key"));
    expect(statSync(join(dir, "model-secrets.key")).mode & 0o777).toBe(0o600);
    expect(cfg.modelSecret).not.toEqual(cfg.idSecret);
    expect(cfg.modelSecret).not.toEqual(cfg.tokenSecret);
  });

  test("an env model secret wins and no file is written; a short one is refused", () => {
    const cfg = loadConfig({ FOLIO_DATA: dir, FOLIO_MODEL_SECRET: "k".repeat(32) });
    expect(cfg.modelSecret).toEqual(new TextEncoder().encode("k".repeat(32)));
    expect(existsSync(join(dir, "model-secrets.key"))).toBe(false);
    expect(() => loadConfig({ ...base, FOLIO_MODEL_SECRET: "x" })).toThrow(/FOLIO_MODEL_SECRET/);
  });

  test("a short FOLIO_ID_SECRET is refused", () => {
    expect(() => loadConfig({ ...base, FOLIO_ID_SECRET: "x" })).toThrow(/FOLIO_ID_SECRET/);
  });
});

// A bad setting stops the server, and folio-admin, with one line naming it: no stack trace, exit 1.
describe("a bad setting at start", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "folio-badsetting-"));
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  const runEntry = async (entry: string, args: string[], env: Record<string, string>) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", entry), ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: home, XDG_DATA_HOME: join(home, "share"), ...env }, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { out, err, code };
  };

  for (const [entry, args] of [["server.ts", []], ["admin.ts", ["token", "list"]]] as const) {
    test(`${entry} prints "folio: <message>" and exits 1`, async () => {
      expect(await runEntry(entry, [...args], { FOLIO_AUTH: "ldap" })).toEqual({
        out: "", err: 'folio: FOLIO_AUTH must be "builtin" or "gateway", got "ldap"\n', code: 1,
      });
      const mixed = await runEntry(entry, [...args], { FOLIO_PUBLIC_APP_ORIGIN: "http://localhost:8796", FOLIO_PUBLIC_CONTENT_ORIGIN: "http://localhost:8796" });
      expect(mixed.code).toBe(1);
      expect(mixed.out).toBe("");
      expect(mixed.err).toMatch(/^folio: FOLIO_PUBLIC_APP_ORIGIN and FOLIO_PUBLIC_CONTENT_ORIGIN must differ, but both are http:\/\/localhost:8796: [^\n]*\n$/);
    });
  }
});
