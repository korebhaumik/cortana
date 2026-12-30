import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { agentEnv, type AgentId } from "./commands.ts";

const run = promisify(execFile);

export interface Readiness {
  id: AgentId;
  ready: boolean;
  detail: string;
  /** When its login is listed as ending. */
  expires?: string | undefined;
}

const CHECKS: Record<AgentId, { command: string; args: string[]; signIn?: string }> = {
  claude: { command: "claude", args: ["auth", "status"], signIn: "claude auth login" },
  codex: { command: "codex", args: ["login", "status"], signIn: "codex login" },
  antigravity: { command: "agy", args: ["models"], signIn: "agy login" },
  // Its free models need no sign-in, and it can't report whether a provider's login still works.
  opencode: { command: "opencode", args: ["--version"] },
};

/** Whether an agent is installed and signed in. Costs no quota, so it can't tell if a plan's limit is used up. */
export async function checkAgent(id: AgentId, now = Date.now()): Promise<Readiness> {
  const { command, args, signIn } = CHECKS[id];
  try {
    const { stdout } = await run(command, args, { env: agentEnv(), timeout: 30_000 });
    if (!signIn) return { id, ready: true, detail: "installed; provider sign-ins aren't checked" };
    const expires = id === "claude" ? /"loginExpiresAt":\s*"([^"]+)"/.exec(stdout)?.[1] : undefined;
    const days = expires ? daysLeft(expires, now) : Infinity;
    const soon = days < 7 ? `signed in, but the login is listed as expiring in ${days} days` : "signed in";
    return { id, ready: true, detail: soon, ...(days < Infinity ? { expires } : {}) };
  } catch (error) {
    const { code, killed } = error as { code?: unknown; killed?: boolean };
    if (code === "ENOENT") return { id, ready: false, detail: "not installed" };
    if (killed || !signIn) return { id, ready: false, detail: "didn't answer its check" };
    return { id, ready: false, detail: `not signed in. On that Mac, run: ${signIn}` };
  }
}

/** Whole days until a date, and never less than 0. Infinite if it isn't a date. */
export function daysLeft(date: string, now = Date.now()): number {
  const days = Math.floor((Date.parse(date) - now) / 86_400_000);
  return Number.isNaN(days) ? Infinity : Math.max(days, 0);
}

export const signInCommand = (id: string) => Object.entries(CHECKS).find(([known]) => known === id)?.[1].signIn;
