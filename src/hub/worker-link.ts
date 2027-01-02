import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import {
  joinRequest,
  PROTOCOL,
  toHub,
  type AgentUsage,
  type PullAnswer,
  type PullChange,
  type PullState,
  type ReleaseAnswer,
  type Cleaned,
  type Condition,
  type Discarded,
  type Hello,
  type JoinReply,
  type JoinRequest,
  type Picked,
  type Survey,
  type TaskEvent,
  type ToHub,
  type ToWorker,
} from "../protocol.ts";

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export interface WorkerLinkOptions {
  port: number;
  /** The Tailscale address, looked up again until there is one. This Mac's own worker uses loopback. */
  address?(): string | undefined;
  /** Which host a key belongs to. A worker can't choose its own identity. */
  hostFor(keyHash: string): string | undefined;
  /** Whether to accept a join attempt at all. */
  joinOpen(): boolean;
  /** The reply says whether it was delivered. */
  onJoin(request: JoinRequest, reply: (reply: JoinReply) => boolean): void;
  onHello(host: string, hello: Hello): void;
  /** After the welcome, when the host accepts orders. */
  onReady(host: string): void;
  onLost(host: string): void;
  onCondition?(host: string, condition: Condition): void;
  /** False if it can't be handled now. The host then keeps it and sends it to the next hub. */
  onEvent(host: string, taskId: string, seq: number, event: TaskEvent): boolean;
  /** Goes out with every welcome. */
  about(): { term: number; hubs: string[] };
  /** Another hub that wants to stand by. */
  onStandby?(host: string, socket: WebSocket): void;
  mayStandBy?(host: string): boolean;
  log?(line: string): void;
  heartbeatMs?: number;
  /** How long a host may take to look up its usage. */
  usageMs?: number;
}

/** An answer to a request, by its ID. */
type Reply = Extract<ToHub, { id: string }>;

interface Connected {
  socket: WebSocket;
  hello: Hello;
  condition?: Condition;
}

/** The hub's end of the worker connections. Never listens on an address the internet can reach. */
export class WorkerLink {
  readonly #options: WorkerLinkOptions;
  readonly #servers: Server[] = [];
  readonly #open = new Set<Socket>();
  #closing = false;
  #pausing = false;
  readonly #sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  readonly #joins = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  readonly #workers = new Map<string, Connected>();
  /** Requests that a host hasn't answered yet. */
  readonly #asked = new Map<string, { socket: WebSocket; answer(reply?: Reply): void }>();
  #looking: NodeJS.Timeout | undefined;

  constructor(options: WorkerLinkOptions) {
    this.#options = options;
  }

  async start(): Promise<void> {
    await this.#listen("127.0.0.1", this.#options.port);
    await this.#listenToOthers();
  }

