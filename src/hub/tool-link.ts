import { randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import type * as acp from "@agentclientprotocol/sdk";

const MAX_CALL = 200_000;

/** How to start `tool-server.ts`. Asked each time, because an update can change it. */
export type ToolServer = () => { command: string; args: string[] };

/** Receives Cortana's tool calls, over a local socket that only this user account can open. */
export class ToolLink {
  readonly #path: string;
  readonly #program: ToolServer;
  readonly #token = randomBytes(24).toString("hex");
  readonly #server: Server;
  readonly #open = new Set<Socket>();

  private constructor(path: string, program: ToolServer, run: (tool: string, input: unknown) => Promise<string>) {
    this.#path = path;
    this.#program = program;
    this.#server = createServer((socket) => {
      this.#open.add(socket);
      socket.on("close", () => this.#open.delete(socket));
      socket.on("error", () => {});
      socket.setEncoding("utf8");
      let text = "";
      const receive = (chunk: string) => {
        text += chunk;
        if (text.length > MAX_CALL) return socket.destroy();
        if (!text.includes("\n")) return;
        socket.off("data", receive);
        this.#answer(text, run).then(
          (answer) => socket.end(answer),
          () => socket.end("That failed. Tell the user to check the hub's log."),
        );
      };
      socket.on("data", receive);
    });
  }

  static async start(path: string, program: ToolServer, run: (tool: string, input: unknown) => Promise<string>): Promise<ToolLink> {
    const link = new ToolLink(path, program, run);
    rmSync(path, { force: true }); // Left over from a crash. The hub's port already ensures there is only one hub.
    await new Promise<void>((resolve, reject) => {
      link.#server.once("error", reject);
      link.#server.listen(path, resolve);
    });
    chmodSync(path, 0o600);
    return link;
  }

  /** How an agent starts the program that reaches this link. */
  get server(): acp.McpServerStdio {
    return {
      name: "cortana",
      ...this.#program(),
      env: [
        { name: "CORTANA_SOCKET", value: this.#path },
        { name: "CORTANA_TOKEN", value: this.#token },
      ],
    };
  }

  async close(): Promise<void> {
    for (const socket of this.#open) socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #answer(line: string, run: (tool: string, input: unknown) => Promise<string>): Promise<string> {
    const { token, tool, input } = JSON.parse(line) as { token?: unknown; tool?: unknown; input?: unknown };
    if (token !== this.#token) return "Refused.";
    return run(String(tool), input);
  }
}
