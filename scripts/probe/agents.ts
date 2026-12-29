import { fileURLToPath } from "node:url";

export type AgentId = "claude" | "codex" | "antigravity" | "opencode";

export interface AgentCommand {
  id: AgentId;
  command: string;
  args: string[];
}

const bin = (name: string) =>
  fileURLToPath(new URL(`../../node_modules/.bin/${name}`, import.meta.url));

export const AGENTS: Record<AgentId, AgentCommand> = {
  claude: { id: "claude", command: bin("claude-agent-acp"), args: [] },
  codex: { id: "codex", command: bin("codex-acp"), args: [] },
  antigravity: { id: "antigravity", command: "agy", args: ["acp"] },
  opencode: { id: "opencode", command: "opencode", args: ["acp"] },
};

/**
 * Agents must use their own plan logins, so provider keys never reach them.
 * The CLAUDE* variables go too: when the probe itself is started from Claude
 * Code they would make the child think it is part of that session.
 */
export function agentEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const blocked = /^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_|GEMINI_|GOOGLE_API|GOOGLE_GENAI|DISCORD_)|_API_KEY$/;
  return Object.fromEntries(Object.entries(source).filter(([name]) => !blocked.test(name)));
}
