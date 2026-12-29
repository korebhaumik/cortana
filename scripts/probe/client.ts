import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { agentEnv, type AgentCommand } from "./agents.ts";

/** `detail` is the request joined with what the agent said earlier about that tool call. */
export type PermissionPolicy = (detail: string) => boolean;

/** Everything one agent process sent us, for the checks to inspect. */
export interface Recording {
  updates: acp.SessionUpdate[];
  permissions: { title: string; allowed: boolean }[];
  questions: string[];
  /** Claude Code's own start-up report: the real model and tool list. */
  claudeInit?: { model: string; tools: string[] };
  stderr: string;
}

export interface Connection {
  ctx: acp.ClientContext;
  init: acp.InitializeResponse;
  rec: Recording;
  pid: number;
}

export function agentText(updates: acp.SessionUpdate[]): string {
  return updates
    .map((u) => (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? u.content.text : ""))
    .join("");
}

export async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ends the agent and the children it started: it leads its own process group. */
async function stop(child: ChildProcess): Promise<void> {
  const signal = (name: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, name);
    } catch {
      // The group has already exited.
    }
  };
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    signal("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
  signal("SIGKILL");
}

export async function withAgent<T>(
  agent: AgentCommand,
  cwd: string,
  allow: PermissionPolicy,
  run: (connection: Connection) => Promise<T>,
): Promise<T> {
  const child = spawn(agent.command, agent.args, {
    cwd,
    env: agentEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  const rec: Recording = { updates: [], permissions: [], questions: [], stderr: "" };
  child.stderr.on("data", (chunk: Buffer) => {
    rec.stderr = (rec.stderr + chunk.toString()).slice(-4000);
  });
  const failed = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      reject(new Error(`${agent.id} exited (${code ?? signal}): ${rec.stderr.slice(-600)}`)),
    );
  });
  failed.catch(() => {});

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const session = acp
    .client({ name: "cortana-probe" })
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      // Codex names the tool call only by id here, so look up its earlier updates.
      const { toolCallId } = params.toolCall;
      const earlier = rec.updates.filter((u) => "toolCallId" in u && u.toolCallId === toolCallId);
      const allowed = allow(JSON.stringify([params.toolCall, earlier]));
      const title = [params.toolCall, ...earlier].map((u) => ("title" in u ? u.title : null)).find(Boolean);
      rec.permissions.push({ title: title ?? "", allowed });
      const wanted = allowed ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
      const option = wanted.map((kind) => params.options.find((o) => o.kind === kind)).find(Boolean);
      return option
        ? { outcome: { outcome: "selected", optionId: option.optionId } }
        : { outcome: { outcome: "cancelled" } };
    })
    .onRequest(acp.methods.client.elicitation.create, ({ params }) => {
      rec.questions.push(params.message);
      return { action: "decline" };
    })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      rec.updates.push(params.update);
    })
    .onNotification("_claude/sdkMessage", (value) => value as Record<string, any>, ({ params }) => {
      const message = params.message ?? params;
      if (message.subtype === "init") rec.claudeInit = { model: message.model, tools: message.tools };
    })
    .connectWith(stream, async (ctx) => {
      const init = await ctx.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "cortana-probe", version: "0.0.0" },
        clientCapabilities: { elicitation: { form: {} } },
      });
      return run({ ctx, init, rec, pid: child.pid! });
    });
  try {
    return await Promise.race([session, failed]);
  } finally {
    session.catch(() => {});
    await stop(child);
  }
}
