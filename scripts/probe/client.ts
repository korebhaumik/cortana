import * as acp from "@agentclientprotocol/sdk";
import type { AgentCommand } from "../../src/agents/commands.ts";
import { startAgentProcess } from "../../src/agents/process.ts";

/** `detail` is the request joined with what the agent said earlier about that tool call. */
export type PermissionPolicy = (detail: string) => boolean;

/** Everything one agent process sent us, for the checks to inspect. */
export interface Recording {
  updates: acp.SessionUpdate[];
  permissions: { title: string; allowed: boolean }[];
  questions: string[];
  /** Claude Code's own start-up report: the real model and tool list. */
  claudeInit?: { model: string; tools: string[] };
}

export interface Connection {
  ctx: acp.ClientContext;
  init: acp.InitializeResponse;
  rec: Recording;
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

export async function withAgent<T>(
  agent: AgentCommand,
  cwd: string,
  allow: PermissionPolicy,
  run: (connection: Connection) => Promise<T>,
): Promise<T> {
  const child = startAgentProcess(agent, cwd);
  const rec: Recording = { updates: [], permissions: [], questions: [] };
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
    .connectWith(child.stream, async (ctx) => {
      const init = await ctx.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "cortana-probe", version: "0.0.0" },
        clientCapabilities: { elicitation: { form: {} } },
      });
      return run({ ctx, init, rec });
    });
  try {
    return await Promise.race([session, child.ended]);
  } finally {
    session.catch(() => {});
    await child.stop();
  }
}
