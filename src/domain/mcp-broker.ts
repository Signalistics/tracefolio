// Domain: admin-configured MCP server broker for artifacts declaring `capabilities.mcp`.
// Artifacts must declare explicit per-server tool allowlists (no wildcards). Every call checks
// per-viewer consent, intersects viewed and current version allowlists, enforces concurrency,
// timeout, abort cleanup, no-redirect bounded HTTP fetches, isolated stdio environments, and
// recursive secret redaction across errors and tool outputs.
import type { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MCP_SERVER_VERSION } from "../cli/mcp";
import type { Config, McpServerConfig } from "../config";
import { getVersion } from "./artifacts";
import { configOf } from "./capabilities";
import { SAFE_CAP_ALIAS } from "./files/rules";
import type { Viewer } from "./identity";
import { intersectAllowlists, MCP_LIMITS, parseAllowlist, TOOL_NAME } from "./mcp/rules";
import { isRemote } from "./models/catalog";
import { getConsent } from "./permissions";
import { isObject } from "./values";

export { MCP_LIMITS, mcpConfigProblem } from "./mcp/rules";

export type McpErrorCode =
  | "invalid_argument"
  | "not_granted"
  | "unavailable"
  | "rate_limited"
  | "too_large"
  | "timeout"
  | "aborted"
  | "upstream_error";

export class McpBrokerError extends Error {
  constructor(readonly code: McpErrorCode, message: string) {
    super(message);
    this.name = "McpBrokerError";
  }
}

export type McpServerTargetDetail = {
  name: string;
  tools: string[];
  configured: boolean;
  remote: boolean;
};

export type McpTargetDetail = {
  servers: McpServerTargetDetail[];
  configured: boolean;
  anyRemote: boolean;
};

function serverIsRemote(serverCfg: McpServerConfig | undefined): boolean {
  return serverCfg?.transport === "http" && isRemote(serverCfg.url);
}

// Live target summary shown in the consent prompt and Permissions dialog (never exposes commands,
// env vars, URLs, or headers). When `v` is provided, reflects the active intersection for that view.
export function mcpTargetInfo(db: Database, cfg: Config, artifactId: string, v?: number): McpTargetDetail {
  const current = parseAllowlist(configOf(getVersion(db, artifactId, undefined)?.capabilities ?? null, "mcp"));
  const allowed = v === undefined
    ? current
    : intersectAllowlists(parseAllowlist(configOf(getVersion(db, artifactId, v)?.capabilities ?? null, "mcp")), current);
  if (allowed === null || allowed.size === 0) {
    return { servers: [], configured: false, anyRemote: false };
  }
  const servers: McpServerTargetDetail[] = [];
  let configured = false;
  let anyRemote = false;
  for (const [name, tools] of allowed) {
    const serverCfg = Object.hasOwn(cfg.mcpServers, name) ? cfg.mcpServers[name] : undefined;
    const isCfg = serverCfg !== undefined;
    const remote = serverIsRemote(serverCfg);
    if (isCfg) configured = true;
    if (remote) anyRemote = true;
    servers.push({ name, tools, configured: isCfg, remote });
  }
  return { servers, configured, anyRemote };
}

function requireMcpAllowlist(db: Database, viewer: Viewer, artifactId: string, v: number): Map<string, string[]> {
  if (viewer.kind !== "user") {
    throw new McpBrokerError("not_granted", "mcp access is only available to signed-in people");
  }
  const viewed = parseAllowlist(configOf(getVersion(db, artifactId, v)?.capabilities ?? null, "mcp"));
  const current = parseAllowlist(configOf(getVersion(db, artifactId, undefined)?.capabilities ?? null, "mcp"));
  const active = intersectAllowlists(viewed, current);
  if (active.size === 0) {
    throw new McpBrokerError("unavailable", "mcp declaration is no longer active on this artifact");
  }
  if (getConsent(db, viewer.name, artifactId, "mcp") !== "granted") {
    throw new McpBrokerError("not_granted", "mcp access has not been granted for this page");
  }
  return active;
}

