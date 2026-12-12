// Tiny stdio MCP server used by Phase 7 unit and E2E tests.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "echo-test", version: "1.0.0" });

server.registerTool(
  "echo",
  {
    description: "Echoes text back",
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({
    content: [{ type: "text", text: `ECHO:${text}` }],
  }),
);

server.registerTool(
  "secret_admin",
  {
    description: "Unallowlisted admin tool",
    inputSchema: {},
  },
  async () => ({
    content: [{ type: "text", text: "SHOULD_NEVER_RUN" }],
  }),
);

server.registerTool(
  "boom",
  {
    description: "Throws an error containing an env secret to test broker redaction",
    inputSchema: {},
  },
  async () => {
    throw new Error(`backend failed with secret=${process.env.TEST_MCP_SECRET ?? "none"}`);
  },
);

await server.connect(new StdioServerTransport());
