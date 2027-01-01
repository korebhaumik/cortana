import * as acp from "@agentclientprotocol/sdk";
import type { AgentCommand } from "./commands.ts";
import { Helpers, type Helper } from "./helpers.ts";
import { startAgentProcess, type AgentProcess } from "./process.ts";
import { answerForm, type Answer, type Question } from "./questions.ts";
import { configure, type Applied, type Settings } from "./settings.ts";

export interface OpenSession {
  agent: AgentCommand;
  cwd: string;
  settings: Settings;
  resumeId?: string | undefined;
  /** `helper` is set for what a subagent of its own does. */
  onUpdate(update: acp.SessionUpdate, helper?: Helper): void;
  /** Follows its subagents, so that it isn't ended while they work. */
  helpers?: boolean;
  /** Passes on its questions. Without this, it can only ask in what it writes. */
  ask?: ((question: Question) => Promise<Answer>) | undefined;
  /** Lets it read files and run commands that change nothing. */
  readOnly?: boolean;
  /** Lets it search and read the web, and nothing else. Only Claude Code can be limited like this. */
  web?: boolean;
  /** Turns a coding agent into one that can only use the tools of one server. */
  only?: { instructions: string; background: string; server: acp.McpServerStdio };
}

/** One agent process holding one conversation. */
export class AgentSession {
  readonly id: string;
  /** What the agent says it is using. */
  readonly applied: Applied;
  /** Whether it can take a message while it is working. */
  readonly canSteer: boolean;
  readonly #process: AgentProcess;
  readonly #ctx: acp.ClientContext;
  /** Goes with the first message: the background, and instructions the agent couldn't take as a system prompt. */
  #preface = "";
  #refusals = { count: 0 };
  #helpers = new Helpers();

  private constructor(
    id: string,
    process: AgentProcess,
    ctx: acp.ClientContext,
    applied: Applied,
    canSteer: boolean,
  ) {
    this.id = id;
    this.#process = process;
    this.#ctx = ctx;
    this.applied = applied;
    this.canSteer = canSteer;
  }

