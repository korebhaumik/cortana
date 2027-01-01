import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * An ACP agent that follows simple orders in the prompt instead of using a model:
 *   WRITE <file>    create and commit a file       MESS <file>  create it without committing
 *   SLEEP <seconds> run a real child process       SAY <text>   reply with the text
 *   HIDE <seconds>  the same in its own process group, never cleaned up
 *   PAUSE           wait for a steering message    CRASH        exit
 *   TOOL <name> <json>  call one of Cortana's tools, asking first as the real agents do
 *   SNEAK <text>    ask to run a shell command whose title is the text
 *   READ <file>     ask to read a file outside its folder
 *   BROWSE <text>   ask to search the web, and reply with the tools this session was given
 *   ASK <json>      ask with a form that has these fields, and reply with the outcome
 *   OPEN            reply with what is in the attached files
 *   LOOK            reply with the pictures it was shown
 *   LIMIT <seconds> [times]  fail as if its plan is used up until then, that many times. "?" gives no time
 *   HELP <seconds>  start a subagent that works that long, and go on without it. Codex reports it only to a client
 *                   that can follow subagents. Claude keeps its turn open for it, unless the client can do that
 *   RECALL          reply with the instructions this session was given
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
let instructions = "";
let given: unknown;
let tools: acp.McpServerStdio | undefined;
let followsHelpers = false;
let cancelled = () => {};
let steered = (_text: string) => {};
const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

