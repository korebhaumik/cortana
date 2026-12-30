import { WebSocket } from "ws";
import { fromStandby, PROTOCOL, toStandby, type ToStandby } from "../protocol.ts";
import type { Copy, State } from "./state.ts";

interface Standby {
  socket: WebSocket;
  address?: string;
  sent: number;
  applied: number;
  since: number;
}

/** The active hub's side: keeps the other hubs' copies up to date. */
export class Standbys {
  readonly #state: State;
  readonly #connected = new Map<string, Standby>();
  readonly #onAddress: (host: string, address: string) => void;
  readonly #timer: NodeJS.Timeout;
  #version = "";
  #number = 0;
  #copy: Copy | undefined;

  constructor(state: State, everyMs: number, onAddress: (host: string, address: string) => void) {
    this.#state = state;
    this.#onAddress = onAddress;
    this.#timer = setInterval(() => this.send(), everyMs);
  }

  connected(host: string, socket: WebSocket): void {
    this.#connected.get(host)?.socket.terminate();
    const standby: Standby = { socket, sent: 0, applied: 0, since: Date.now() };
    this.#connected.set(host, standby);
    socket.on("error", () => {});
    socket.on("close", () => this.#connected.get(host) === standby && this.#connected.delete(host));
    socket.on("message", (data) => {
      const message = fromStandby.safeParse(JSON.parse(data.toString())).data;
      if (!message) return;
      if (message.type === "applied") return void (standby.applied = Math.max(standby.applied, message.number));
      if (message.protocol !== PROTOCOL) return socket.close(4001, "The active hub runs a different version of Cortana. Update both.");
      standby.address = message.address;
      this.#onAddress(host, message.address);
      this.send();
    });
  }

  /** Sends what has changed to everyone who doesn't have it. */
  send(): void {
    const waiting = [...this.#connected.values()].filter(({ address }) => address);
    if (!waiting.length) return;
    const version = this.#state.version();
    if (version !== this.#version || !this.#copy) {
      this.#version = version;
      this.#copy = this.#state.take();
      this.#number++;
    }
    for (const standby of waiting) {
      if (standby.sent === this.#number || standby.socket.readyState !== WebSocket.OPEN) continue;
      standby.sent = this.#number;
      standby.socket.send(JSON.stringify({ type: "copy", number: this.#number, ...this.#copy } satisfies ToStandby));
    }
  }

  isConnected = (host: string) => !!this.#connected.get(host)?.address;
  /** Whether it has a complete copy. It may be a moment behind. */
  isReady = (host: string, forMs = 0) => {
    const standby = this.#connected.get(host);
    return !!standby?.applied && Date.now() - standby.since >= forMs;
  };

  /** Sends the final state and waits until the host has it. */
  async finish(host: string, ms = 10_000): Promise<boolean> {
    this.send();
    for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
      const standby = this.#connected.get(host);
      if (!standby) return false;
      if (standby.applied === this.#number) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  }

  drop(host: string): void {
    this.#connected.get(host)?.socket.terminate();
  }

  close(): void {
    clearInterval(this.#timer);
    for (const { socket } of this.#connected.values()) socket.terminate();
  }
}

export interface FollowOptions {
  url: string;
  key: string;
  address: string;
  apply(copy: Copy): void;
  onClose(reason: "refused" | "lost", detail: string): void;
}

/** A standby hub's side: receives copies from the active one. Returns a way to stop. */
export function follow({ url, key, address, apply, onClose }: FollowOptions): () => void {
  const socket = new WebSocket(`${url}/standby`, { headers: { authorization: `Bearer ${key}` }, handshakeTimeout: 10_000, maxPayload: 256 * 1024 * 1024 });
  let stopped = false;
  let problem = "";
  // The active hub pings. Silence means that it is gone.
  let silence: NodeJS.Timeout | undefined;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(() => socket.terminate(), 45_000);
  };
  socket.on("open", () => {
    heard();
    socket.send(JSON.stringify({ type: "follow", protocol: PROTOCOL, address }));
  });
  socket.on("ping", heard);
  socket.on("message", (data) => {
    if (stopped) return;
    heard();
    try {
      const { number, database, memory } = toStandby.parse(JSON.parse(data.toString()));
      apply({ database, memory });
      socket.send(JSON.stringify({ type: "applied", number }));
    } catch (error) {
      problem = `couldn't use its copy: ${error instanceof Error ? error.message : "unknown error"}`;
      socket.terminate();
    }
  });
  socket.on("error", (error) => (problem = error.message));
  socket.on("close", (_code, reason) => {
    clearTimeout(silence);
    if (!stopped) onClose(/\b40[13]\b/.test(problem) ? "refused" : "lost", reason.toString() || problem);
  });
  return () => {
    stopped = true;
    socket.terminate();
  };
}
