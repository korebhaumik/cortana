import { randomBytes } from "node:crypto";
import { MODEL_NAMES, profileFor } from "../agents/profiles.ts";
import { branchName } from "../branch-name.ts";
import { PROTOCOL, type FinalState, type Hello, type JoinReply, type JoinRequest, type TaskEvent } from "../protocol.ts";
import { HubStore, type HubTask } from "../store/hub-store.ts";
import { Cards } from "./cards.ts";
import type { Chat, Command, Message } from "./chat.ts";
import { chooseHost, findHost, type HostView } from "./choose-host.ts";
import { Enrolment } from "./enrolment.ts";
import { MAX_FACTS, Memory } from "./memory.ts";
import { Relay } from "./relay.ts";
import { clip, plain, redactor } from "./text.ts";
import { hashKey, WorkerLink } from "./worker-link.ts";

export interface HubOptions {
  chat: Chat;
  owner: { guildId: string; channelId: string; ownerId: string };
  port: number;
  /** The worker on this same Mac, which needs no code. */
  local: { name: string; key: string };
  /** Where other hosts connect. */
  address?(): string | undefined;
  secrets: string[];
  database: string;
  /** Cortana's lasting facts, as a Markdown file. */
  memory: string;
  log?(line: string): void;
  statusEveryMs?: number;
  heartbeatMs?: number;
  /** How long a host may be gone before its tasks say so. */
  offlineAfterMs?: number;
}

export class Hub {
  readonly #options: HubOptions;
  readonly #store: HubStore;
  readonly #relay: Relay;
  readonly #cards: Cards;
  readonly #memory: Memory;
  readonly #enrolment = new Enrolment();
  #link!: WorkerLink;
  readonly #missing = new Map<string, NodeJS.Timeout>();
  readonly #announced = new Set<string>();
  #closing = false;

  private constructor(options: HubOptions) {
    this.#options = options;
    this.#store = new HubStore(options.database);
    this.#relay = new Relay(options.chat, redactor(options.secrets), options.log ?? (() => {}), options.statusEveryMs);
    this.#cards = new Cards(options.chat);
    this.#memory = new Memory(options.memory, redactor(options.secrets));
    this.#addLocal(options.local.name, hashKey(options.local.key));
  }

