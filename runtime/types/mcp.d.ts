// The `mcp` capability: brokered access to admin-configured MCP servers (`FOLIO_MCP_SERVERS`),
// limited to the page's explicit tool allowlist and gated by per-artifact viewer consent.

interface FolioMcpServerInfo {
  name: string;
  tools: string[];
  configured: boolean;
  remote: boolean;
}

interface FolioMcpServersResult {
  servers: FolioMcpServerInfo[];
}

interface FolioMcpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown> | null;
}

interface FolioMcpToolsResult {
  server: string;
  tools: FolioMcpToolInfo[];
}

interface FolioMcpCallResult {
  content: unknown[];
  structuredContent?: Record<string, unknown>;
  isError: boolean;
}

interface FolioMcp {
  /** Lists the MCP servers and allowlisted tools declared by this page. */
  servers(): Promise<FolioMcpServersResult>;
  /** Queries an allowed MCP server for the schemas of this page's allowlisted tools. */
  listTools(server: string): Promise<FolioMcpToolsResult>;
  /** Calls one allowlisted tool on an allowed MCP server (up to 30s timeout, 512 KiB result cap). */
  call(server: string, tool: string, args?: Record<string, unknown>): Promise<FolioMcpCallResult>;
}