  static async open({ agent, cwd, settings, resumeId, onUpdate, helpers: follow, only, readOnly, web, ask }: OpenSession): Promise<AgentSession> {
    const child = startAgentProcess(agent, cwd);
    const calls = new Map<string, acp.ToolCall>();
    const refusals = { count: 0 };
    const helpers = new Helpers();
    let root = "";
    let listening = false; // Resuming may replay history, which is not news.
    const { agent: ctx } = acp
      .client({ name: "cortana" })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
        // Tasks run with full autonomy. Agents still ask, so this is where a project could require approval.
        // A session with limits is refused everything beyond them.
        const refused = only
          ? !isOwnTool(params, calls.get(params.toolCall.toolCallId), only.server.name)
          : web
            ? !isBrowsing(calls.get(params.toolCall.toolCallId))
            : readOnly && !isReading(calls.get(params.toolCall.toolCallId));
        if (refused) refusals.count++;
        const option = (refused ? ["reject_once"] : ["allow_once", "allow_always"])
          .map((kind) => params.options.find((o) => o.kind === kind))
          .find(Boolean);
        return option
          ? { outcome: { outcome: "selected", optionId: option.optionId } }
          : { outcome: { outcome: "cancelled" } };
      })
      .onRequest(acp.methods.client.elicitation.create, ({ params }) => (ask ? answerForm(params, ask) : { action: "decline" }))
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        const { update } = params;
        if ((only || readOnly || web) && update.sessionUpdate === "tool_call") calls.set(update.toolCallId, update);
        if (listening) onUpdate(update, helpers.read(params, root));
      })
      .connect(child.stream);

    let preface = "";
    // Claude Code can drop its own tools, and ignore your personal settings, which might allow edits.
    const tools = only ? [] : web ? WEB_TOOLS : ["Read", "Grep", "Glob", "Bash"];
    const _meta = { claudeCode: { options: { tools, settingSources: [], strictMcpConfig: true } } };
    const limits = only || readOnly || web ? { _meta } : {};
    const setUp = async () => {
      const init = await ctx.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "cortana", version: "0.0.0" },
        clientCapabilities: {
          ...(ask ? { elicitation: { form: {} } } : {}),
          // Without this, Codex says nothing about its subagents. Claude's adapter would no longer keep
          // the turn open for them if it were told the same.
          ...(follow && agent.id === "codex" ? { subagents: {} } : {}),
        },
      });
      let id = resumeId;
      let options: acp.SessionConfigOption[];
      if (id) {
        const resumed = await ctx.request(acp.methods.agent.session.resume, {
          sessionId: id,
          cwd,
          mcpServers: [],
          ...limits,
        });
        options = resumed.configOptions ?? [];
      } else {
        const takesPrompt = !!init.agentCapabilities?.sessionCapabilities?.systemPrompt?.mode?.override;
        const created = await ctx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: only ? [only.server] : [],
          ...(only && takesPrompt
            ? { systemPrompt: { mode: "override", content: [{ type: "text", text: only.instructions }] } }
            : {}),
          ...limits,
        });
        if (only) preface = `${takesPrompt ? "" : `<instructions>\n${only.instructions}\n</instructions>\n\n`}${only.background}\n\n`;
        id = created.sessionId;
        options = created.configOptions ?? [];
      }
      const applied = await configure(ctx, id, options, settings);
      root = id;
      listening = true;
      const steering = init._meta?.steering as { supported?: boolean } | undefined;
      const session = new AgentSession(id, child, ctx, applied, steering?.supported === true);
      session.#preface = preface;
      session.#refusals = refusals;
      session.#helpers = helpers;
      return session;
    };
    try {
      return await child.during(setUp());
    } catch (error) {
      await child.stop();
      throw error;
    }
  }

  /** How many requests were refused because of the session's limits. */
  get refusals(): number {
    return this.#refusals.count;
  }

  /** How many of its subagents are still working. */
  get helpersRunning(): number {
    return this.#helpers.running;
  }

  /** Resolves once its subagents are done, or the session is cancelled. */
  helpersDone(): Promise<void> {
    return this.#process.during(this.#helpers.done());
  }

  async prompt(message: string, pictures: { data: string; mimeType: string }[] = []): Promise<acp.StopReason> {
    const text = this.#preface + message;
    this.#preface = "";
    const prompt: acp.ContentBlock[] = [{ type: "text", text }, ...pictures.map((picture) => ({ type: "image" as const, ...picture }))];
    const turn = this.#ctx.request(acp.methods.agent.session.prompt, { sessionId: this.id, prompt });
    return (await this.#process.during(turn)).stopReason;
  }

  /** Adds a message to the running turn. False means the caller should send it as the next turn. */
  async steer(text: string): Promise<boolean> {
    if (!this.canSteer) return false;
    try {
      const reply = await this.#ctx.request<{ outcome?: string }>("_session/steering", {
        sessionId: this.id,
        prompt: [{ type: "text", text }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      });
      return reply.outcome === "injected";
    } catch {
      return false;
    }
  }

  async cancel(): Promise<void> {
    this.#helpers.release();
    await this.#process.noteCommands().catch(() => {});
    await this.#ctx.notify(acp.methods.agent.session.cancel, { sessionId: this.id });
  }

  close(): Promise<void> {
    return this.#process.stop();
  }
}

const WEB_TOOLS = ["WebSearch", "WebFetch"];
const isBrowsing = (call: acp.ToolCall | undefined) => WEB_TOOLS.includes(toolOf(call) ?? "");

/** Claude Code asks before reading outside its folder, which is harmless. Everything else could change something. */
const isReading = (call: acp.ToolCall | undefined) => ["Read", "Grep", "Glob"].includes(toolOf(call) ?? "");

/** Claude's adapter names the tool here when it announces the call, but not in the request that follows. */
const toolOf = (call: acp.ToolCall | undefined) => (call?._meta?.claudeCode as { toolName?: string } | undefined)?.toolName;

/**
 * Whether a request is for a tool of the given server. It goes by the fields the agents fill in
 * themselves, never by text such as a title, which a shell command could imitate.
 */
export function isOwnTool(request: acp.RequestPermissionRequest, call: acp.ToolCall | undefined, server: string): boolean {
  const claude = request.toolCall._meta?.claudeCode as { toolName?: string; mcpServer?: { name?: string } } | undefined;
  if (claude) return claude.mcpServer?.name === server && !!claude.toolName?.startsWith(`mcp__${server}__`);
  const input = call?.rawInput as { server?: string } | undefined;
  return request._meta?.is_mcp_tool_approval === true && call?._meta?.is_mcp_tool_call === true && input?.server === server;
}

/** Keeps only what the agent said after its last action, which is its answer. */
export function nextText(text: string, update: acp.SessionUpdate): string {
  if (update.sessionUpdate === "tool_call") return "";
  if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") return text + update.content.text;
  return text;
}
