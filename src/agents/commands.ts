import { fileURLToPath } from "node:url";
import { withBun } from "../runtime.ts";

export type AgentId = "claude" | "codex" | "antigravity" | "opencode";

export interface AgentCommand {
  id: AgentId;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Deletes the session whose ID is added at the end, for an agent whose ACP server doesn't really do that. */
  remove?: { command: string; args: string[] };
}

const installed = (path: string) => fileURLToPath(new URL(`../../node_modules/${path}`, import.meta.url));

/**
 * Codex's adapter would start Codex through a script, with Bun but without the options of `withBun`.
 * Naming the program itself skips that script.
 */
const CODEX = installed(
  process.arch === "arm64"
    ? "@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex"
    : "@openai/codex-darwin-x64/vendor/x86_64-apple-darwin/bin/codex",
);

export const AGENTS: Record<AgentId, AgentCommand> = {
  claude: { id: "claude", ...withBun(installed(".bin/claude-agent-acp")) },
  codex: { id: "codex", ...withBun(installed(".bin/codex-acp")), env: { CODEX_PATH: CODEX }, remove: { command: CODEX, args: ["delete", "--force"] } }, // Its adapter only archives.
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
