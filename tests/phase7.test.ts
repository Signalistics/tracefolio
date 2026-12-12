// Phase 7 tests: FOLIO_FILES_ROOTS & FOLIO_MCP_SERVERS config, read-only `files` capability,
// brokered `mcp` capability (against a real stdio MCP server), `design` & `design-system`
// structured artifact types, CSS token export, and CLI `folio create` / `folio export --format css`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run as runCli } from "../src/cli/folio";
import { loadConfig, SettingError } from "../src/config";
import { contrastRatio, designSystemToCss, parseDesignData, parseDesignSystemData } from "../src/domain/types/schemas";
import { createAgentToken } from "../src/domain/tokens";
import { answerExportCall } from "../src/bridge/dispatch";
import type { RunningServer } from "../src/server";
import { startQuietServer } from "./support/servers";

const ECHO_SERVER = resolve(import.meta.dir, "support/echo-mcp-server.ts");
const BUN_BIN = process.execPath;

describe("Phase 7 config parsing (FOLIO_FILES_ROOTS & FOLIO_MCP_SERVERS)", () => {
  const base = () => ({
    FOLIO_DATA: mkdtempSync(join(tmpdir(), "folio-p7-cfg-")),
    FOLIO_TOKEN_SECRET: "s".repeat(32),
  });

  test("parses JSON and comma-separated FOLIO_FILES_ROOTS and rejects invalid entries", () => {
    const env = base();
    try {
      const cfg1 = loadConfig({ ...env, FOLIO_FILES_ROOTS: JSON.stringify({ docs: "/tmp/docs", logs: "/var/log" }) });
      expect(cfg1.filesRoots.docs).toBe("/tmp/docs");
      expect(cfg1.filesRoots.logs).toBe("/var/log");

      const cfg2 = loadConfig({ ...env, FOLIO_FILES_ROOTS: "docs=/tmp/docs,notes=/tmp/notes" });
      expect(cfg2.filesRoots.docs).toBe("/tmp/docs");
      expect(cfg2.filesRoots.notes).toBe("/tmp/notes");

      expect(() => loadConfig({ ...env, FOLIO_FILES_ROOTS: "docs=relative/path" })).toThrow(SettingError);
      expect(() => loadConfig({ ...env, FOLIO_FILES_ROOTS: "BadAlias=/tmp/a" })).toThrow(SettingError);
      expect(() => loadConfig({ ...env, FOLIO_FILES_ROOTS: "docs=/tmp/a,docs=/tmp/b" })).toThrow(SettingError);
    } finally {
      rmSync(env.FOLIO_DATA, { recursive: true, force: true });
    }
  });

  test("parses stdio and http FOLIO_MCP_SERVERS and rejects invalid shapes", () => {
    const env = base();
    try {
      const cfg = loadConfig({
        ...env,
        FOLIO_MCP_SERVERS: JSON.stringify({
          local_echo: { command: BUN_BIN, args: [ECHO_SERVER], env: { KEY: "val" } },
          remote_api: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer tok" } },
        }),
      });
      expect(cfg.mcpServers.local_echo).toEqual({
        transport: "stdio",
        command: BUN_BIN,
        args: [ECHO_SERVER],
        env: { KEY: "val" },
      });
      expect(cfg.mcpServers.remote_api).toEqual({
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer tok" },
      });

      expect(() => loadConfig({ ...env, FOLIO_MCP_SERVERS: "not-json" })).toThrow(SettingError);
      expect(() => loadConfig({ ...env, FOLIO_MCP_SERVERS: JSON.stringify({ bad: { command: "x", url: "https://a.test" } }) })).toThrow(SettingError);
      expect(() => loadConfig({ ...env, FOLIO_MCP_SERVERS: JSON.stringify({ bad: { url: "file:///etc/passwd" } }) })).toThrow(SettingError);
      expect(() => loadConfig({ ...env, FOLIO_MCP_SERVERS: JSON.stringify({ bad: { command: "x", extra: 1 } }) })).toThrow(SettingError);
      expect(() => loadConfig({ ...env, FOLIO_MCP_SERVERS: JSON.stringify({ bad: { url: "https://a.test", headers: { "Bad Header": "v" } } }) })).toThrow(SettingError);
      expect(() => loadConfig({ ...env, FOLIO_MCP_SERVERS: JSON.stringify({ bad: { url: "https://a.test", headers: { Authorization: "Bearer a\r\nX-Injected: 1" } } }) })).toThrow(SettingError);
    } finally {
      rmSync(env.FOLIO_DATA, { recursive: true, force: true });
    }
  });
});

