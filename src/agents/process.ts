import { spawn, type ChildProcessByStdio } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { agentEnv, type AgentCommand } from "./commands.ts";
import { Descendants } from "./descendants.ts";

export interface AgentProcess {
  stream: acp.Stream;
  /** Rejects when the process ends, for racing against work that needs it alive. */
  ended: Promise<never>;
  /** Runs work that needs the process, and reports why it ended if that is what broke the work. */
  during<T>(work: Promise<T>): Promise<T>;
  /** Records the commands it is running, so stop() can end them even if the agent loses track. */
  noteCommands(): Promise<void>;
  /** Ends the agent and every command it started, and returns once they are gone. */
  stop(): Promise<void>;
}

/** Starts an agent as the leader of its own process group. */
export function startAgentProcess(agent: AgentCommand, cwd: string): AgentProcess {
  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(agent.command, agent.args, {
    cwd,
    env: { ...agentEnv(), ...agent.env },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  child.stdin.on("error", () => {}); // A write racing the exit; `ended` reports the exit itself.
  const ended = new Promise<never>((_, reject) => {
    child.once("error", (error) => reject(new Error(`${agent.id} could not start: ${error.message}`)));
    child.once("exit", (code, signal) =>
      reject(new Error(`${agent.id} exited (${code ?? signal}) ${stderr.slice(-600)}`.trim())),
    );
  });
  ended.catch(() => {});

  const commands = child.pid ? new Descendants(child.pid) : undefined;
  const noteCommands = async () => commands?.note();

  const signalGroup = (name: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, name);
    } catch {
      // The group has already gone.
    }
  };
  const stop = async () => {
    await noteCommands().catch(() => {}); // Still end the agent if the list can't be read.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      signalGroup("SIGTERM");
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
    }
    signalGroup("SIGKILL");
    await commands?.end().catch(() => {});
  };
  let stopping: Promise<void> | undefined;
  return {
    stream: acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
    ended,
    async during(work) {
      try {
        return await Promise.race([work, ended]);
      } catch (error) {
        // The connection closes just before the exit is known, and the exit says more.
        const pause = new Promise((resolve) => setTimeout(resolve, 500));
        await Promise.race([ended, pause]);
        throw error;
      }
    },
    noteCommands,
    // Once only: later the process id could belong to something else.
    stop: () => (stopping ??= stop()),
  };
}
