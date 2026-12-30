import type { DatabaseSync } from "node:sqlite";
import type { TaskState } from "../protocol.ts";
import { openDatabase } from "./database.ts";

export interface HubTask {
  id: string;
  project: string;
  host: string;
  prompt: string;
  model: string;
  reasoning: string;
  state: TaskState;
  branch: string | null;
  thread_id: string;
  status_id: string;
  last_seq: number;
  created_at: number;
  /** You asked for a stop that the host has not confirmed. */
  stopping: number;
}

export interface Host {
  name: string;
  key_hash: string;
  paused: number;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS hosts (name TEXT PRIMARY KEY COLLATE NOCASE, key_hash TEXT NOT NULL UNIQUE,
    paused INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS usual_hosts (project TEXT PRIMARY KEY, host TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, host TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL,
    reasoning TEXT NOT NULL, state TEXT NOT NULL, branch TEXT, thread_id TEXT NOT NULL UNIQUE, status_id TEXT NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
    stopping INTEGER NOT NULL DEFAULT 0
  );`;

export class HubStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = openDatabase(path, SCHEMA);
  }

  add(task: Omit<HubTask, "state" | "branch" | "last_seq" | "created_at" | "stopping">): void {
    this.#db
      .prepare(
        `INSERT INTO tasks (id, project, host, prompt, model, reasoning, state, thread_id, status_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(task.id, task.project, task.host, task.prompt, task.model, task.reasoning, task.thread_id, task.status_id, Date.now());
  }

  get(id: string): HubTask | undefined {
    return this.#db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as HubTask | undefined;
  }

  byThread(threadId: string): HubTask | undefined {
    return this.#db.prepare("SELECT * FROM tasks WHERE thread_id = ?").get(threadId) as unknown as HubTask | undefined;
  }

  active(host?: string): HubTask[] {
    return this.#db
      .prepare("SELECT * FROM tasks WHERE state IN ('queued', 'running') AND host = coalesce(?, host) ORDER BY created_at")
      .all(host ?? null) as unknown as HubTask[];
  }

  recent(limit: number): HubTask[] {
    return this.#db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as unknown as HubTask[];
  }

  setState(id: string, state: TaskState, branch?: string): void {
    this.#db.prepare("UPDATE tasks SET state = ?, branch = coalesce(?, branch) WHERE id = ?").run(state, branch ?? null, id);
  }

  hosts(): Host[] {
    return this.#db.prepare("SELECT * FROM hosts ORDER BY rowid").all() as unknown as Host[];
  }

  /** Ignores case. */
  host(name: string): Host | undefined {
    return this.#db.prepare("SELECT * FROM hosts WHERE name = ?").get(name) as unknown as Host | undefined;
  }

  /** The host's name. Only a hash is kept, so a copy of this database can't be used to connect. */
  hostFor(keyHash: string): string | undefined {
    const row = this.#db.prepare("SELECT name FROM hosts WHERE key_hash = ?").get(keyHash);
    return row && String(row.name);
  }

  /** Adds a host. One that joins again under a new name replaces its old entry. */
  addHost(name: string, keyHash: string): void {
    this.#db.prepare("DELETE FROM hosts WHERE key_hash = ?").run(keyHash);
    this.#db.prepare("INSERT INTO hosts (name, key_hash) VALUES (?, ?)").run(name, keyHash);
  }

  setPaused(name: string, paused: boolean): void {
    this.#db.prepare("UPDATE hosts SET paused = ? WHERE name = ?").run(Number(paused), name);
  }

  usualHost(project: string): string | undefined {
    const row = this.#db.prepare("SELECT host FROM usual_hosts WHERE project = ?").get(project);
    return row && String(row.host);
  }

  setUsualHost(project: string, host: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO usual_hosts (project, host) VALUES (?, ?)").run(project, host);
  }

  removeHost(name: string): void {
    this.#db.prepare("DELETE FROM usual_hosts WHERE host = ? COLLATE NOCASE").run(name);
    this.#db.prepare("DELETE FROM hosts WHERE name = ?").run(name);
  }

  setSettings(id: string, model: string, reasoning: string): void {
    this.#db.prepare("UPDATE tasks SET model = ?, reasoning = ? WHERE id = ?").run(model, reasoning, id);
  }

  setStopping(id: string, stopping: boolean): void {
    this.#db.prepare("UPDATE tasks SET stopping = ? WHERE id = ?").run(Number(stopping), id);
  }

  /** False when this event was already handled, which happens when a worker resends after a dropped link. */
  isNew(id: string, seq: number): boolean {
    return this.#db.prepare("UPDATE tasks SET last_seq = ? WHERE id = ? AND last_seq < ?").run(seq, id, seq).changes > 0;
  }

  close(): void {
    this.#db.close();
  }
}
