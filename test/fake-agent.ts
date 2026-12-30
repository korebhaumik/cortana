import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

/**
 * An ACP agent that follows simple orders in the prompt instead of using a model:
 *   WRITE <file>    create and commit a file       MESS <file>  create it without committing
 *   SLEEP <seconds> run a real child process       SAY <text>   reply with the text
 *   HIDE <seconds>  the same in its own process group, never cleaned up
 *   PAUSE           wait for a steering message    CRASH        exit
 */
const select = (id: string, category: string, values: string[]) => ({
  type: "select" as const,
  id,
  category,
  name: id,
  currentValue: values[0]!,
  options: values.map((value) => ({ value, name: value })),
});
const levels = ["medium", "low", "high"];
/** The same shapes the real agents use, with an older version listed first. */
const OPTIONS: Record<string, acp.SessionConfigOption[]> = {
  claude: [select("m", "model", ["opus", "haiku"]), select("e", "thought_level", levels), select("p", "mode", ["default"])],
  codex: [
    select("m", "model", ["gpt-6.9-sol", "gpt-7.1-astra", "gpt-6.10-sol", "gpt-6-sol"]),
    select("e", "thought_level", levels),
    select("p", "mode", ["read-only", "agent"]),
  ],
  antigravity: [select("m", "model", ["gemini-4-hydrogen"]), select("p", "mode", ["default"])],
  opencode: [select("m", "model", ["other/model", "free/model"]), select("e", "thought_level", ["default", "none"]), select("p", "mode", ["build"])],
};
const kind = process.argv[2] ?? "claude";
const configOptions = OPTIONS[kind]!;
let cwd = "";
let cancelled = () => {};
let steered = (_text: string) => {};
const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

acp
  .agent({ name: "fake" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { sessionCapabilities: { resume: {} } },
    _meta: { steering: { supported: kind === "claude" || kind === "codex" } },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    cwd = params.cwd;
    return { sessionId: "fake-session", configOptions };
  })
  .onRequest(acp.methods.agent.session.resume, ({ params }) => {
    cwd = params.cwd;
    appendFileSync(`${cwd}.resumed`, `${params.sessionId}\n`);
    return { configOptions };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    const option = configOptions.find((o) => o.id === params.configId);
    if (option?.type === "select") option.currentValue = String(params.value);
    return { configOptions };
  })
  .onNotification(acp.methods.agent.session.cancel, () => cancelled())
  .onRequest("_session/steering", (value) => value as acp.PromptRequest, ({ params }) => {
    const block = params.prompt[0];
    steered(block?.type === "text" ? block.text : "");
    return { outcome: "injected" };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params;
    const update = (value: acp.SessionUpdate) =>
      client.notify(acp.methods.client.session.update, { sessionId, update: value });
    const say = (text: string) =>
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const tool = (title: string) => update({ sessionUpdate: "tool_call", toolCallId: title, title });

    let stopped = false;
    const stop = new Promise<void>((resolve) => {
      cancelled = () => {
        stopped = true;
        resolve();
      };
    });
    const text = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    if (text.startsWith("There are uncommitted changes")) {
      git("add", "-A");
      git("commit", "-m", "chore: tidy up");
      await say("Committed.");
    }
    for (const line of text.split("\n")) {
      if (stopped) break;
      const [order, rest = ""] = [line.split(" ")[0], line.split(" ").slice(1).join(" ")];
      if (order === "WRITE" || order === "MESS") {
        await tool(`Write ${rest}`);
        const file = join(cwd, rest);
        writeFileSync(file, existsSync(file) ? "changed\n" : "new\n");
        if (order === "WRITE") {
          git("add", rest);
          git("commit", "-m", `feat: add ${rest}`);
        }
        await say(`Wrote ${rest}.`);
      } else if (order === "SLEEP") {
        await tool(`sleep ${rest}`);
        const child = spawn("sleep", [rest], { stdio: "ignore" });
        await Promise.race([new Promise((resolve) => child.once("exit", resolve)), stop]);
      } else if (order === "HIDE") {
        await tool(`hidden sleep ${rest}`);
        spawn("sleep", [rest], { stdio: "ignore", detached: true }).unref();
        await stop;
      } else if (order === "PAUSE") {
        const heard = new Promise<string>((resolve) => (steered = resolve));
        await tool("waiting");
        await say(`Heard: ${await heard}`);
      } else if (order === "SAY") {
        await say(rest.replaceAll("\\n", "\n"));
      } else if (order === "CRASH") {
        process.exit(3);
      }
    }
    return { stopReason: stopped ? "cancelled" : "end_turn" };
  })
  .connect(
    acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>),
  );
