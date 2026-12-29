import { connect } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TOOLS } from "./tools.ts";

/** Started by the agent that runs Cortana. It only passes tool calls on to the hub. */
const { CORTANA_SOCKET: path = "", CORTANA_TOKEN: token = "" } = process.env;

const ask = (tool: string, input: unknown) =>
  new Promise<string>((resolve, reject) => {
    let answer = "";
    const socket = connect(path);
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => (answer += chunk));
    socket.on("end", () => resolve(answer));
    socket.on("error", () => reject(new Error("The hub can't be reached.")));
    socket.write(`${JSON.stringify({ token, tool, input })}\n`);
  });

const server = new McpServer({ name: "cortana", version: "0.0.0" });
for (const [name, { description, input }] of Object.entries(TOOLS)) {
  server.registerTool(name, { description, inputSchema: input.shape }, async (given: unknown) => ({
    content: [{ type: "text" as const, text: await ask(name, given) }],
  }));
}
await server.connect(new StdioServerTransport());
