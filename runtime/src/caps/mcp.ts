// The `mcp` capability (runtime/types/mcp.d.ts): brokered tool calls to admin-configured MCP
// servers, constrained to the page's declared tool allowlist and gated by viewer consent.
import type { Bridge } from "../bridge";

export function mcp(bridge: Bridge): FolioMcp {
  return {
    servers: () => bridge.call("mcp", "servers", []) as Promise<FolioMcpServersResult>,
    listTools: (server: string) => bridge.call("mcp", "listTools", [server]) as Promise<FolioMcpToolsResult>,
    call: (server: string, tool: string, args?: Record<string, unknown>) =>
      bridge.call("mcp", "call", args === undefined ? [server, tool] : [server, tool, args]) as Promise<FolioMcpCallResult>,
  };
}
