import { spawn } from "node:child_process";
import { agentEnv } from "../agents/commands.ts";
import { redactor } from "../hub/text.ts";

/** A setup that takes longer than this is most likely stuck. The agent then starts without it. */
const SETUP_MS = 10 * 60_000;
const SHOWN = 1200;

/** Why a setup failed, and the end of what it printed. */
export interface SetupProblem {
  reason: string;
  output: string;
}

/** Runs a project's own setup command, such as `bun install`, in a new worktree. Undefined if it worked. */
export function runSetup(command: string, cwd: string, signal: AbortSignal, ms = SETUP_MS): Promise<SetupProblem | undefined> {
  return new Promise((resolve) => {
    // It leads its own process group, so that whatever it started can be ended with it.
    const child = spawn("/bin/sh", ["-c", command], { cwd, env: agentEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let reason: string | undefined;
    const end = (why: string) => {
      reason ??= why;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // It has already gone.
      }
    };
    const stop = () => end("was stopped");
    const timer = setTimeout(() => end(`took longer than ${Math.round(ms / 60_000)} minutes`), ms);
    const finish = (why: string | undefined) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      // Redacted before it is cut, or half a key could stay visible.
      const lines = redactor([])(output).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
      resolve(why ? { reason: why, output: lines.length > SHOWN ? `…${lines.slice(-SHOWN)}` : lines } : undefined);
    };
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => (output = (output + chunk.toString()).slice(-20_000)));
    child.once("error", (error) => finish(`couldn't start: ${error.message}`));
    // Not "close", which would also wait for a server that the command left running.
    child.once("exit", (code, killed) => setTimeout(() => finish(reason ?? (code === 0 ? undefined : `ended with ${code ?? killed}`)), 50));
    signal.addEventListener("abort", stop);
    if (signal.aborted) stop();
  });
}
