import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Running processes. The start time tells a process apart from a later one that reuses its ID. */
async function processes(): Promise<Map<number, { parent: number; started: string }>> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,lstart="], {
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 16 * 1024 * 1024,
  });
  return new Map(
    stdout.split("\n").flatMap((line) => {
      const [, pid, parent, started] = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
      return pid && parent && started ? [[Number(pid), { parent: Number(parent), started }]] : [];
    }),
  );
}

/**
 * Follows everything an agent starts. Agents run commands in separate process groups, so ending
 * the agent's own group can leave them running.
 */
export class Descendants {
  readonly #root: number;
  readonly #seen = new Map<number, string>();

  constructor(root: number) {
    this.#root = root;
  }

  /** Records current children, and their children. Call before the parents end, or the link is lost. */
  async note(): Promise<void> {
    const all = await processes();
    for (let found = true; found; ) {
      found = false;
      for (const [pid, { parent, started }] of all) {
        const parentStarted = this.#seen.get(parent);
        const ours = parent === this.#root || (parentStarted && parentStarted === all.get(parent)?.started);
        if (ours && this.#seen.get(pid) !== started) {
          this.#seen.set(pid, started);
          found = true;
        }
      }
    }
  }

  /** Ends whatever is left, and returns once it is gone. */
  async end(ms = 3000): Promise<void> {
    for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
      const all = await processes();
      const left = [...this.#seen].filter(([pid, started]) => all.get(pid)?.started === started);
      if (!left.length) return;
      for (const [pid] of left) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It ended in the meantime.
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }
}
