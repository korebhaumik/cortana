import { WebSocket } from "ws";
import type { AgentCommand } from "../agents/commands.ts";
import type { WorkerConfig } from "../config.ts";
import { PROTOCOL, toWorker, type TaskEvent, type ToHub, type ToWorker } from "../protocol.ts";
import { WorkerStore } from "../store/worker-store.ts";
import { Runner } from "./runner.ts";

export interface WorkerOptions {
  config: WorkerConfig;
  hubUrl: string;
  key: string;
  agent: AgentCommand;
  database: string;
  worktrees: string;
  log?(line: string): void;
  retryMs?: number;
}

/** Keeps a connection to the hub. Tasks carry on without it, and their events are sent when it returns. */
export class Worker {
  readonly #options: WorkerOptions;
  readonly #store: WorkerStore;
  readonly #runner: Runner;
  #socket: WebSocket | undefined;
  #welcomed = false;
  #retry: NodeJS.Timeout | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(options: WorkerOptions) {
    this.#options = options;
    this.#store = new WorkerStore(options.database);
    this.#runner = new Runner({
      config: options.config,
      store: this.#store,
      agent: options.agent,
      worktrees: options.worktrees,
      emit: (taskId, event) => this.#emit(taskId, event),
    });
    this.#connect();
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#close());
  }

  async #close(): Promise<void> {
    await this.#runner.close();
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#socket?.close();
    this.#store.close();
  }

  #emit(taskId: string, event: TaskEvent): void {
    const seq = this.#store.addEvent(taskId, event);
    if (this.#welcomed) this.#send({ type: "event", taskId, seq, event });
  }

  #send(message: ToHub): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  #connect(): void {
    const { hubUrl, key, config, log, retryMs = 2000 } = this.#options;
    const socket = new WebSocket(hubUrl, { headers: { authorization: `Bearer ${key}` }, handshakeTimeout: 10_000 });
    this.#socket = socket;
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, 15_000);
    socket.on("pong", () => (alive = true));
    socket.on("open", () => {
      const { name, projects, maxTasks } = config;
      const taskIds = this.#store.ids();
      this.#send({ type: "hello", protocol: PROTOCOL, host: name, projects: Object.keys(projects), maxTasks, taskIds });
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
    socket.on("error", (error) => log?.(`hub connection: ${error.message}`));
    socket.on("close", () => {
      clearInterval(heartbeat);
      this.#welcomed = false;
      if (!this.#closed) this.#retry = setTimeout(() => this.#connect(), retryMs);
    });
  }

  #receive(message: ToWorker): void {
    if (this.#closed) return;
    switch (message.type) {
      case "welcome":
        this.#options.log?.("connected to the hub");
        this.#welcomed = true;
        for (const event of this.#store.unconfirmed()) this.#send({ type: "event", ...event });
        break;
      case "start":
        this.#runner.start(message);
        break;
      case "message":
        void this.#runner.message(message.taskId, message.text);
        break;
      case "stop":
        this.#runner.stop(message.taskId);
        break;
      case "ack":
        this.#store.confirm(message.taskId, message.seq);
        break;
    }
  }
}
