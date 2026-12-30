import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentId } from "../../src/agents/commands.ts";
import type { Settings } from "../../src/agents/settings.ts";
import { withBun } from "../../src/runtime.ts";
import type { Connection, PermissionPolicy } from "./client.ts";


/** Mode is each agent's normal one: the probe answers permission requests itself. */
export const LIGHT: Record<AgentId, Settings> = {
  claude: { model: "haiku", thought_level: "medium", mode: "default" },
  codex: { model: "gpt-6.2-sol", thought_level: "medium", mode: "workspace-write" },
  antigravity: { model: "gemini-helium", thought_level: "medium", mode: "default" },
  opencode: { model: process.env.PROBE_OPENCODE_MODEL ?? "opencode/deepseek-v4.1-flash-free", mode: "build" },
};

export function toolServer(ticket: string): acp.McpServer {
  return {
    name: "cortana",
    ...withBun(fileURLToPath(new URL("./tool-server.ts", import.meta.url))),
    env: [{ name: "PROBE_TICKET", value: ticket }],
  };
}

export const prompt = ({ ctx }: Connection, sessionId: string, text: string) =>
  ctx.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });

/** Approves only requests that mention something this probe asked for. */
export const allowMentioning =
  (...words: string[]): PermissionPolicy =>
  (detail) =>
    words.some((word) => detail.includes(word));
