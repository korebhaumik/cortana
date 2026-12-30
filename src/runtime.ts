import { homedir } from "node:os";
import { join } from "node:path";

/** The oldest Bun that Cortana is tested with. */
const NEEDED = [1, 5] as const;

/**
 * How to start another program with the Bun that runs this one. Bun reads .env and bunfig.toml from
 * the folder it starts in, and bunfig.toml can run code. That folder is often a project's worktree,
 * whose files are meant for the project and not for Cortana.
 */
export function withBun(file: string, ...args: string[]): { command: string; args: string[] } {
  return { command: process.execPath, args: ["--no-env-file", "--config=/dev/null", file, ...args] };
}

/** Where Cortana keeps everything for one host. Set CORTANA_HOME to use another folder. */
export const homeDir = (...parts: string[]) => join(process.env.CORTANA_HOME ?? join(homedir(), ".cortana"), ...parts);

/** Undefined if this is a Bun that works, or else what to do. */
export function runtimeProblem(bun: string | undefined = process.versions.bun): string | undefined {
  if (!bun) return "Cortana now runs on Bun instead of Node. Install Bun, then run: bun run cortana install";
  const [major = 0, minor = 0] = bun.split(".").map(Number);
  if (major > NEEDED[0] || (major === NEEDED[0] && minor >= NEEDED[1])) return undefined;
  return `Bun ${bun} is too old. Run: bun upgrade`;
}