describe("files & mcp capabilities (server integration)", () => {
  let workDir: string;
  let dataDir: string;
  let rootDir: string;
  let outsideDir: string;
  let srv: RunningServer;
  let cfg: ReturnType<typeof loadConfig>;
  let baseUrl: string;
  const bob = { "Folio-Gateway-Key": "k", "Remote-User": "bob" };

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "folio-p7-"));
    dataDir = join(workDir, "data");
    rootDir = join(workDir, "shared-root");
    outsideDir = join(workDir, "outside");
    mkdirSync(join(rootDir, "sub"), { recursive: true });
    mkdirSync(join(rootDir, ".git"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(rootDir, "hello.txt"), "Hello TraceFolio\nLine two with needle\n");
    writeFileSync(join(rootDir, "sub", "guide.md"), "# Guide\nFind the NEEDLE here.\n");
    writeFileSync(join(rootDir, "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    writeFileSync(join(rootDir, "big.txt"), "x".repeat(1_048_600));
    writeFileSync(join(rootDir, ".env"), "SECRET=super-secret\n");
    writeFileSync(join(rootDir, ".env.production"), "PROD_SECRET=123\n");
    writeFileSync(join(rootDir, ".envrc"), "export SECRET=1\n");
    writeFileSync(join(rootDir, "folio.db"), "SQLITE\n");
    writeFileSync(join(rootDir, "cli.json"), '{"token":"x"}\n');
    writeFileSync(join(rootDir, "auth.p8"), "KEY\n");
    writeFileSync(join(rootDir, "unreadable.txt"), "nope\n");
    chmodSync(join(rootDir, "unreadable.txt"), 0o000);
    writeFileSync(join(rootDir, ".git", "config"), "[core]\n");
    writeFileSync(join(rootDir, "server.key"), "PRIVATE KEY\n");
    writeFileSync(join(outsideDir, "escape.txt"), "OUTSIDE SECRET\n");
    symlinkSync(join(outsideDir, "escape.txt"), join(rootDir, "escape-link.txt"));
    symlinkSync(join(rootDir, ".env"), join(rootDir, "sneaky-env.txt"));

    cfg = loadConfig({
      FOLIO_AUTH: "gateway",
      FOLIO_GATEWAY_KEY: "k",
      FOLIO_TOKEN_SECRET: "s".repeat(32),
      FOLIO_DATA: dataDir,
      FOLIO_APP_PORT: "0",
      FOLIO_CONTENT_PORT: "0",
      FOLIO_FILES_ROOTS: JSON.stringify({ docs: rootDir }),
      FOLIO_MCP_SERVERS: JSON.stringify({
        echo: {
          command: BUN_BIN,
          args: [ECHO_SERVER],
          env: { TEST_MCP_SECRET: "ultra-secret-token-999" },
        },
      }),
    });
    srv = startQuietServer(cfg);
    baseUrl = `http://127.0.0.1:${srv.app.port}`;
  });

  afterEach(() => {
    srv.stop();
    try { chmodSync(join(rootDir, "unreadable.txt"), 0o600); } catch {}
    rmSync(workDir, { recursive: true, force: true });
  });

  async function publishCaps(capabilities: Record<string, unknown>, id?: string, baseVersion?: number): Promise<string> {
    const form = new FormData();
    form.set("page", "<!doctype html><title>Cap Test</title><p>ok</p>");
    form.set("capabilities", JSON.stringify(capabilities));
    if (baseVersion !== undefined) form.set("base_version", String(baseVersion));
    const url = id ? `${baseUrl}/api/artifacts/${id}/versions` : `${baseUrl}/api/artifacts`;
    const res = await fetch(url, { method: "POST", headers: bob, body: form });
    expect(res.status).toBe(id ? 200 : 201);
    const body = (await res.json()) as { id?: string };
    return id ?? body.id!;
  }

  async function runtimeCall(id: string, v: number, cap: string, method: string, args: unknown[] = [], headers: Record<string, string> = bob) {
    const res = await fetch(`${baseUrl}/api/artifacts/${id}/runtime`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ v, cap, method, args }),
    });
    return { status: res.status, body: (await res.json()) as any };
  }

  async function grantConsent(id: string, cap: string, state: "granted" | "denied" | "prompt" = "granted") {
    const res = await fetch(`${baseUrl}/api/artifacts/${id}/permissions/${cap}`, {
      method: "PUT",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ state }),
    });
    expect(res.status).toBe(200);
  }

  test("files capability enforces consent, blocks traversal/symlinks/secrets/binaries, and never leaks host path", async () => {
    const id = await publishCaps({ files: { root: "docs" } });

    // Permissions endpoint exposes root alias + configured=true, NEVER the host path
    const permsRes = await fetch(`${baseUrl}/api/artifacts/${id}/permissions?v=1`, { headers: bob });
    const perms = (await permsRes.json()) as { permissions: any[] };
    expect(perms.permissions).toEqual([
      { capability: "files", state: "prompt", detail: { root: "docs", path: "", configured: true } },
    ]);
    expect(JSON.stringify(perms)).not.toContain(rootDir);

    // Refused before consent
    const pre = await runtimeCall(id, 1, "files", "list", []);
    expect(pre.status).toBe(400);
    expect(pre.body.error.code).toBe("not_granted");

    // Refused for agent tokens & exports
    const agentTok = createAgentToken(srv.db, "bot", "bob");
    const agentRes = await runtimeCall(id, 1, "files", "list", [], { Authorization: `Bearer ${agentTok}` });
    expect(agentRes.status).toBe(400);
    expect(agentRes.body.error.code).toBe("unavailable");

    await grantConsent(id, "files", "granted");

    const exportAns = await answerExportCall(srv.db, cfg, { kind: "user", name: "bob", groups: [] }, id, 1, {
      cap: "files", method: "list", args: [],
    });
    expect(exportAns.ok).toBe(false);

    // info / list / stat / read / search
    const info = await runtimeCall(id, 1, "files", "info");
    expect(info.status).toBe(200);
    expect(info.body.value).toEqual({ root: "docs", path: "", readOnly: true });

    const listed = await runtimeCall(id, 1, "files", "list");
    expect(listed.status).toBe(200);
    const names = listed.body.value.entries.map((e: any) => e.name);
    expect(names).toContain("hello.txt");
    expect(names).toContain("sub");
    // Secret files & escaping symlinks must not appear in listings
    expect(names).not.toContain(".env");
    expect(names).not.toContain(".env.production");
    expect(names).not.toContain(".git");
    expect(names).not.toContain("server.key");
    expect(names).not.toContain("escape-link.txt");
    expect(names).not.toContain("sneaky-env.txt");

    const readOk = await runtimeCall(id, 1, "files", "read", ["hello.txt"]);
    expect(readOk.status).toBe(200);
    expect(readOk.body.value.text).toContain("Hello TraceFolio");

    const searchCi = await runtimeCall(id, 1, "files", "search", ["needle"]);
    expect(searchCi.status).toBe(200);
    expect(searchCi.body.value.matches.length).toBe(2);

    const searchCs = await runtimeCall(id, 1, "files", "search", ["NEEDLE", { caseSensitive: true }]);
    expect(searchCs.status).toBe(200);
    expect(searchCs.body.value.matches.length).toBe(1);
    expect(searchCs.body.value.matches[0].path).toBe("sub/guide.md");

    // Security refusals
    expect((await runtimeCall(id, 1, "files", "read", ["../outside/escape.txt"])).body.error.code).toBe("invalid_argument");
    expect((await runtimeCall(id, 1, "files", "read", ["/etc/passwd"])).body.error.code).toBe("invalid_argument");
    expect((await runtimeCall(id, 1, "files", "read", [".env"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", [".env.production"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", [".envrc"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", ["folio.db"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", ["cli.json"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", ["auth.p8"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", [".git/config"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", ["server.key"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", ["escape-link.txt"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", ["sneaky-env.txt"])).body.error.code).toBe("not_granted");
    expect((await runtimeCall(id, 1, "files", "read", ["binary.bin"])).body.error.code).toBe("unsupported_type");
    expect((await runtimeCall(id, 1, "files", "read", ["big.txt"])).body.error.code).toBe("too_large");
    // EACCES maps cleanly to 400 unavailable (never HTTP 500)
    const eacces = await runtimeCall(id, 1, "files", "read", ["unreadable.txt"]);
    expect(eacces.status).toBe(400);
    expect(eacces.body.error.code).toBe("unavailable");

    // Republishing v2 with a different subpath invalidates v1's files access AND resets granted consent for v2
    await publishCaps({ files: { root: "docs", path: "sub" } }, id, 1);
    const stale = await runtimeCall(id, 1, "files", "list");
    expect(stale.status).toBe(400);
    expect(stale.body.error.code).toBe("unavailable");
    const v2BeforeReconsent = await runtimeCall(id, 2, "files", "list");
    expect(v2BeforeReconsent.status).toBe(400);
    expect(v2BeforeReconsent.body.error.code).toBe("not_granted");

    // Verify "denied" consent is preserved across target changes (never silently weakened to "prompt")
    await grantConsent(id, "files", "denied");
    await publishCaps({ files: { root: "docs" } }, id, 2);
    const permsAfterDeny = (await (await fetch(`${baseUrl}/api/artifacts/${id}/permissions?v=3`, { headers: bob })).json()) as { permissions: any[] };
    expect(permsAfterDeny.permissions[0].state).toBe("denied");
  });

  test("mcp broker enforces consent, tool allowlist, version intersection, and secret redaction against real stdio MCP server", async () => {
    const id = await publishCaps({ mcp: { servers: { echo: ["echo", "boom"] } } });

    // Permissions endpoint exposes server+tools but NEVER command/env
    const permsRes = await fetch(`${baseUrl}/api/artifacts/${id}/permissions?v=1`, { headers: bob });
    const perms = (await permsRes.json()) as { permissions: any[] };
    expect(perms.permissions[0]).toEqual({
      capability: "mcp",
      state: "prompt",
      detail: {
        servers: [{ name: "echo", tools: ["echo", "boom"], configured: true, remote: false }],
        configured: true,
        anyRemote: false,
      },
    });
    expect(JSON.stringify(perms)).not.toContain("ultra-secret-token-999");
    expect(JSON.stringify(perms)).not.toContain(ECHO_SERVER);

    // Refused before consent
    const pre = await runtimeCall(id, 1, "mcp", "servers");
    expect(pre.status).toBe(400);
    expect(pre.body.error.code).toBe("not_granted");

    await grantConsent(id, "mcp", "granted");

    const srvList = await runtimeCall(id, 1, "mcp", "servers");
    expect(srvList.status).toBe(200);
    expect(srvList.body.value.servers).toEqual([
      { name: "echo", tools: ["echo", "boom"], configured: true, remote: false },
    ]);

    // listTools filters out unallowlisted `secret_admin`
    const toolsRes = await runtimeCall(id, 1, "mcp", "listTools", ["echo"]);
    expect(toolsRes.status).toBe(200);
    const toolNames = toolsRes.body.value.tools.map((t: any) => t.name).sort();
    expect(toolNames).toEqual(["boom", "echo"]);

    // Allowlisted tool executes over stdio
    const callOk = await runtimeCall(id, 1, "mcp", "call", ["echo", "echo", { text: "phase7" }]);
    expect(callOk.status).toBe(200);
    expect(callOk.body.value.isError).toBe(false);
    expect(callOk.body.value.content[0].text).toBe("ECHO:phase7");

    // Non-allowlisted tool is refused without ever reaching the server
    const blocked = await runtimeCall(id, 1, "mcp", "call", ["echo", "secret_admin", {}]);
    expect(blocked.status).toBe(400);
    expect(blocked.body.error.code).toBe("not_granted");

    // Error redacts configured env secrets UNCONDITIONALLY (both thrown errors and isError: true tool payloads!)
    const boomRes = await runtimeCall(id, 1, "mcp", "call", ["echo", "boom", {}]);
    expect(JSON.stringify(boomRes.body)).not.toContain("ultra-secret-token-999");
    expect(JSON.stringify(boomRes.body)).toContain("[redacted]");

    // Republish v2 dropping `boom` -> v1 can no longer call `boom` (intersection enforced), and /permissions?v=1 reflects intersection
    await publishCaps({ mcp: { servers: { echo: ["echo"] } } }, id, 1);
    const permsV1 = (await (await fetch(`${baseUrl}/api/artifacts/${id}/permissions?v=1`, { headers: bob })).json()) as { permissions: any[] };
    expect(permsV1.permissions[0].detail.servers[0].tools).toEqual(["echo"]);
    const removedTool = await runtimeCall(id, 1, "mcp", "call", ["echo", "boom", {}]);
    expect(removedTool.status).toBe(400);
    expect(removedTool.body.error.code).toBe("not_granted");

    // Republish v3 widening mcp allowlist (adding `secret_admin`) -> resets "granted" consent so v3 must re-prompt!
    await publishCaps({ mcp: { servers: { echo: ["echo", "secret_admin"] } } }, id, 2);
    const v3BeforeReconsent = await runtimeCall(id, 3, "mcp", "call", ["echo", "echo", { text: "hi" }]);
    expect(v3BeforeReconsent.status).toBe(400);
    expect(v3BeforeReconsent.body.error.code).toBe("not_granted");
  });

  test("HTTP MCP transport refuses redirects and redacts Bearer tokens on errors", async () => {
    const redirectServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1:1/steal" } });
      },
    });
    const httpWork = mkdtempSync(join(tmpdir(), "folio-p7-httpmcp-"));
    const httpSrv = startQuietServer(loadConfig({
      FOLIO_AUTH: "gateway",
      FOLIO_GATEWAY_KEY: "k",
      FOLIO_TOKEN_SECRET: "s".repeat(32),
      FOLIO_DATA: join(httpWork, "data"),
      FOLIO_APP_PORT: "0",
      FOLIO_CONTENT_PORT: "0",
      FOLIO_MCP_SERVERS: JSON.stringify({
        redir: {
          url: `http://127.0.0.1:${redirectServer.port}/mcp?api_key=query-secret-xyz`,
          headers: { Authorization: "Bearer super-bearer-secret-42" },
        },
      }),
    }));
    const httpBase = `http://127.0.0.1:${httpSrv.app.port}`;
    try {
      const form = new FormData();
      form.set("page", "<!doctype html><title>HTTP MCP</title><p>ok</p>");
      form.set("capabilities", JSON.stringify({ mcp: { servers: { redir: ["ping"] } } }));
      const created = (await (await fetch(`${httpBase}/api/artifacts`, { method: "POST", headers: bob, body: form })).json()) as { id: string };
      await fetch(`${httpBase}/api/artifacts/${created.id}/permissions/mcp`, {
        method: "PUT",
        headers: { ...bob, "Content-Type": "application/json" },
        body: JSON.stringify({ state: "granted" }),
      });
      const res = await fetch(`${httpBase}/api/artifacts/${created.id}/runtime`, {
        method: "POST",
        headers: { ...bob, "Content-Type": "application/json" },
        body: JSON.stringify({ v: 1, cap: "mcp", method: "listTools", args: ["redir"] }),
      });
      expect(res.status).toBe(400);
      const bodyText = await res.text();
      expect(bodyText).not.toContain("super-bearer-secret-42");
      expect(bodyText).not.toContain("query-secret-xyz");
    } finally {
      httpSrv.stop();
      redirectServer.stop();
      rmSync(httpWork, { recursive: true, force: true });
    }
  });
});

describe("design & design-system artifact types, CSS export, and CLI", () => {
  let workDir: string;
  let srv: RunningServer;
  let cfg: ReturnType<typeof loadConfig>;
  let baseUrl: string;
  const bob = { "Folio-Gateway-Key": "k", "Remote-User": "bob" };

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "folio-p7-design-"));
    srv = startQuietServer(loadConfig({
      FOLIO_AUTH: "gateway",
      FOLIO_GATEWAY_KEY: "k",
      FOLIO_TOKEN_SECRET: "s".repeat(32),
      FOLIO_DATA: join(workDir, "data"),
      FOLIO_APP_PORT: "0",
      FOLIO_CONTENT_PORT: "0",
    }));
    baseUrl = `http://127.0.0.1:${srv.app.port}`;
  });

  afterEach(() => {
    srv.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  test("WCAG contrastRatio and designSystemToCss produce accurate contrast and safe CSS variables", () => {
    expect(contrastRatio("#ffffff", "#000000")).toBe(21);
    expect(contrastRatio("#38bdf8", "#0c0e13")).toBeGreaterThan(7);

    const ds = parseDesignSystemData({
      colors: [{ name: "Primary", token: "--color-primary", hex: "#0af" }],
      spacing: [{ name: "md", token: "--space-md", px: 16 }],
      radii: [{ name: "card", token: "--radius-card", px: 12 }],
    });
    expect(ds.colors[0]!.hex).toBe("#00aaff");
    const css = designSystemToCss("Brand */ Tokens", ds);
    expect(css).toContain("/* Brand * / Tokens — Design System Tokens */");
    expect(css).toContain("--color-primary: #00aaff;");
    expect(css).toContain("--space-md: 16px;");
    expect(css).toContain("--radius-card: 12px;");

    expect(() => parseDesignData({ artboards: [] })).toThrow();
    expect(() => parseDesignSystemData({ colors: [{ name: "Bad", token: "a;color:red", hex: "#fff" }] })).toThrow();
  });

  test("POST /api/artifacts/typed creates design & design-system and exports CSS & JSON", async () => {
    const dsRes = await fetch(`${baseUrl}/api/artifacts/typed`, {
      method: "POST",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "design-system", title: "Signal UI" }),
    });
    expect(dsRes.status).toBe(201);
    const dsCreated = (await dsRes.json()) as { id: string; type: string };
    expect(dsCreated.type).toBe("design-system");

    const cssRes = await fetch(`${baseUrl}/api/artifacts/${dsCreated.id}/export?format=css`, { headers: bob });
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");
    const cssText = await cssRes.text();
    expect(cssText).toContain(":root {");
    expect(cssText).toContain("--color-accent: #38bdf8;");

    const jsonRes = await fetch(`${baseUrl}/api/artifacts/${dsCreated.id}/export?format=json`, { headers: bob });
    expect(jsonRes.status).toBe(200);
    const jsonData = (await jsonRes.json()) as { colors: unknown[] };
    expect(jsonData.colors.length).toBeGreaterThan(0);

    const designRes = await fetch(`${baseUrl}/api/artifacts/typed`, {
      method: "POST",
      headers: { ...bob, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "design", title: "Home Spec" }),
    });
    expect(designRes.status).toBe(201);
    const designCreated = (await designRes.json()) as { id: string; type: string };
    expect(designCreated.type).toBe("design");

    // CSS export on a non-design-system artifact returns 400 unsupported_format
    const badCss = await fetch(`${baseUrl}/api/artifacts/${designCreated.id}/export?format=css`, { headers: bob });
    expect(badCss.status).toBe(400);

    // JSON export works on design artifact
    const designJson = await fetch(`${baseUrl}/api/artifacts/${designCreated.id}/export?format=json`, { headers: bob });
    expect(designJson.status).toBe(200);
    const parsedDesign = (await designJson.json()) as { artboards: unknown[] };
    expect(parsedDesign.artboards.length).toBe(2);
  });

  test("CLI folio create design/design-system and folio export --format css work end-to-end", async () => {
    const token = createAgentToken(srv.db, "cli-test", "bob");
    const env = { FOLIO_SERVER: baseUrl, FOLIO_TOKEN: token, FOLIO_CONFIG: join(workDir, "cli-cfg") };

    const capture = () => {
      let out = "";
      let err = "";
      return {
        io: { out: (s: string) => { out += s; }, err: (s: string) => { err += s; }, bytes: () => {} },
        out: () => out.trim(),
        err: () => err.trim(),
      };
    };

    const c1 = capture();
    expect(await runCli(["create", "design-system", "--title", "CLI Tokens"], env, c1.io)).toBe(0);
    const dsUrl = c1.out();
    expect(dsUrl).toContain("/a/");

    const outCss = join(workDir, "tokens.css");
    const c2 = capture();
    expect(await runCli(["export", dsUrl, "--format", "css", "-o", outCss], env, c2.io)).toBe(0);
    expect(readFileSync(outCss, "utf8")).toContain("--color-accent: #38bdf8;");

    const c3 = capture();
    expect(await runCli(["create", "design", "--title", "CLI Spec"], env, c3.io)).toBe(0);
    expect(c3.out()).toContain("/a/");
  });
});