  static async start(options: HubOptions): Promise<Hub> {
    const hub = new Hub(options);
    await options.chat.start();
    hub.#link = new WorkerLink({
      port: options.port,
      hostFor: (keyHash) => hub.#store.hostFor(keyHash),
      joinOpen: () => hub.#enrolment.open,
      onJoin: (request, reply) => void hub.#join(request, reply),
      onHello: (host, hello) => hub.#reconcile(host, hello),
      onReady: (host) => hub.#back(host),
      onLost: (host) => hub.#lost(host),
      onEvent: (host, taskId, seq, event) => hub.#event(host, taskId, seq, event),
      ...(options.address ? { address: options.address } : {}),
      ...(options.log ? { log: options.log } : {}),
      ...(options.heartbeatMs ? { heartbeatMs: options.heartbeatMs } : {}),
    });
    await hub.#link.start();
    options.chat.onCommand((command) => hub.#command(command));
    options.chat.onButton(async (press) =>
      hub.#isOwner(press) ? hub.#cards.press(press) : "This Cortana belongs to someone else.",
    );
    options.chat.onMessage((message) => hub.#message(message));
    for (const { name } of hub.#store.hosts()) hub.#lost(name); // Until each one connects.
    return hub;
  }

  get port(): number {
    return this.#link.port;
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#cards.close();
    for (const timer of this.#missing.values()) clearTimeout(timer);
    await this.#link.close();
    await this.#relay.settle();
    await this.#options.chat.stop();
    this.#store.close();
  }

  #isOwner({ userId, guildId }: { userId: string; guildId: string | null }): boolean {
    return userId === this.#options.owner.ownerId && guildId === this.#options.owner.guildId;
  }

  async #command(command: Command): Promise<string> {
    if (!this.#isOwner(command)) return "This Cortana belongs to someone else.";
    if (command.channelId !== this.#options.owner.channelId && !this.#store.byThread(command.channelId)) {
      return "Use this in Cortana's channel or in a task thread.";
    }
    switch (command.name) {
      case "task":
        return this.#start(command.options);
      case "status":
        return this.#status();
      case "agents":
        return this.#agents();
      case "hosts":
        return this.#hosts(command.options);
      case "stop":
        return this.#stop(command);
      case "memory":
        return this.#remembered();
      case "forget": {
        const result = this.#memory.forget(command.options.fact ?? "");
        return "forgot" in result ? `Forgot: ${plain(result.forgot)}` : result.problem;
      }
      default:
        return "I don't know that command.";
    }
  }

  async #start({ project = "", prompt = "", model = "opus", reasoning = "medium", host: named }: Command["options"]): Promise<string> {
    if (!this.#link.workers().length) return "No worker is connected. Start one with `cortana worker`.";
    const name = MODEL_NAMES.find((known) => known === model);
    if (!name) return `I don't know the model "${plain(model)}". Choose one of: ${MODEL_NAMES.join(", ")}.`;
    if (!prompt.trim()) return "Tell me what to do in `prompt`.";
    const { agent } = profileFor(name, "");
    const usual = this.#store.usualHost(project);
    const choice = chooseHost(this.#hostViews(), { project, agent, host: named, usual });
    if ("problem" in choice) return choice.problem;
    const host = choice.host.name;
    const full = this.#store.active(host).length >= this.#link.hello(host)!.maxTasks;
    const task = { id: randomBytes(3).toString("hex"), project, host, prompt, model, reasoning };
    const { threadId, messageId } = await this.#options.chat.openThread(
      clip(redactor(this.#options.secrets)(prompt).replace(/\s+/g, " "), 90),
      this.#relay.status({ ...task, state: "queued", branch: null }),
    );
    this.#store.add({ ...task, thread_id: threadId, status_id: messageId });
    const { id: taskId } = task;
    if (!this.#link.send(host, { type: "start", taskId, project, prompt, branch: branchName(prompt), model: name, reasoning })) {
      this.#fail(this.#store.get(taskId)!, "The worker disconnected before the task could start.");
    }
    return `${full ? "Queued" : "Started"} \`${taskId}\` on ${plain(host)} in <#${threadId}>.`;
  }

  #hostViews(): HostView[] {
    return this.#store.hosts().map(({ name, paused }) => {
      const hello = this.#link.hello(name);
      const { portable = false, savingPower = false, agents } = this.#link.condition(name) ?? {};
      const active = this.#store.active(name).length;
      return { name, online: !!hello, paused: !!paused, projects: hello?.projects ?? [], active, maxTasks: hello?.maxTasks ?? 1, portable, savingPower, agents };
    });
  }

  #status(): string {
    const workers = this.#link.workers().map(plain).join(", ");
    const tasks = this.#store.recent(8).map((t) => `\`${t.id}\` ${t.state} · ${plain(t.project)} · <#${t.thread_id}>`);
    return [`**Connected:** ${workers || "no hosts"}`, ...(tasks.length ? tasks : ["No tasks yet."])].join("\n");
  }

  #remembered(): string {
    const facts = this.#memory.facts();
    if (!facts.length) return "I haven't saved anything yet.";
    const lines = facts.map((fact, n) => `${n + 1}. ${plain(redactor(this.#options.secrets)(fact))}`);
    const ignored = facts.length - MAX_FACTS;
    return [
      `**${facts.length} of ${MAX_FACTS} facts.** Remove one with \`/forget\`.`,
      ...(ignored > 0 ? [`⚠️ Over the limit, so I ignore the last ${ignored}.`] : []),
      ...lines,
    ].join("\n");
  }

  #agents(): string {
    const workers = this.#link.workers();
    if (!workers.length) return "No worker is connected.";
    return workers
      .map((host) => {
        const agents = this.#link.condition(host)?.agents?.map((a) => `${a.ready ? "✅" : "❌"} ${a.id}: ${plain(a.detail)}`);
        return [`**${plain(host)}**`, ...(agents ?? ["Still checking. Try again in a few seconds."])].join("\n");
      })
      .join("\n");
  }

  #hosts({ action, host = "", project = "" }: Command["options"]): string {
    if (action === "add") {
      const address = this.#options.address?.();
      if (!address) return "Tailscale is off on this Mac, so other hosts can't reach it. Turn it on and try again.";
      const code = this.#enrolment.issue();
      const command = `npm run cortana -- worker join ${address}:${this.port} ${code}`;
      return `On the new Mac, run this within 10 minutes. I'll then ask you here to confirm it.\n\`\`\`\n${command}\n\`\`\``;
    }
    if (action === "remove") return this.#remove(host);
    if (action === "pause" || action === "resume" || action === "usual") {
      const found = findHost(this.#store.hosts(), host);
      if (!found) return `I don't know a single host matching "${plain(host)}". See \`/hosts list\`.`;
      if (action === "usual") {
        this.#store.setUsualHost(project, found.name);
        return `${plain(project)} now runs on ${plain(found.name)} whenever it can.`;
      }
      this.#store.setPaused(found.name, action === "pause");
      return action === "pause"
        ? `${plain(found.name)} gets no new tasks. What it already has carries on.`
        : `${plain(found.name)} takes tasks again.`;
    }
    return this.#store
      .hosts()
      .map(({ name, paused }) => {
        const hello = this.#link.hello(name);
        const active = this.#store.active(name);
        const running = active.filter((task) => task.state === "running").length;
        const facts = [
          ...(paused ? ["paused"] : []),
          ...(this.#link.condition(name)?.savingPower ? ["on battery, so only if you name it"] : []),
          ...(hello ? [`${running} of ${hello.maxTasks} running`] : []),
          ...(active.length > running ? [`${active.length - running} queued`] : []),
          ...(hello ? [`projects: ${code(hello.projects) || "none yet"}`] : []),
        ];
        return [`${hello ? "🟢" : "⚪"} **${plain(name)}**${hello ? "" : " offline"}`, ...facts].join(" · ");
      })
      .join("\n");
  }

  /** Revokes a host's key and cuts its connection. */
  #remove(name: string): string {
    const host = this.#store.host(name.trim());
    if (!host) return `There's no host called "${plain(name)}". See \`/hosts list\`.`;
    if (host.key_hash === hashKey(this.#options.local.key)) return "That is the Mac this hub runs on, so it can't be removed.";
    const tasks = this.#store.active(host.name);
    const reached = tasks.filter((task) => this.#link.send(host.name, { type: "stop", taskId: task.id })).length;
    this.#store.removeHost(host.name);
    clearTimeout(this.#missing.get(host.name));
    this.#missing.delete(host.name);
    this.#announced.delete(host.name);
    // Give the stops a moment to leave before cutting the connection. Its key is already refused.
    setTimeout(() => this.#link.drop(host.name), tasks.length ? 250 : 0);
    for (const task of tasks) {
      const told = reached ? "I told it to stop this task." : "It wasn't connected, so this task may still be running there.";
      this.#end(task, "interrupted", `${host.name} was removed. ${told}`);
    }
    return `Removed ${plain(host.name)}. Its key no longer works.`;
  }

  /** A new Mac with a code. It is only added once you confirm it. */
  async #join(request: JoinRequest, reply: (reply: JoinReply) => boolean): Promise<void> {
    const refuse = (reason: string) => void reply({ type: "refused", reason });
    if (!this.#enrolment.check(request.code)) return refuse("That code is wrong or has expired. Get a new one with /hosts add.");
    if (request.protocol !== PROTOCOL) return refuse("The hub runs a different version of Cortana. Update both.");
    const { name, projects, agents } = request;
    if (this.#store.host(name)) {
      return refuse(`There's already a host called ${name}. Remove it with /hosts remove, or change this Mac's name in config.json.`);
    }
    this.#enrolment.cancel();
    const ready = agents.filter((agent) => agent.ready).map((agent) => agent.id);
    const text = [
      `**${plain(name)}** wants to join. Only confirm if you just ran the join command there.`,
      `Agents: ${code(ready) || "none ready"}`,
      `Projects: ${code(projects) || "none yet"}`,
    ].join("\n");
    let answer: string | undefined;
    try {
      answer = await this.#cards.ask(clip(text, 1800), ["Confirm", "Decline"], Enrolment.LIFETIME_MS);
    } catch {
      return refuse("The hub couldn't ask you in Discord. Try again.");
    }
    if (answer !== "Confirm") return refuse(answer ? "You declined it in Discord." : "Nobody confirmed it in time.");
    this.#store.addHost(name, hashKey(request.key));
    if (!reply({ type: "joined", name })) this.#store.removeHost(name); // It stopped waiting.
  }

  #addLocal(name: string, keyHash: string): void {
    const taken = this.#store.host(name);
    if (taken && taken.key_hash !== keyHash) {
      this.#store.close();
      throw new Error(`Another host is already called ${name}. Change this Mac's name in config.json.`);
    }
    if (this.#store.hostFor(keyHash) !== name) this.#store.addHost(name, keyHash);
  }

  #stop({ options, channelId }: Command): string {
    const running = this.#store.active();
    const id = options.task?.trim();
    const task = id ? this.#store.get(id) : (this.#store.byThread(channelId) ?? (running.length === 1 ? running[0] : undefined));
    if (!task) return id ? "There's no task with that ID. See `/status`." : "Say which task, or use this in its thread. See `/status`.";
    if (task.state !== "queued" && task.state !== "running") return `\`${task.id}\` isn't running. It is ${task.state}.`;
    this.#store.setStopping(task.id, true);
    if (this.#link.send(task.host, { type: "stop", taskId: task.id })) return `Stopping \`${task.id}\`. I'll confirm in its thread.`;
    this.#relay.say(task, `Stop pending. ${task.host} isn't connected, so this may still be running there. I'll stop it when it's back.`);
    this.#relay.update(this.#store.get(task.id)!);
    return `${plain(task.host)} isn't connected. I'll stop \`${task.id}\` as soon as it's back.`;
  }

  /** A short drop is normal, so its tasks only mention it after a while. */
  #lost(host: string): void {
    if (this.#closing || !this.#store.host(host)) return;
    clearTimeout(this.#missing.get(host));
    const announce = () => {
      this.#missing.delete(host);
      const tasks = this.#store.active(host);
      this.#relay.setOffline(host, true, tasks);
      if (!tasks.length) return;
      this.#announced.add(host);
      for (const task of tasks) {
        this.#relay.say(task, `🔌 ${host} is offline. The task stays with it, and I'll post what happened when it's back.`);
      }
    };
    this.#missing.set(host, setTimeout(announce, this.#options.offlineAfterMs ?? 60_000));
  }

  #back(host: string): void {
    clearTimeout(this.#missing.get(host));
    this.#missing.delete(host);
    const tasks = this.#store.active(host);
    this.#relay.setOffline(host, false, tasks);
    const announced = this.#announced.delete(host);
    for (const task of tasks) {
      if (announced) this.#relay.say(task, `${host} is back.`);
      if (task.stopping) this.#link.send(host, { type: "stop", taskId: task.id });
    }
  }

  /** A reply in a task's thread goes straight to its agent. */
  async #message(message: Message): Promise<void> {
    if (!this.#isOwner(message)) return;
    const task = this.#store.byThread(message.channelId);
    if (!task) return;
    if (message.hasAttachments) this.#relay.say(task, "I can't pass attachments on yet, so the agent only gets your text.");
    if (!message.text.trim()) return;
    if (!this.#link.send(task.host, { type: "message", taskId: task.id, text: message.text })) {
      this.#relay.say(task, `${task.host} isn't connected, so that message wasn't delivered. Send it again later.`);
    }
  }

  #event(host: string, taskId: string, seq: number, event: TaskEvent): void {
    if (this.#closing) return;
    if (this.#store.get(taskId)?.host !== host || !this.#store.isNew(taskId, seq)) return;
    if (event.kind === "queued") this.#store.setState(taskId, "queued");
    if (event.kind === "running") this.#store.setState(taskId, "running", event.branch);
    if (event.kind === "settings") this.#store.setSettings(taskId, event.model, event.reasoning);
    if (event.kind === "finished") {
      this.#store.setState(taskId, event.state, event.branch);
      this.#store.setStopping(taskId, false);
    }
    this.#relay.show(this.#store.get(taskId)!, event);
  }

  /** Closes tasks the worker has no record of, because the link dropped before it received them. */
  #reconcile(host: string, hello: Hello): void {
    const known = new Set(hello.taskIds);
    for (const task of this.#store.active(host)) {
      if (!known.has(task.id)) this.#fail(task, "The worker never received this task. Start it again.");
    }
  }

  #fail(task: HubTask, text: string): void {
    this.#end(task, "failed", text);
  }

  #end(task: HubTask, state: FinalState, text: string): void {
    this.#store.setState(task.id, state);
    this.#relay.show({ ...task, state }, { kind: "finished", state, text, commits: 0, files: [], uncommitted: 0 });
  }
}

const code = (names: string[]) => names.map((name) => `\`${name.replaceAll("`", "")}\``).join(", ");
