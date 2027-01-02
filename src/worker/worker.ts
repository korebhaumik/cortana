import { WebSocket } from "ws";
import { AGENTS, type AgentCommand, type AgentId } from "../agents/commands.ts";
import { checkAgent } from "../agents/readiness.ts";
import { PLAN_AGENTS, readUsage } from "../agents/usage.ts";
import type { Awake } from "../awake.ts";
import type { WorkerConfig } from "../config.ts";
import { isActive, PERSONAL, PROTOCOL, toWorker, type PullAnswer, type PullChange, type ReleaseAnswer, type Condition, type TaskEvent, type ToHub, type ToWorker } from "../protocol.ts";
import { WorkerStore } from "../store/worker-store.ts";
import type { Fetch } from "./files.ts";
import { hubUrl as urlOf } from "../network.ts";
import { Follower } from "./follow.ts";
import { readPower } from "./power.ts";
import { changePull, lookAtPull } from "./merge.ts";
import { pullStates, type PullRequest } from "./pull-request.ts";
import { latestRelease } from "./release.ts";
import { Runner } from "./runner.ts";

const CHECK_AGENTS_MS = 10 * 60_000;
const CHECK_POWER_MS = 30_000;
const CHECK_PROJECTS_MS = 2000;

export interface WorkerOptions {
  config: WorkerConfig;
  /** Reads the projects again, so that adding or removing one needs no restart. */
  projects?(): WorkerConfig["projects"];
  hubUrl: string;
  key: string;
  agents?: Record<AgentId, AgentCommand>;
  check?: typeof checkAgent;
  usage?: typeof readUsage;
  power?: typeof readPower;
  database: string;
  worktrees: string;
  /** The folder for work that belongs to no project. */
  personal: string;
  /** Where files you attach are saved. */
  attachments: string;
  log?(line: string): void;
  retryMs?: number;
  /** How long a question may wait before the agent goes on without an answer. */
  answerMs?: number;
  /** Downloads attachments. */
  fetch?: Fetch;
  /** The GitHub command-line tool. */
  gh?: string;
  /** How often to look for tasks whose plan has a new limit, and how long after the reset they go on. */
  limits?: { everyMs: number; marginMs: number };
  /** How often to look at the pull requests of finished tasks. */
  followMs?: number;
  /** Keeps this Mac awake during tasks. */
  awake?: Pick<Awake, "hold">;
}

