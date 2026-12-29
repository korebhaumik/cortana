import type { DatabaseSync } from "node:sqlite";
import type { ModelName } from "../agents/profiles.ts";
import { taskEvent, type TaskEvent, type TaskState } from "../protocol.ts";
import { openDatabase } from "./database.ts";

export interface WorkerTask {
  id: string;
  project: string;
  prompt: string;
  model: ModelName;
  reasoning: string;
  state: TaskState;
  branch: string | null;
  path: string | null;
  base: string | null;
  session_id: string | null;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL, reasoning TEXT NOT NULL,
    state TEXT NOT NULL, branch TEXT, path TEXT, base TEXT, session_id TEXT, seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS outbox (
    task_id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY (task_id, seq)
  );`;

/** The worker's own record of its tasks, and the events the hub has not confirmed yet. */
export class WorkerStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = openDatabase(path, SCHEMA);
  }

  add(task: Pick<WorkerTask, "id" | "project" | "prompt" | "model" | "reasoning">): void {
    this.#db
      .prepare("INSERT INTO tasks (id, project, prompt, model, reasoning, state) VALUES (?, ?, ?, ?, ?, 'queued')")
      .run(task.id, task.project, task.prompt, task.model, task.reasoning);
  }

  get(id: string): WorkerTask | undefined {
    return this.#db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as WorkerTask | undefined;
  }

  ids(): string[] {
    return this.#db.prepare("SELECT id FROM tasks").all().map((row) => String(row.id));
  }

  unfinished(): WorkerTask[] {
    return this.#db
      .prepare("SELECT * FROM tasks WHERE state IN ('queued', 'running')")
      .all() as unknown as WorkerTask[];
  }

  setState(id: string, state: TaskState): void {
    this.#db.prepare("UPDATE tasks SET state = ? WHERE id = ?").run(state, id);
  }

  setWorktree(id: string, tree: { branch: string; path: string; base: string }): void {
    this.#db
      .prepare("UPDATE tasks SET branch = ?, path = ?, base = ? WHERE id = ?")
      .run(tree.branch, tree.path, tree.base, id);
  }

  setSession(id: string, sessionId: string): void {
    this.#db.prepare("UPDATE tasks SET session_id = ? WHERE id = ?").run(sessionId, id);
  }

  addEvent(taskId: string, event: TaskEvent): number {
    const row = this.#db.prepare("UPDATE tasks SET seq = seq + 1 WHERE id = ? RETURNING seq").get(taskId);
    const seq = Number(row?.seq);
    this.#db
      .prepare("INSERT INTO outbox (task_id, seq, event) VALUES (?, ?, ?)")
      .run(taskId, seq, JSON.stringify(event));
    return seq;
  }

  confirm(taskId: string, seq: number): void {
    this.#db.prepare("DELETE FROM outbox WHERE task_id = ? AND seq <= ?").run(taskId, seq);
  }

  unconfirmed(): { taskId: string; seq: number; event: TaskEvent }[] {
    return this.#db
      .prepare("SELECT task_id, seq, event FROM outbox ORDER BY rowid")
      .all()
      .map((row) => ({
        taskId: String(row.task_id),
        seq: Number(row.seq),
        event: taskEvent.parse(JSON.parse(String(row.event))),
      }));
  }

  close(): void {
    this.#db.close();
  }
}
