// Pure, zero-dependency rules for the `mcp` broker capability: server/tool allowlist validation,
// version intersection, and scope-widening checks. Safe to import from capabilities.ts and CLI.
import { SAFE_CAP_ALIAS } from "../files/rules";
import { isObject } from "../values";

export const MCP_LIMITS = {
  maxServersPerArtifact: 16,
  maxToolsPerServer: 64,
  maxInFlightPerViewer: 2,
  timeoutMs: 30_000,
  maxArgsBytes: 128 * 1024,
  maxResultBytes: 512 * 1024,
  maxStdioBufferBytes: 2 * 1024 * 1024,
} as const;

export const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

const CONFIG_KEYS = new Set(["servers"]);

// Used by src/domain/capabilities.ts when validating an artifact's `capabilities.mcp` declaration.
export function mcpConfigProblem(config: Record<string, unknown>): string | null {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) return `has unknown option ${JSON.stringify(key)}`;
  }
  if (!isObject(config.servers)) {
    return "servers must be an object mapping server names to arrays of allowed tool names";
  }
  const entries = Object.entries(config.servers);
  if (entries.length === 0 || entries.length > MCP_LIMITS.maxServersPerArtifact) {
    return `servers must declare 1-${MCP_LIMITS.maxServersPerArtifact} servers`;
  }
  for (const [serverName, tools] of entries) {
    if (!SAFE_CAP_ALIAS.test(serverName)) {
      return `server name ${JSON.stringify(serverName)} must match ${SAFE_CAP_ALIAS.source}`;
    }
    if (!Array.isArray(tools) || tools.length === 0 || tools.length > MCP_LIMITS.maxToolsPerServer) {
      return `servers.${serverName} must be an array of 1-${MCP_LIMITS.maxToolsPerServer} explicit tool names`;
    }
    const seen = new Set<string>();
    for (const tool of tools) {
      if (typeof tool !== "string" || !TOOL_NAME.test(tool)) {
        return `servers.${serverName} tool ${JSON.stringify(tool)} must be an explicit tool name (wildcards are not allowed)`;
      }
      if (seen.has(tool)) {
        return `servers.${serverName} lists tool ${JSON.stringify(tool)} more than once`;
      }
      seen.add(tool);
    }
  }
  return null;
}

export function parseAllowlist(config: Record<string, unknown> | null): Map<string, string[]> | null {
  if (config === null || mcpConfigProblem(config) !== null) return null;
  const servers = config.servers as Record<string, string[]>;
  const map = new Map<string, string[]>();
  for (const [name, tools] of Object.entries(servers)) {
    map.set(name, [...tools]);
  }
  return map;
}

export function intersectAllowlists(a: Map<string, string[]> | null, b: Map<string, string[]> | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (a === null || b === null) return out;
  for (const [name, toolsA] of a) {
    const toolsB = b.get(name);
    if (!toolsB) continue;
    const setB = new Set(toolsB);
    const shared = toolsA.filter((t) => setB.has(t));
    if (shared.length > 0) out.set(name, shared);
  }
  return out;
}

// True when `next` adds any (server, tool) pair not already allowed in `prev`, or removes mcp altogether.
export function mcpScopeChangedForConsent(prev: Map<string, string[]> | null, next: Map<string, string[]> | null): boolean {
  if (prev === null) return false;
  if (next === null) return true;
  for (const [server, tools] of next) {
    const prevTools = prev.get(server);
    if (!prevTools) return true;
    const prevSet = new Set(prevTools);
    for (const tool of tools) {
      if (!prevSet.has(tool)) return true;
    }
  }
  return false;
}
