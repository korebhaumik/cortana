import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as acp from "@agentclientprotocol/sdk";
import { agentEnv, type AgentCommand } from "./commands.ts";
import { startAgentProcess } from "./process.ts";

const run = promisify(execFile);
const REMOVE_MS = 60_000;

/** Deletes a conversation from the agent's own history. Says why if it can't. */
export async function removeSession(agent: AgentCommand, sessionId: string, cwd: string): Promise<string | undefined> {
  try {
    if (agent.remove) {
      const { command, args } = agent.remove;
      await run(command, [...args, sessionId], { cwd, env: { ...agentEnv(), ...agent.env }, timeout: REMOVE_MS });
      return undefined;
    }
    return await throughAcp(agent, sessionId, cwd);
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message?: string };
    return stderr?.trim() || message || "unknown error";
  }
}

async function throughAcp(agent: AgentCommand, sessionId: string, cwd: string): Promise<string | undefined> {
  const child = startAgentProcess(agent, cwd);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("it didn't answer in time")), REMOVE_MS);
  });
  try {
    const { agent: ctx } = acp.client({ name: "cortana" }).connect(child.stream);
    const remove = async () => {
      const init = await ctx.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "cortana", version: "0.0.0" },
        clientCapabilities: {},
      });
      if (!init.agentCapabilities?.sessionCapabilities?.delete) return `${agent.id} has no way to delete a session`;
      await ctx.request(acp.methods.agent.session.delete, { sessionId });
      return undefined;
    };
    return await child.during(Promise.race([remove(), late]));
  } finally {
    clearTimeout(timer);
    await child.stop();
  }
}
