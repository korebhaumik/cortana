import { randomBytes } from "node:crypto";
import { MODEL_NAMES } from "../agents/profiles.ts";
import { branchName } from "../branch-name.ts";
import type { Hello, TaskEvent } from "../protocol.ts";
import { HubStore, type HubTask } from "../store/hub-store.ts";
import type { Chat, Command, Message } from "./chat.ts";
import { Relay } from "./relay.ts";
import { clip, plain, redactor } from "./text.ts";
import { WorkerLink } from "./worker-link.ts";

export interface HubOptions {
  chat: Chat;
  owner: { guildId: string; channelId: string; ownerId: string };
  port: number;
  key: string;
  secrets: string[];
  database: string;
  log?(line: string): void;
  statusEveryMs?: number;
}

export class Hub {
  readonly #options: HubOptions;
  readonly #store: HubStore;
  readonly #relay: Relay;
  #link!: WorkerLink;
  #closing = false;

  private constructor(options: HubOptions) {
    this.#options = options;
    this.#store = new HubStore(options.database);
    this.#relay = new Relay(options.chat, redactor(options.secrets), options.log ?? (() => {}), options.statusEveryMs);
  }

  static async start(options: HubOptions): Promise<Hub> {
    const hub = new Hub(options);
    await options.chat.start();
    hub.#link = await WorkerLink.listen({
      port: options.port,
      key: options.key,
      onHello: (hello) => hub.#reconcile(hello),
      onEvent: (host, taskId, seq, event) => hub.#event(host, taskId, seq, event),
      ...(options.log ? { log: options.log } : {}),
    });
    options.chat.onCommand((command) => hub.#command(command));
    options.chat.onMessage((message) => hub.#message(message));
    return hub;
  }

  get port(): number {
    return this.#link.port;
  }

  async close(): Promise<void> {
    this.#closing = true;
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
      case "stop":
        return this.#stop(command);
      default:
        return "I don't know that command.";
    }
  }

  async #start({ project = "", prompt = "", model = "opus", reasoning = "medium" }: Command["options"]): Promise<string> {
    const worker = this.#link.workers()[0];
    if (!worker) return "No worker is connected. Start one with `cortana worker`.";
    const name = MODEL_NAMES.find((known) => known === model);
    if (!name) return `I don't know the model "${plain(model)}". Choose one of: ${MODEL_NAMES.join(", ")}.`;
    if (!prompt.trim()) return "Tell me what to do in `prompt`.";
    if (!worker.projects.includes(project)) {
      const known = worker.projects.map((name) => `\`${name}\``).join(", ") || "none yet";
      return `${plain(worker.host)} has no project called "${plain(project)}". It has: ${known}.`;
    }
    if (this.#store.active(worker.host).length >= worker.maxTasks) {
      return `${plain(worker.host)} is at its limit of ${worker.maxTasks}. Wait for a task to finish, or use \`/stop\`.`;
    }
    const task = { id: randomBytes(3).toString("hex"), project, host: worker.host, prompt, model, reasoning };
    const { threadId, messageId } = await this.#options.chat.openThread(
      clip(redactor(this.#options.secrets)(prompt).replace(/\s+/g, " "), 90),
      this.#relay.status({ ...task, state: "queued", branch: null }),
    );
    this.#store.add({ ...task, thread_id: threadId, status_id: messageId });
    const { id: taskId } = task;
    if (!this.#link.send(worker.host, { type: "start", taskId, project, prompt, branch: branchName(prompt), model: name, reasoning })) {
      this.#fail(this.#store.get(taskId)!, "The worker disconnected before the task could start.");
    }
    return `Started \`${taskId}\` in <#${threadId}>.`;
  }

  #status(): string {
    const workers = this.#link.workers().map((w) => plain(w.host)).join(", ");
    const tasks = this.#store.recent(8).map((t) => `\`${t.id}\` ${t.state} · ${plain(t.project)} · <#${t.thread_id}>`);
    return [`**Worker:** ${workers || "none connected"}`, ...(tasks.length ? tasks : ["No tasks yet."])].join("\n");
  }

  #agents(): string {
    const workers = this.#link.workers();
    if (!workers.length) return "No worker is connected.";
    return workers
      .map(({ host }) => {
        const agents = this.#link.agents(host)?.map((a) => `${a.ready ? "✅" : "❌"} ${a.id}: ${plain(a.detail)}`);
        return [`**${plain(host)}**`, ...(agents ?? ["Still checking. Try again in a few seconds."])].join("\n");
      })
      .join("\n");
  }

  #stop({ options, channelId }: Command): string {
    const running = this.#store.active();
    const id = options.task?.trim();
    const task = id ? this.#store.get(id) : (this.#store.byThread(channelId) ?? (running.length === 1 ? running[0] : undefined));
    if (!task) return id ? "There's no task with that ID. See `/status`." : "Say which task, or use this in its thread. See `/status`.";
    if (task.state !== "queued" && task.state !== "running") return `\`${task.id}\` isn't running. It is ${task.state}.`;
    return this.#link.send(task.host, { type: "stop", taskId: task.id })
      ? `Stopping \`${task.id}\`. I'll confirm in its thread.`
      : `${plain(task.host)} isn't connected, so the stop was **not** delivered. The task may still be running there.`;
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
    if (event.kind === "running") this.#store.setState(taskId, "running", event.branch);
    if (event.kind === "settings") this.#store.setSettings(taskId, event.model, event.reasoning);
    if (event.kind === "finished") this.#store.setState(taskId, event.state, event.branch);
    this.#relay.show(this.#store.get(taskId)!, event);
  }

  /** Closes tasks the worker has no record of, because the link dropped before it received them. */
  #reconcile(hello: Hello): void {
    const known = new Set(hello.taskIds);
    for (const task of this.#store.active(hello.host)) {
      if (!known.has(task.id)) this.#fail(task, "The worker never received this task. Start it again.");
    }
  }

  #fail(task: HubTask, text: string): void {
    this.#store.setState(task.id, "failed");
    this.#relay.show({ ...task, state: "failed" }, { kind: "finished", state: "failed", text, commits: 0, files: [], uncommitted: 0 });
  }
}