  get port(): number {
    return (this.#servers[0]!.address() as AddressInfo).port;
  }

  workers(): string[] {
    return [...this.#workers.keys()];
  }

  hello(host: string): Hello | undefined {
    return this.#workers.get(host)?.hello;
  }

  /** Undefined until the host has reported it. */
  condition(host: string): Condition | undefined {
    return this.#workers.get(host)?.condition;
  }

  /** False when the host is not connected. */
  send(host: string, message: ToWorker): boolean {
    const socket = this.#workers.get(host)?.socket;
    if (!socket || socket.readyState !== socket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  /** How much of its agents' plans a host has used. Undefined if it doesn't say, as one with an older Cortana. */
  async usage(host: string): Promise<AgentUsage[] | undefined> {
    const reply = await this.#ask(host, { type: "usage", id: randomUUID() }, this.#options.usageMs ?? 40_000);
    return reply?.type === "usage" ? reply.agents : undefined;
  }

  /** What finished tasks left on a host. Its ID is needed to remove any of that. */
  async survey(host: string): Promise<(Survey & { id: string }) | undefined> {
    const reply = await this.#ask(host, { type: "survey", id: randomUUID() }, 3 * 60_000); // Sizes of large folders take a while.
    return reply?.type === "survey" ? reply : undefined;
  }

  async clean(host: string, survey: string, picked: Picked): Promise<Cleaned | undefined> {
    const reply = await this.#ask(host, { type: "clean", id: randomUUID(), survey, picked }, 15 * 60_000);
    return reply?.type === "cleaned" ? reply : undefined;
  }

  /** Deletes the sessions and worktrees of tasks. Without an answer, it has to be asked again. */
  async discard(host: string, tasks: string[]): Promise<Discarded | undefined> {
    const reply = await this.#ask(host, { type: "discard", id: randomUUID(), tasks }, 10 * 60_000);
    return reply?.type === "discarded" ? reply.kept : undefined;
  }

  /** What became of pull requests. Those it couldn't look up are missing. */
  async pulls(host: string, urls: string[]): Promise<PullState[] | undefined> {
    const reply = await this.#ask(host, { type: "pulls", id: randomUUID(), urls }, 20_000);
    return reply?.type === "pulls" ? reply.states : undefined;
  }

  /** The latest release of a project. Undefined if GitHub didn't answer. */
  async release(host: string, project: string): Promise<ReleaseAnswer | undefined> {
    const reply = await this.#ask(host, { type: "release", id: randomUUID(), project }, 20_000);
    return reply?.type === "release" && !reply.unsure ? reply : undefined;
  }

  /** Looks at a task's pull request, or changes it. Without an answer to a change, it may still have happened. */
  async pull(host: string, taskId: string, change?: PullChange): Promise<PullAnswer | undefined> {
    const reply = await this.#ask(host, { type: "pull", id: randomUUID(), taskId, ...(change && { change }) }, change ? 3 * 60_000 : 50_000);
    return reply?.type === "pull" ? reply : undefined;
  }

  /** Undefined if the host isn't there, drops off or takes too long. */
  #ask(host: string, message: Extract<ToWorker, { id: string }>, ms: number): Promise<Reply | undefined> {
    const socket = this.#workers.get(host)?.socket;
    const { id } = message;
    if (!socket || !this.send(host, message)) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const answer = (reply?: Reply) => {
        clearTimeout(timer);
        this.#asked.delete(id);
        resolve(reply);
      };
      const timer = setTimeout(answer, ms);
      this.#asked.set(id, { socket, answer });
    });
  }

  /** Cuts a host off at once. */
  drop(host: string): void {
    this.#workers.get(host)?.socket.terminate();
    this.#workers.delete(host);
  }

  /** Lets go of the workers, so they look for the next hub. Hubs that stand by stay connected. */
  pause(): void {
    this.#pausing = true;
    for (const { socket } of this.#workers.values()) socket.terminate();
  }

  async close(): Promise<void> {
    clearInterval(this.#looking);
    this.#closing = true;
    for (const socket of this.#open) socket.destroy();
    await Promise.all(this.#servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }

  async #listen(address: string, port: number): Promise<void> {
    const server = createServer((_, response) => response.writeHead(404).end());
    server.on("connection", (socket) => {
      // One that arrives while closing would keep the server from ever finishing.
      if (this.#closing) return socket.destroy();
      this.#open.add(socket);
      socket.once("close", () => this.#open.delete(socket));
    });
    server.on("upgrade", (request, socket, head) => this.#upgrade(request, socket, head));
    // Connections to an earlier hub can keep the port busy for a moment after it has closed.
    for (let n = 1; ; n++) {
      try {
        server.listen(port, address);
        await once(server, "listening");
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== "EADDRINUSE" || n === 20 || this.#closing) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    this.#servers.push(server);
  }

  /** Tailscale may start after the hub does. */
  async #listenToOthers(): Promise<void> {
    const attempt = async () => {
      const address = this.#options.address?.();
      if (!address) return false;
      if (address === "127.0.0.1") return true; // Already listening there.
      try {
        await this.#listen(address, this.port);
        this.#options.log?.(`other hosts can connect to ${address}:${this.port}`);
        return true;
      } catch (error) {
        this.#options.log?.(`could not listen on Tailscale: ${error instanceof Error ? error.message : "unknown error"}`);
        return false;
      }
    };
    if (!this.#options.address || (await attempt())) return;
    this.#options.log?.("Tailscale is off, so only this Mac can connect for now");
    this.#looking = setInterval(async () => {
      if (await attempt()) clearInterval(this.#looking);
    }, 15_000);
  }

  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.on("error", () => {});
    if (request.url === "/join") {
      if (!this.#options.joinOpen()) return void refuse("403 Forbidden");
      return this.#joins.handleUpgrade(request, socket, head, (ws) => this.#join(ws));
    }
    const key = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    const keyHash = key && hashKey(key);
    const host = keyHash && this.#options.hostFor(keyHash);
    if (!host) return void refuse("401 Unauthorized");
    if (request.url === "/standby") {
      if (this.#pausing) return void refuse("503 Service Unavailable");
      if (!this.#options.mayStandBy?.(host)) return void refuse("403 Forbidden");
      return this.#sockets.handleUpgrade(request, socket, head, (ws) => {
        this.#keepAlive(ws);
        this.#options.onStandby?.(host, ws);
      });
    }
    if (this.#pausing) return void refuse("503 Service Unavailable");
    this.#sockets.handleUpgrade(request, socket, head, (ws) => {
      // The host may have been removed while the connection was opening.
      if (this.#options.hostFor(keyHash) === host) this.#connected(ws, host);
      else ws.terminate();
    });
  }

  #join(socket: WebSocket): void {
    socket.on("error", () => {});
    const silent = setTimeout(() => socket.terminate(), 10_000);
    const reply = (message: JoinReply) => {
      if (socket.readyState !== socket.OPEN) return false;
      socket.send(JSON.stringify(message));
      socket.close();
      return true;
    };
    socket.once("message", (data) => {
      clearTimeout(silent);
      let request;
      try {
        request = joinRequest.parse(JSON.parse(data.toString()));
      } catch {
        return void reply({ type: "refused", reason: "The hub didn't understand that. Update Cortana on both Macs." });
      }
      this.#keepAlive(socket);
      this.#options.onJoin(request, reply);
    });
  }

  #connected(socket: WebSocket, host: string): void {
    const { log, onHello, onReady, onLost, onEvent } = this.#options;
    this.#keepAlive(socket);
    const current = () => this.#workers.get(host)?.socket === socket;
    socket.on("error", (error) => log?.(`${host}: ${error.message}`));
    socket.on("message", (data) => {
      let message;
      try {
        message = toHub.parse(JSON.parse(data.toString()));
      } catch {
        return log?.(`ignored a message from ${host} that this version does not understand`);
      }
      if (message.type === "hello") {
        if (message.protocol !== PROTOCOL) {
          log?.(`${host} runs a different version of Cortana; update both`);
          return socket.close(4001, "This hub runs a different version of Cortana. Update both.");
        }
        this.#workers.get(host)?.socket.terminate();
        this.#workers.set(host, { socket, hello: message });
        log?.(`${host} connected`);
        onHello(host, message);
        this.send(host, { type: "welcome", ...this.#options.about() });
        onReady(host);
      } else if (!current()) {
        return; // An older connection, or one that never introduced itself.
      } else if (message.type === "condition") {
        this.#workers.get(host)!.condition = message;
        this.#options.onCondition?.(host, message);
      } else if (message.type === "projects") {
        this.#workers.get(host)!.hello.projects = message.projects;
      } else if (message.type !== "event") {
        const asked = this.#asked.get(message.id);
        if (asked?.socket === socket) asked.answer(message);
      } else {
        if (onEvent(host, message.taskId, message.seq, message.event)) this.send(host, { type: "ack", taskId: message.taskId, seq: message.seq });
      }
    });
    socket.on("close", () => {
      for (const asked of [...this.#asked.values()]) if (asked.socket === socket) asked.answer();
      if (!current()) return;
      this.#workers.delete(host);
      log?.(`${host} disconnected`);
      onLost(host);
    });
  }

  /** Notices a Mac that went to sleep, which never says goodbye. */
  #keepAlive(socket: WebSocket): void {
    let alive = true;
    const timer = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, this.#options.heartbeatMs ?? 15_000);
    socket.on("pong", () => (alive = true));
    socket.on("close", () => clearInterval(timer));
  }
}
