import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { PROTOCOL, toHub, type AgentReport, type Hello, type TaskEvent, type ToWorker } from "../protocol.ts";

export interface WorkerLinkOptions {
  port: number;
  key: string;
  onHello(hello: Hello): void;
  onEvent(host: string, taskId: string, seq: number, event: TaskEvent): void;
  log?(line: string): void;
}

/** The hub's end of the worker connection. Listens on this Mac only until several hosts are supported. */
export class WorkerLink {
  readonly #server: WebSocketServer;
  readonly #workers = new Map<string, { socket: WebSocket; hello: Hello; agents?: AgentReport }>();

  private constructor(server: WebSocketServer) {
    this.#server = server;
  }

  static async listen({ port, key, onHello, onEvent, log }: WorkerLinkOptions): Promise<WorkerLink> {
    const expected = Buffer.from(`Bearer ${key}`);
    const server = new WebSocketServer({
      host: "127.0.0.1",
      port,
      maxPayload: 16 * 1024 * 1024,
      verifyClient: ({ req }: { req: { headers: { authorization?: string } } }) => {
        const given = Buffer.from(req.headers.authorization ?? "");
        return given.length === expected.length && timingSafeEqual(given, expected);
      },
    });
    const link = new WorkerLink(server);
    server.on("connection", (socket) => {
      let host: string | undefined;
      socket.on("error", (error) => log?.(`worker connection: ${error.message}`));
      socket.on("message", (data) => {
        let message;
        try {
          message = toHub.parse(JSON.parse(data.toString()));
        } catch {
          return log?.("ignored a message from a worker that this version does not understand");
        }
        if (message.type === "hello") {
          if (message.protocol !== PROTOCOL) {
            log?.(`worker ${message.host} runs a different version of Cortana; update both`);
            return socket.close();
          }
          host = message.host;
          link.#workers.get(host)?.socket.terminate();
          link.#workers.set(host, { socket, hello: message });
          log?.(`worker ${host} connected`);
          onHello(message);
          link.send(host, { type: "welcome" });
        } else if (message.type === "agents") {
          const worker = host && link.#workers.get(host);
          if (worker && worker.socket === socket) worker.agents = message.agents;
        } else if (host) {
          onEvent(host, message.taskId, message.seq, message.event);
          link.send(host, { type: "ack", taskId: message.taskId, seq: message.seq });
        }
      });
      socket.on("close", () => {
        if (host && link.#workers.get(host)?.socket === socket) {
          link.#workers.delete(host);
          log?.(`worker ${host} disconnected`);
        }
      });
    });
    await once(server, "listening");
    return link;
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  workers(): Hello[] {
    return [...this.#workers.values()].map((worker) => worker.hello);
  }

  /** Undefined until the host has finished checking. */
  agents(host: string): AgentReport | undefined {
    return this.#workers.get(host)?.agents;
  }

  /** False when the host is not connected. */
  send(host: string, message: ToWorker): boolean {
    const socket = this.#workers.get(host)?.socket;
    if (!socket || socket.readyState !== socket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  async close(): Promise<void> {
    for (const { socket } of this.#workers.values()) socket.terminate();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}