const inFlightByViewer = new Map<string, number>();

async function withViewerSlot<T>(viewerName: string, run: () => Promise<T>): Promise<T> {
  const current = inFlightByViewer.get(viewerName) ?? 0;
  if (current >= MCP_LIMITS.maxInFlightPerViewer) {
    throw new McpBrokerError("rate_limited", "too many concurrent MCP calls; wait for one to finish");
  }
  inFlightByViewer.set(viewerName, current + 1);
  try {
    return await run();
  } finally {
    const next = (inFlightByViewer.get(viewerName) ?? 1) - 1;
    if (next <= 0) inFlightByViewer.delete(viewerName);
    else inFlightByViewer.set(viewerName, next);
  }
}

type SecretBuckets = {
  credentials: string[];
  all: string[];
};

function collectSecrets(serverCfg: McpServerConfig): SecretBuckets {
  const credSet = new Set<string>();
  const allSet = new Set<string>();
  const addCred = (val: string | undefined) => {
    if (val && val.length >= 4) {
      credSet.add(val);
      allSet.add(val);
    }
  };
  const addMeta = (val: string | undefined) => {
    if (val && val.length >= 4) allSet.add(val);
  };
  if (serverCfg.transport === "stdio") {
    addMeta(serverCfg.command);
    addMeta(serverCfg.cwd);
    if (serverCfg.env) {
      for (const v of Object.values(serverCfg.env)) addCred(v);
    }
  } else {
    addMeta(serverCfg.url);
    try {
      const u = new URL(serverCfg.url);
      addCred(u.username ? decodeURIComponent(u.username) : undefined);
      addCred(u.password ? decodeURIComponent(u.password) : undefined);
      addCred(u.username || undefined);
      addCred(u.password || undefined);
      for (const v of u.searchParams.values()) addCred(v);
    } catch {
      // already validated in config.ts
    }
    if (serverCfg.headers) {
      for (const v of Object.values(serverCfg.headers)) {
        addCred(v);
        const stripped = v.replace(/^(?:Bearer|Basic|Token)\s+/i, "").trim();
        if (stripped !== v) addCred(stripped);
      }
    }
  }
  const byLen = (a: string, b: string) => b.length - a.length;
  return {
    credentials: [...credSet].sort(byLen),
    all: [...allSet].sort(byLen),
  };
}

function redactString(raw: string, secrets: readonly string[]): string {
  let msg = raw;
  for (const secret of secrets) {
    if (msg.includes(secret)) {
      msg = msg.split(secret).join("[redacted]");
    }
  }
  return msg;
}

function redactValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (secrets.length === 0 || depth > 24) return value;
  if (typeof value === "string") return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, secrets, depth + 1);
    }
    return out;
  }
  return value;
}

function sanitizeErrorText(raw: string, secrets: readonly string[]): string {
  const redacted = redactString(raw, secrets);
  return redacted.length > 400 ? `${redacted.slice(0, 400)}…` : redacted;
}

