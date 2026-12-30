import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as acp from "@agentclientprotocol/sdk";
import { AGENTS, type AgentId } from "../../src/agents/commands.ts";
import { configure } from "../../src/agents/settings.ts";
import { agentText, withAgent, withTimeout } from "./client.ts";
import { allowMentioning, LIGHT, prompt, toolServer } from "./session.ts";

/**
 * Real, small sessions on each agent.
 *   basic:   settings, edit a file, call our tool, then resume in a new process
 *   control: stop a running command, and steer a running turn
 */
const [root, suite, ...only] = process.argv.slice(2);
if (!root || (suite !== "basic" && suite !== "control")) {
  throw new Error("usage: node scripts/probe/live.ts <scratch-dir> basic|control [agent...]");
}
type Results = Record<string, unknown>;
const seconds = (since: number) => Number(((performance.now() - since) / 1000).toFixed(1));

async function basic(id: AgentId, cwd: string, out: Results): Promise<void> {
  const agent = AGENTS[id];
  const ticket = String(100000 + Math.floor(Math.random() * 900000));
  const word = `heron-${ticket.slice(0, 3)}`;
  const allow = allowMentioning("hello.txt", "get_ticket");
  let sessionId = "";
  await withAgent(agent, cwd, allow, async (c) => {
    const s = await c.ctx.request(acp.methods.agent.session.new, { cwd, mcpServers: [toolServer(ticket)] });
    sessionId = s.sessionId;
    out.settings = await configure(c.ctx, sessionId, s.configOptions ?? [], LIGHT[id]);
    const started = performance.now();
    const reply = await prompt(
      c,
      sessionId,
      `Do these three things. 1) Remember the codeword "${word}". 2) Create hello.txt in the current folder containing only the text hi_from_probe and nothing else. 3) Call the get_ticket tool from the cortana MCP server and reply with only the number it returns.`,
    );
    out.turn = { stop: reply.stopReason, seconds: seconds(started) };
    const file = join(cwd, "hello.txt");
    out.edited = existsSync(file) && readFileSync(file, "utf8").trim() === "hi_from_probe";
    out.ourTool = agentText(c.rec.updates).includes(ticket);
    out.permissions = c.rec.permissions;
    out.updates = [...new Set(c.rec.updates.map((u) => u.sessionUpdate))];
  });
  await withAgent(agent, cwd, () => false, async (c) => {
    await c.ctx.request(acp.methods.agent.session.resume, { sessionId, cwd, mcpServers: [] });
    c.rec.updates.length = 0;
    await prompt(c, sessionId, "What was the codeword? Reply with only the codeword.");
    out.resumed = agentText(c.rec.updates).includes(word);
  });
}

async function control(id: AgentId, cwd: string, out: Results): Promise<void> {
  // A distinct duration per agent identifies its process in the process list.
  const nap = 300 + Object.keys(AGENTS).indexOf(id);
  const napping = () => {
    try {
      return execFileSync("/usr/bin/pgrep", ["-f", `sleep ${nap}`]).toString().trim() !== "";
    } catch {
      return false;
    }
  };
  await withAgent(AGENTS[id], cwd, allowMentioning("sleep"), async (c) => {
    const s = await c.ctx.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
    await configure(c.ctx, s.sessionId, s.configOptions ?? [], LIGHT[id]);
    const turn = prompt(c, s.sessionId, `Run this exact shell command in the foreground and wait for it: sleep ${nap}`);
    for (let i = 0; i < 50 && !napping(); i++) await sleep(500);
    out.commandStarted = napping();
    const asked = performance.now();
    await c.ctx.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
    out.cancel = { stop: (await turn).stopReason, seconds: seconds(asked) };
    await sleep(1500);
    out.commandEnded = !napping();

    const meta = JSON.stringify([c.init._meta, c.init.agentCapabilities?._meta]);
    out.advertisesSteering = meta.includes("steering");
    c.rec.updates.length = 0;
    const second = prompt(c, s.sessionId, "Run the shell command `sleep 9`, then reply with the word finished.");
    for (let i = 0; i < 40 && !c.rec.updates.some((u) => u.sessionUpdate === "tool_call"); i++) await sleep(500);
    try {
      out.steer = await withTimeout(
        c.ctx.request("_session/steering", {
          sessionId: s.sessionId,
          prompt: [{ type: "text", text: "Also include the word PINEAPPLE in your final reply." }],
        }),
        15_000,
        "steering",
      );
    } catch (error) {
      out.steer = error instanceof Error ? error.message : JSON.stringify(error);
    }
    await second;
    out.steered = agentText(c.rec.updates).includes("PINEAPPLE");
  });
}

const ids = (only.length ? only : Object.keys(AGENTS)) as AgentId[];
await Promise.all(
  ids.map(async (id) => {
    const cwd = await mkdtemp(join(root, `${id}-${suite}-`));
    execFileSync("git", ["init", "-q", cwd]);
    const out: Results = {};
    const started = performance.now();
    try {
      await withTimeout((suite === "basic" ? basic : control)(id, cwd, out), 75_000, id);
    } catch (error) {
      out.error = error instanceof Error ? error.message : JSON.stringify(error);
    }
    out.totalSeconds = seconds(started);
    await writeFile(join(root, `${id}-${suite}.json`), JSON.stringify(out, null, 2));
    console.log(id, JSON.stringify(out));
  }),
);
process.exit(0);
