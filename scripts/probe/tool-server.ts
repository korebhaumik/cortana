import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

/** Stand-in for Cortana's own tools: only a real call can reveal the ticket. */
const server = new McpServer({ name: "cortana", version: "0.0.0" });
server.registerTool(
  "get_ticket",
  { description: "Returns the current ticket number. The only way to learn it." },
  async () => ({ content: [{ type: "text", text: `ticket ${process.env.PROBE_TICKET}` }] }),
);
await server.connect(new StdioServerTransport());