/** Keeps a connection to the hub. Tasks carry on without it, and their events are sent when it returns. */
export class Worker {
  readonly #options: WorkerOptions;
  /** Shared with the runner, which looks up a project each time it needs one. */
  readonly #config: WorkerConfig;
  readonly #store: WorkerStore;
  readonly #runner: Runner;
  readonly #follower: Follower;
  #socket: WebSocket | undefined;
  #welcomed = false;
  #condition: Condition | undefined;
  /** Why the projects couldn't be read last time, so that the log says it once. */
  #unread: string | undefined;
  readonly #checks: NodeJS.Timeout[];
  #retry: NodeJS.Timeout | undefined;
  /** Which of the places where the hub may be is tried. */
  #attempt = 0;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(options: WorkerOptions) {
    this.#options = options;
    this.#config = { ...options.config };
    this.#store = new WorkerStore(options.database);
    this.#runner = new Runner({
      config: this.#config,
      store: this.#store,
      agents: options.agents ?? AGENTS,
      check: options.check ?? checkAgent,
      worktrees: options.worktrees,
      personal: options.personal,
      attachments: options.attachments,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.gh ? { gh: options.gh } : {}),
      ...(options.awake ? { awake: options.awake } : {}),
      ...(options.limits ? { limits: options.limits } : {}),
      usage: (agent) => (options.usage ?? readUsage)(agent, options.log),
      answerMs: options.answerMs ?? 12 * 3_600_000,
      emit: (taskId, event) => this.#emit(taskId, event),
    });
    this.#follower = new Follower({
      config: this.#config,
      store: this.#store,
      followUp: (...news) => this.#runner.followUp(...news),
      say: (taskId, text) => this.#emit(taskId, { kind: "notice", text }),
      mayStart: () => !!this.#condition && !this.#condition.savingPower,
      log: options.log,
      gh: options.gh,
      everyMs: options.followMs,
    });
    this.#connect();
    void this.#checkPower().then(() => this.#checkAgents());
    this.#checks = [
      setInterval(() => void this.#checkPower(), CHECK_POWER_MS),
      setInterval(() => void this.#checkAgents(), CHECK_AGENTS_MS),
      setInterval(() => this.#checkProjects(), CHECK_PROJECTS_MS),
    ];
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }

  async #close(): Promise<void> {
    await Promise.all([this.#follower.close(), this.#runner.close()]);
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#checks.forEach(clearInterval);
    this.#socket?.close();
    this.#store.close();
  }

  async #checkAgents(): Promise<void> {
    const ids = Object.keys(AGENTS) as AgentId[];
    const agents = await Promise.all(ids.map((id) => (this.#options.check ?? checkAgent)(id)));
    this.#update({ agents });
  }

  async #checkPower(): Promise<void> {
    const { portable, onBattery } = await (this.#options.power ?? readPower)();
    this.#update({ portable, savingPower: onBattery && !this.#config.workOnBattery });
  }

  /** If the settings can't be read, such as halfway through an edit, the projects stay as they were. */
  #checkProjects(): void {
    const { projects: read, log } = this.#options;
    if (!read) return;
    try {
      const projects = read();
      this.#unread = undefined;
      if (JSON.stringify(projects) === JSON.stringify(this.#config.projects)) return;
      const before = this.#projects().join();
      this.#config.projects = projects;
      if (this.#projects().join() === before) return; // Only settings of a project, which the hub doesn't need.
      log?.(`projects are now: ${Object.keys(projects).join(", ") || "none"}`);
      this.#send({ type: "projects", projects: this.#projects() });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown error";
      if (reason !== this.#unread) log?.(`could not read the projects again, so they stay as they were: ${reason}`);
      this.#unread = reason;
    }
  }

  #projects(): string[] {
    return [...Object.keys(this.#config.projects), PERSONAL];
  }

  /** Looked up only when you ask, since it starts each agent for a moment. */
  async #reportUsage(id: string): Promise<void> {
    const { usage = readUsage, log } = this.#options;
    const agents = await Promise.all(
      PLAN_AGENTS.map(async (agent) => {
        const known = this.#condition?.agents?.find((each) => each.id === agent);
        return known && !known.ready ? { id: agent, limits: [], problem: known.detail } : usage(agent, log);
      }),
    );
    this.#send({ type: "usage", id, agents });
  }

  async #release(name: string): Promise<ReleaseAnswer> {
    const { projects } = this.#config;
    const project = Object.hasOwn(projects, name) ? projects[name] : undefined;
    return project ? latestRelease(project.path, this.#options.gh) : { unsure: true }; // It was just removed here.
  }

  /** Only for a task of this Mac, and only while its agent doesn't work on it. */
  async #pull(taskId: string, change?: PullChange): Promise<PullAnswer> {
    const task = this.#store.get(taskId);
    if (!task?.pr) return { problem: "this Mac doesn't know of a pull request for it" };
    if (isActive(task.state)) return { problem: "the task is working again" };
    const { projects } = this.#config;
    const project = Object.hasOwn(projects, task.project) ? projects[task.project] : undefined;
    const options = {
      url: (JSON.parse(task.pr) as PullRequest).url,
      local: project && task.branch ? { repo: project.path, branch: task.branch } : undefined,
      gh: this.#options.gh,
    };
    return change ? changePull(options, change) : lookAtPull(options);
  }

  /** Without an answer, the hub says that this Mac didn't reply. */
  async #reply(id: string, work: () => Promise<ToHub>): Promise<void> {
    try {
      this.#send(await work());
    } catch (error) {
      this.#options.log?.(`could not answer the hub's request ${id}: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  #update(change: Partial<Condition>): void {
    const next = { portable: false, savingPower: false, ...this.#condition, ...change };
    const changed = JSON.stringify(next) !== JSON.stringify(this.#condition);
    this.#condition = next;
    if (changed) this.#sendCondition();
  }

  #sendCondition(): void {
    if (this.#welcomed && this.#condition) this.#send({ type: "condition", ...this.#condition });
  }

  #emit(taskId: string, event: TaskEvent): void {
    const seq = this.#store.addEvent(taskId, event);
    if (this.#welcomed) this.#send({ type: "event", taskId, seq, event });
  }

  #send(message: ToHub): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  #connect(): void {
    const { hubUrl, key, log, retryMs = 2000 } = this.#options;
    const { port } = new URL(hubUrl);
    const places = [...new Set([hubUrl, ...this.#store.hub().hubs.map((hub) => urlOf(hub, Number(port)))])];
    const place = places[this.#attempt % places.length]!;
    const socket = new WebSocket(place, { headers: { authorization: `Bearer ${key}` }, handshakeTimeout: 10_000 });
    this.#socket = socket;
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, 15_000);
    socket.on("pong", () => (alive = true));
    socket.on("open", () => {
      this.#send({ type: "hello", protocol: PROTOCOL, projects: this.#projects(), maxTasks: this.#config.maxTasks, tasks: this.#store.report() });
    });
    socket.on("message", (data) => {
      let message: ToWorker;
      try {
        message = toWorker.parse(JSON.parse(data.toString()));
      } catch {
        return log?.("ignored a message from the hub that this version does not understand");
      }
      this.#receive(message);
    });
    socket.on("error", (error) =>
      log?.(
        error.message.includes("401")
          ? "the hub doesn't accept this Mac. If it was removed, join again with a code from /hosts add"
          : `hub connection: ${error.message}`,
      ),
    );
    socket.on("close", (_code, reason) => {
      if (reason.length) log?.(reason.toString());
      clearInterval(heartbeat);
      this.#welcomed = false;
      this.#attempt++;
      if (!this.#closed) this.#retry = setTimeout(() => this.#connect(), retryMs);
    });
  }

  #receive(message: ToWorker): void {
    if (this.#closed) return;
    switch (message.type) {
      case "hubs":
        this.#store.setHub({ ...this.#store.hub(), hubs: message.hubs });
        break;
      case "welcome":
        if (message.term < this.#store.hub().term) {
          this.#options.log?.("ignored a hub that is no longer the active one");
          this.#socket?.close();
          break;
        }
        this.#store.setHub({ term: message.term, hubs: message.hubs });
        this.#options.log?.("connected to the hub");
        this.#welcomed = true;
        this.#sendCondition();
        for (const event of this.#store.unconfirmed()) this.#send({ type: "event", ...event });
        break;
      case "start":
        this.#runner.start(message);
        break;
      case "message":
        void this.#runner.message(message.taskId, message.text, message.files, message.urgent);
        break;
      case "answer":
        this.#runner.answer(message);
        break;
      case "retry":
        this.#runner.retry(message.taskId);
        break;
      case "handover":
        this.#runner.handOver(message.taskId, message.model);
        break;
      case "reasoning":
        this.#runner.setReasoning(message.taskId, message.level);
        break;
      case "mode":
        this.#runner.setMode(message.taskId, message.mode);
        break;
      case "build":
        this.#runner.build(message.taskId, message.text ?? "");
        break;
      case "stop":
        this.#runner.stop(message.taskId);
        break;
      case "ack":
        this.#store.confirm(message.taskId, message.seq);
        break;
      case "survey":
        void this.#reply(message.id, async () => ({ type: "survey", id: message.id, ...(await this.#runner.survey(message.id)) }));
        break;
      case "clean":
        void this.#reply(message.id, async () => ({ type: "cleaned", id: message.id, ...(await this.#runner.clean(message.survey, message.picked)) }));
        break;
      case "discard":
        void this.#reply(message.id, async () => ({ type: "discarded", id: message.id, kept: await this.#runner.discard(message.tasks) }));
        break;
      case "pulls":
        void this.#reply(message.id, async () => ({ type: "pulls", id: message.id, states: await pullStates(message.urls, this.#options.gh) }));
        break;
      case "release":
        void this.#reply(message.id, async () => ({ type: "release", id: message.id, ...(await this.#release(message.project)) }));
        break;
      case "pull":
        void this.#reply(message.id, async () => ({ type: "pull", id: message.id, ...(await this.#pull(message.taskId, message.change)) }));
        break;
      case "usage":
        void this.#reportUsage(message.id);
        break;
    }
  }
}
