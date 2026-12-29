import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentId } from "./agents.ts";
import type { Connection, PermissionPolicy } from "./client.ts";

type Category = "model" | "thought_level" | "mode";
export type Settings = Partial<Record<Category, string>>;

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
    command: process.execPath,
    args: [fileURLToPath(new URL("./tool-server.ts", import.meta.url))],
    env: [{ name: "PROBE_TICKET", value: ticket }],
  };
}

/** Applies settings by category, since each agent names its options differently. */
export async function configure(
  { ctx }: Connection,
  sessionId: string,
  options: acp.SessionConfigOption[],
  settings: Settings,
): Promise<Record<string, string>> {
  let current = options;
  const read = (category: string) => current.find((o) => o.category === category);
  for (const category of ["model", "thought_level", "mode"] as const) {
    const value = settings[category];
    const option = read(category);
    if (!value || !option) continue;
    const reply = await ctx.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: option.id,
      value,
    });
    current = reply.configOptions;
  }
  return Object.fromEntries(
    Object.keys(settings).map((c) => [c, String(read(c)?.currentValue ?? "not offered")]),
  );
}

export const prompt = ({ ctx }: Connection, sessionId: string, text: string) =>
  ctx.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });

/** Approves only requests that mention something this probe asked for. */
export const allowMentioning =
  (...words: string[]): PermissionPolicy =>
  (detail) =>
    words.some((word) => detail.includes(word));