// Bounded, no-redirect fetch wrapper for StreamableHTTPClientTransport: blocks redirects so auth
// headers never forward and enforces a strict byte cap on response bodies to prevent OOM.
function makeBoundedHttpFetch(outerSignal: AbortSignal) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const combinedSignal = init?.signal ? AbortSignal.any([outerSignal, init.signal]) : outerSignal;
    const res = await fetch(input, {
      ...init,
      redirect: "error",
      signal: combinedSignal,
    });
    const contentLen = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(contentLen) && contentLen > MCP_LIMITS.maxStdioBufferBytes) {
      await res.body?.cancel().catch(() => {});
      throw new McpBrokerError("too_large", `MCP HTTP response exceeds the ${MCP_LIMITS.maxStdioBufferBytes}-byte limit`);
    }
    if (res.body === null) return res;
    let seen = 0;
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > MCP_LIMITS.maxStdioBufferBytes) {
          controller.error(new McpBrokerError("too_large", `MCP HTTP response exceeds the ${MCP_LIMITS.maxStdioBufferBytes}-byte limit`));
          return;
        }
        controller.enqueue(chunk);
      },
    });
    return new Response(res.body.pipeThrough(limiter), {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}

async function withMcpClient<T>(
  serverCfg: McpServerConfig,
  callerSignal: AbortSignal | undefined,
  run: (client: Client, signal: AbortSignal, secrets: SecretBuckets) => Promise<T>,
): Promise<T> {
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(new Error("timeout")), MCP_LIMITS.timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutCtrl.signal]) : timeoutCtrl.signal;
  const secrets = collectSecrets(serverCfg);

  const client = new Client({ name: "tracefolio", version: MCP_SERVER_VERSION }, { capabilities: {} });
  let transport: StdioClientTransport | StreamableHTTPClientTransport;
  if (serverCfg.transport === "stdio") {
    const env: Record<string, string> = {
      ...getDefaultEnvironment(),
      ...(serverCfg.env ?? {}),
    };
    transport = new StdioClientTransport({
      command: serverCfg.command,
      args: serverCfg.args,
      env,
      ...(serverCfg.cwd ? { cwd: serverCfg.cwd } : {}),
      stderr: "pipe",
      maxBufferSize: MCP_LIMITS.maxStdioBufferBytes,
    });
    // Drain stderr so child processes never block on a full stderr pipe.
    transport.stderr?.on("data", () => {});
  } else {
    transport = new StreamableHTTPClientTransport(new URL(serverCfg.url), {
      fetch: makeBoundedHttpFetch(signal),
      ...(serverCfg.headers ? { requestInit: { headers: serverCfg.headers } } : {}),
    });
  }

  // Tear down hung transports/child processes immediately if timeout or caller abort fires,
  // including during connect()/notifications/initialized where the SDK does not forward signal.
  const onAbort = () => {
    void transport.close().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    await client.connect(transport, { signal });
    return await run(client, signal, secrets);
  } catch (err) {
    if (err instanceof McpBrokerError) throw err;
    if (callerSignal?.aborted) {
      throw new McpBrokerError("aborted", "MCP call was cancelled");
    }
    if (timeoutCtrl.signal.aborted) {
      throw new McpBrokerError("timeout", `MCP server did not respond within ${Math.round(MCP_LIMITS.timeoutMs / 1000)}s`);
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new McpBrokerError("upstream_error", sanitizeErrorText(rawMsg || "MCP server error", secrets.all));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

function resolveConfiguredServer(cfg: Config, active: Map<string, string[]>, serverName: unknown): { name: string; allowedTools: string[]; serverCfg: McpServerConfig } {
  if (typeof serverName !== "string" || !SAFE_CAP_ALIAS.test(serverName)) {
    throw new McpBrokerError("invalid_argument", "server must be a declared MCP server name");
  }
  const allowedTools = active.get(serverName);
  if (!allowedTools) {
    throw new McpBrokerError("not_granted", `MCP server ${JSON.stringify(serverName)} is not declared by this page`);
  }
  const serverCfg = Object.hasOwn(cfg.mcpServers, serverName) ? cfg.mcpServers[serverName] : undefined;
  if (!serverCfg) {
    throw new McpBrokerError("unavailable", `MCP server ${JSON.stringify(serverName)} is not configured on this server`);
  }
  return { name: serverName, allowedTools, serverCfg };
}

export async function runMcpCall(
  db: Database,
  cfg: Config,
  viewer: Viewer,
  artifactId: string,
  v: number,
  method: string,
  args: unknown[],
  opts: { signal?: AbortSignal } = {},
): Promise<unknown> {
  const active = requireMcpAllowlist(db, viewer, artifactId, v);
  const viewerName = viewer.kind === "user" ? viewer.name : "";

  switch (method) {
    case "servers": {
      if (args.length > 0) throw new McpBrokerError("invalid_argument", "mcp.servers takes no arguments");
      const list = [...active.entries()].map(([name, tools]) => {
        const serverCfg = Object.hasOwn(cfg.mcpServers, name) ? cfg.mcpServers[name] : undefined;
        return { name, tools, configured: serverCfg !== undefined, remote: serverIsRemote(serverCfg) };
      });
      return { servers: list };
    }
    case "listTools": {
      if (args.length !== 1) throw new McpBrokerError("invalid_argument", "mcp.listTools takes one server name");
      const { name, allowedTools, serverCfg } = resolveConfiguredServer(cfg, active, args[0]);
      const allowedSet = new Set(allowedTools);
      return withViewerSlot(viewerName, () =>
        withMcpClient(serverCfg, opts.signal, async (client, signal, secrets) => {
          const res = await client.listTools(undefined, { signal });
          const filtered = (res.tools ?? [])
            .filter((t) => allowedSet.has(t.name))
            .map((t) => ({
              name: t.name,
              description: redactString(t.description ?? "", secrets.credentials),
              inputSchema: redactValue(t.inputSchema ?? null, secrets.credentials),
            }));
          const out = { server: name, tools: filtered };
          if (Buffer.byteLength(JSON.stringify(out)) > MCP_LIMITS.maxResultBytes) {
            throw new McpBrokerError("too_large", `MCP listTools result exceeds the ${MCP_LIMITS.maxResultBytes}-byte limit`);
          }
          return out;
        }),
      );
    }
    case "call": {
      if (args.length < 2 || args.length > 3) {
        throw new McpBrokerError("invalid_argument", "mcp.call takes (server, tool, arguments?)");
      }
      const { name, allowedTools, serverCfg } = resolveConfiguredServer(cfg, active, args[0]);
      const toolName = args[1];
      if (typeof toolName !== "string" || !TOOL_NAME.test(toolName)) {
        throw new McpBrokerError("invalid_argument", "tool must be a valid MCP tool name");
      }
      if (!allowedTools.includes(toolName)) {
        throw new McpBrokerError("not_granted", `tool ${JSON.stringify(toolName)} is not in this page's allowlist for ${JSON.stringify(name)}`);
      }
      let toolArgs: Record<string, unknown> = {};
      if (args.length === 3 && args[2] !== undefined) {
        if (!isObject(args[2])) {
          throw new McpBrokerError("invalid_argument", "mcp.call arguments must be a JSON object");
        }
        toolArgs = args[2];
      }
      let encodedArgs: string;
      try {
        encodedArgs = JSON.stringify(toolArgs);
      } catch {
        throw new McpBrokerError("invalid_argument", "mcp.call arguments must be JSON-serializable");
      }
      if (Buffer.byteLength(encodedArgs) > MCP_LIMITS.maxArgsBytes) {
        throw new McpBrokerError("too_large", `mcp.call arguments exceed the ${MCP_LIMITS.maxArgsBytes}-byte limit`);
      }

      return withViewerSlot(viewerName, () =>
        withMcpClient(serverCfg, opts.signal, async (client, signal, secrets) => {
          const raw = await client.callTool({ name: toolName, arguments: toolArgs }, undefined, { signal });
          const isError = raw.isError === true;
          const activeSecrets = isError ? secrets.all : secrets.credentials;
          const result = {
            content: redactValue(Array.isArray(raw.content) ? raw.content : [], activeSecrets),
            ...(raw.structuredContent !== undefined ? { structuredContent: redactValue(raw.structuredContent, activeSecrets) } : {}),
            isError,
          };
          const resultBytes = Buffer.byteLength(JSON.stringify(result));
          if (resultBytes > MCP_LIMITS.maxResultBytes) {
            throw new McpBrokerError("too_large", `MCP tool result exceeds the ${MCP_LIMITS.maxResultBytes}-byte limit`);
          }
          return result;
        }),
      );
    }
    default:
      throw new McpBrokerError("invalid_argument", `mcp has no method ${JSON.stringify(method)}`);
  }
}