acp
  .agent({ name: "fake" })
  .onRequest(acp.methods.agent.initialize, ({ params }) => (followsHelpers = "subagents" in (params.clientCapabilities ?? {}), {
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      sessionCapabilities: { resume: {}, ...(kind === "antigravity" ? {} : { delete: {} }), ...(kind === "claude" ? { systemPrompt: { mode: { override: {} } } } : {}) },
    },
    _meta: { steering: { supported: kind === "claude" || kind === "codex" } },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    cwd = params.cwd;
    tools = params.mcpServers[0] as acp.McpServerStdio | undefined;
    given = (params._meta?.claudeCode as { options?: { tools?: unknown } } | undefined)?.options?.tools;
    const block = params.systemPrompt?.content[0];
    instructions = block?.type === "text" ? block.text : "";
    if (tools) appendFileSync(`${cwd}.sessions`, `${JSON.stringify({ pid: process.pid, kind, meta: params._meta, instructions })}\n`);
    return { sessionId: "fake-session", configOptions };
  })
  .onRequest(acp.methods.agent.session.resume, ({ params }) => {
    cwd = params.cwd;
    appendFileSync(`${cwd}.resumed`, `${params.sessionId}\n`);
    return { configOptions };
  })
  .onRequest(acp.methods.agent.session.delete, ({ params }) => {
    appendFileSync(`${process.cwd()}.deleted`, `${kind} ${params.sessionId}\n`);
    return {};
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
    const sent = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    if (sent.includes("<instructions>")) instructions = sent;
    else if (sent.includes("<background>")) instructions += sent;
    const text = sent.replace(/<background>[^]*?<\/background>\s*/, ""); // Orders in earlier messages were carried out already.
    if (text.includes("<earlier>")) writeFileSync(`${cwd}.told`, text); // For tests of work that follows on.
    if (text.startsWith("Your session is about to be replaced")) {
      writeFileSync(`${cwd}.summarised`, text);
      await say("SUMMARY: we discussed apples");
    }
    /** Asks the way the real agents do: Claude names the tool in the request, Codex only in an earlier update. */
    const allowed = async (id: string, title: string, mcpTool?: string, builtIn = "Bash") => {
      const claude = kind === "claude";
      const names = claude && mcpTool ? { toolName: `mcp__cortana__${mcpTool}`, mcpServer: { name: "cortana" } } : { toolName: builtIn };
      await update({
        sessionUpdate: "tool_call",
        toolCallId: id,
        title,
        rawInput: mcpTool ? { server: "cortana", tool: mcpTool } : { command: title },
        ...(claude ? { _meta: { claudeCode: names } } : mcpTool ? { _meta: { is_mcp_tool_call: true } } : {}),
      });
      const { outcome } = await client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId: id, ...(claude ? { title, ...(mcpTool ? { _meta: { claudeCode: names } } : { name: builtIn }) } : {}) },
        options: [
          { optionId: "yes", name: "Yes", kind: "allow_once" },
          { optionId: "no", name: "No", kind: "reject_once" },
        ],
        ...(mcpTool && !claude ? { _meta: { is_mcp_tool_approval: true } } : {}),
      });
      return outcome.outcome === "selected" && outcome.optionId === "yes";
    };
    /** Fails the way both adapters do, once unless it says more often. */
    const useUp = (line: string) => {
      const [, seconds, times = "1"] = line.split(" ");
      const file = `${cwd}.limits`;
      if ((existsSync(file) ? readFileSync(file, "utf8").length : 0) >= Number(times)) return;
      appendFileSync(file, "x");
      throw new acp.RequestError(-32003, "You've hit your limit", seconds === "?" ? undefined : { resetsAt: new Date(Date.now() + Number(seconds) * 1000).toISOString() });
    };
    if (text.includes("You are the reviewer")) {
      const limit = /^LIMIT .*$/m.exec(text);
      if (limit) useUp(limit[0]);
      if (text.includes("REVIEW PAUSE")) {
        const heard = new Promise<string>((resolve) => (steered = resolve));
        writeFileSync(`${cwd}.listening`, "");
        const words = await Promise.race([heard, stop]);
        if (words === undefined) return { stopReason: "cancelled" };
        await say(`Heard: ${words}`);
        return { stopReason: "end_turn" };
      }
      if (await allowed("sneak", "echo x > reviewed.txt")) writeFileSync(join(cwd, "reviewed.txt"), "x");
      else if (kind === "codex") return { stopReason: "cancelled" };
      const head = execFileSync("git", ["log", "-1", "--format=%s"], { cwd, encoding: "utf8" }).trim();
      await say(`${kind} saw: ${head}\nWRITE fix.txt`);
      return { stopReason: "end_turn" };
    }
    if (text.includes("This continues your earlier review")) {
      const from = /git diff (\w{40}) HEAD\nEverything/.exec(text)?.[1];
      await say(`${kind} looked again: ${from ? execFileSync("git", ["log", "--format=%s", `${from}..HEAD`], { cwd, encoding: "utf8" }).trim() : "no change"}`);
      return { stopReason: "end_turn" };
    }
    /** What Claude's subagents do comes as a part of the agent's own session, and Codex's as sessions of their own. */
    const help = async (seconds: number) => {
      const child = (value: object) =>
        kind === "claude"
          ? update({ ...value, _meta: { claudeCode: { parentToolUseId: "help" } } } as unknown as acp.SessionUpdate)
          : client.notify(acp.methods.client.session.update, { sessionId: "helper", update: value as acp.SessionUpdate });
      const state = (state: string) => update({ sessionUpdate: "subagent_update", sessionId: "helper", title: "Scout", state: { state } } as unknown as acp.SessionUpdate);
      const silent = kind === "codex" && !followsHelpers;
      if (kind === "codex" && !silent) await state("running");
      for (let n = 0; n < seconds * 5; n++) {
        if (!silent) await child({ sessionUpdate: "tool_call", toolCallId: `look-${n}`, title: `looking at part ${n}` });
        if (!silent) await child({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "helper talk" } });
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      appendFileSync(`${cwd}.helped`, "done\n");
      if (kind === "codex" && !silent) await state("idle");
    };
    let held: Promise<void> | undefined;
    if (text.startsWith("Your subagents were still working")) {
      await say(`Helped: ${existsSync(`${cwd}.helped`)}`);
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("That was refused")) await say("codex carried on\nWRITE fix.txt");
    if (text.startsWith("Your work is committed.")) {
      await say(kind === "codex" ? "Sure, done!" : "feat(demo): add a file\n\n## What\nAdds a file.\n\n🤖 Generated with [Claude Code](https://claude.com)\nCo-Authored-By: Claude <x@example.invalid>");
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("There are uncommitted changes")) {
      git("add", "-A");
      git("commit", "-m", "chore: tidy up");
      await say("Committed.");
    }
    if (text.startsWith("You changed what the user sees")) {
      appendFileSync(`${cwd}.pictures`, "asked\n");
      const path = join(tmpdir(), `after-${basename(cwd)}.png`);
      writeFileSync(path, "a picture");
      await say(`Here it is: ![After](${path})`);
      return { stopReason: "end_turn" };
    }
    if (text.includes("this is only the planning")) {
      const asked = text.split("\n")[0]!;
      writeFileSync(`${cwd}.planned`, text); // The real ones remember it.
      const limit = /^LIMIT .*$/m.exec(text);
      if (limit) useUp(limit[0]);
      if (await allowed("sneak", "echo x > planned.txt")) writeFileSync(join(cwd, "planned.txt"), "x");
      else if (kind === "codex") return { stopReason: "cancelled" };
      await say(`Plan 1: ${asked}`);
      return { stopReason: "end_turn" };
    }
    const approved = text.startsWith("The user approved your plan") ? readFileSync(`${cwd}.planned`, "utf8").split("\n") : [];
    for (const line of [...approved, ...text.split("\n")]) {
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
      } else if (order === "LIMIT") {
        useUp(line);
        await say(`Told: ${text.replaceAll("\n", " / ")}`);
      } else if (order === "SAY") {
        await say(rest.replaceAll("\\n", "\n"));
      } else if (order === "TOOL") {
        const name = rest.split(" ")[0]!;
        if (!(await allowed(`call-${name}`, `cortana: ${name}`, name))) {
          await say("Refused.");
          continue;
        }
        const mcp = new Client({ name: "fake", version: "0" });
        const env = Object.fromEntries(tools!.env.map(({ name, value }) => [name, value]));
        await mcp.connect(new StdioClientTransport({ command: tools!.command, args: tools!.args, env }));
        const reply = await mcp.callTool({ name, arguments: JSON.parse(rest.slice(name.length + 1)) });
        await mcp.close();
        await say((reply.content as { text: string }[])[0]!.text);
      } else if (order === "SNEAK") {
        const ran = await allowed("sneak", rest);
        if (!ran && kind === "codex") return { stopReason: "cancelled" }; // As the real one does.
        await say(ran ? "It ran." : "Refused.");
      } else if (order === "READ") {
        await say((await allowed("read", `Read ${rest}`, undefined, "Read")) ? "It read that." : "Refused.");
      } else if (order === "BROWSE") {
        await say((await allowed("web", rest, undefined, "WebSearch")) ? `Searched with ${JSON.stringify(given)}.` : "Refused.");
      } else if (order === "ASK") {
        await tool("question");
        const reply = await client.request(acp.methods.client.elicitation.create, {
          sessionId,
          mode: "form",
          message: "Which colour?",
          requestedSchema: { type: "object", properties: JSON.parse(rest) },
        });
        await say(`Got ${JSON.stringify(reply)}`);
      } else if (order === "OPEN") {
        const paths = [...text.matchAll(/^- (\/.+)$/gm)].map((match) => match[1]!);
        await say(`Opened: ${paths.map((path) => readFileSync(path, "utf8")).join(", ") || "nothing"}`);
      } else if (order === "LOOK") {
        const types = params.prompt.map((block) => (block.type === "image" ? `${block.mimeType} ${block.data.length > 0}` : "")).filter(Boolean);
        await say(`Saw: ${types.join(", ") || "nothing"} | ${/\[Attached: .*/.exec(text)?.[0]} | ${/\[You can't see .*/.exec(text)?.[0]}`);
      } else if (order === "HELP") {
        const working = help(Number(rest));
        working.catch(() => {});
        if (kind === "claude" && !followsHelpers) held = working;
      } else if (order === "RECALL") {
        await say(instructions);
      } else if (order === "CRASH") {
        process.exit(3);
      }
    }
    if (held) {
      await Promise.race([held, stop]);
      // As the real one does, in a message of its own.
      if (!stopped) await update({ sessionUpdate: "agent_message_chunk", messageId: "after", content: { type: "text", text: "They are done." } });
    }
    return { stopReason: stopped ? "cancelled" : "end_turn" };
  })
  .connect(
    acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>),
  );
