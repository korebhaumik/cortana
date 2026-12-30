import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { agentEnv, type AgentId } from "./commands.ts";

const run = promisify(execFile);

export interface Readiness {
  id: AgentId;
  ready: boolean;
  detail: string;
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
    const expiry = id === "claude" ? expiryWarning(stdout, now) : undefined;
    return { id, ready: true, detail: expiry ?? "signed in" };
  } catch (error) {
    const { code, killed } = error as { code?: unknown; killed?: boolean };
    if (code === "ENOENT") return { id, ready: false, detail: "not installed" };
    if (killed || !signIn) return { id, ready: false, detail: "didn't answer its check" };
    return { id, ready: false, detail: `not signed in. On that Mac, run: ${signIn}` };
  }
}

export function expiryWarning(status: string, now: number): string | undefined {
  const at = Date.parse(/"loginExpiresAt":\s*"([^"]+)"/.exec(status)?.[1] ?? "");
  const days = Math.floor((at - now) / 86_400_000);
  return days < 7 ? `signed in, but the login is listed as expiring in ${Math.max(days, 0)} days` : undefined;
}
