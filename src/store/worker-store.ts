import type { DatabaseSync } from "node:sqlite";
import type { ModelName } from "../agents/profiles.ts";
import { taskEvent, type FileLink, type Hello, type TaskEvent, type TaskMode, type TaskStart, type TaskState } from "../protocol.ts";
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
  /** Its sessions with models that handed it over, as JSON. They are only kept to delete them with the task. */
  earlier: string | null;
  /** The branch name asked for. `branch` is the one it got. */
  wanted: string;
  /** Replies to give the agent when the task next runs. */
  pending: string | null;
  /** What to review, as JSON. Null for ordinary work. */
  review: string | null;
  /** The pull request it opened, as JSON. */
  pr: string | null;
  /** What is known about its pull request on GitHub, as JSON, while its agent goes back to that by itself. */
  follow: string | null;
  /** The message that its plan's limit cut off, to give the agent again. */
  cut_off: string | null;
  /** When a waiting task goes on, in milliseconds. */
  resume_at: number | null;
  /** How often in a row it has waited for a limit. */
  waits: number;
  /** The model whose unfinished work this one takes over, until it has a session of its own. */
  handed_from: string | null;
  /** The commit its worktree was at when that was removed. */
  removed_at: string | null;
  /**
   * Whether it only plans for now, or has your go-ahead and is about to build. "replan" and "unplan"
   * mean that you switched the mode, and its session hasn't been told yet.
   */
  phase: "plan" | "build" | "replan" | "unplan" | null;
  /** The mode you switched to, which counts from its next run on. */
  next_mode: TaskMode | null;
  /** Whether it already did more than plan, so its worktree has been set up. */
  built: number;
  /** The latest plan, for a model that takes over. */
  planned: string | null;
  /** The earlier task it was asked to build on. */
  follows: string | null;
  /** The branch it really started on, if that wasn't in the base branch already. */
  stands_on: string | null;
  /** Its latest event. */
  seq: number;
}

export interface Following {
  /** Older comments don't count. */
  since: number;
  /** What its agent was already sent. */
  seen: string[];
  /** How often in a row it went back without a word from you. */
  tries: number;
  /** You know that it won't go back again. */
  told?: boolean;
  /** The branch that the pull request goes to. */
  base?: string;
}

export interface TaskSession {
  model: ModelName;
  session: string;
}

/** What you sent that waits for its files, or behind a message that does. */
export interface Arrival {
  id: number;
  taskId: string;
  text: string;
  files: FileLink[];
  urgent: boolean;
  /** Its files came with the task itself, which can't start without them. */
  first: boolean;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL, reasoning TEXT NOT NULL,
    state TEXT NOT NULL, branch TEXT, path TEXT, base TEXT, session_id TEXT, seq INTEGER NOT NULL DEFAULT 0,
    wanted TEXT NOT NULL, pending TEXT, place INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS outbox (
    task_id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY (task_id, seq)
  );
  CREATE TABLE IF NOT EXISTS arrivals (
    id INTEGER PRIMARY KEY, task_id TEXT NOT NULL, text TEXT NOT NULL, files TEXT NOT NULL, urgent INTEGER NOT NULL, first INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notes (name TEXT PRIMARY KEY, value TEXT NOT NULL);`;

/** The worker's own record of its tasks, and the events the hub has not confirmed yet. */
export class WorkerStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = openDatabase(path, SCHEMA, [
      ["tasks", "review", "TEXT"],
      ["tasks", "pr", "TEXT"],
      ["tasks", "cut_off", "TEXT"],
      ["tasks", "resume_at", "INTEGER"],
      ["tasks", "waits", "INTEGER NOT NULL DEFAULT 0"],
      ["tasks", "handed_from", "TEXT"],
      ["tasks", "removed_at", "TEXT"],
      ["tasks", "phase", "TEXT"],
      ["tasks", "planned", "TEXT"],
      ["tasks", "follows", "TEXT"],
      ["tasks", "stands_on", "TEXT"],
      ["tasks", "next_mode", "TEXT"],
      ["tasks", "built", "INTEGER NOT NULL DEFAULT 0"],
      ["tasks", "earlier", "TEXT"],
      ["tasks", "follow", "TEXT"],
    ]);
  }

  /** Adds a task at the end of the queue. */
  add(task: Pick<WorkerTask, "id" | "project" | "prompt" | "model" | "reasoning" | "wanted">, { review, plan, on }: Pick<TaskStart, "review" | "plan" | "on"> = {}): void {
    this.#db
      .prepare("INSERT INTO tasks (id, project, prompt, model, reasoning, wanted, review, phase, follows, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')")
      .run(task.id, task.project, task.prompt, task.model, task.reasoning, task.wanted, review ? JSON.stringify(review) : null, plan ? "plan" : null, on ?? null);
    this.enqueue(task.id);
  }

  /** Puts a task at the end of the queue, with a reply for its agent if there is one. */
  enqueue(id: string, reply?: string): void {
    if (reply) this.addPending(id, reply);
    this.#db
      .prepare("UPDATE tasks SET state = 'queued', place = (SELECT max(place) + 1 FROM tasks) WHERE id = ?")
      .run(id);
  }

  /** Puts a task at the front of the queue. */
  enqueueFirst(id: string, reply: string): void {
    this.addPending(id, reply);
    this.#db
      .prepare("UPDATE tasks SET state = 'queued', place = (SELECT min(place) - 1 FROM tasks) WHERE id = ?")
      .run(id);
  }

  addPending(id: string, reply: string): void {
    this.#db
      .prepare("UPDATE tasks SET pending = coalesce(pending || char(10, 10), '') || ? WHERE id = ?")
      .run(reply, id);
  }

  /** Saves it until its files are there, so that a restart doesn't lose it. */
  addArrival({ taskId, text, files, urgent, first }: Omit<Arrival, "id">): number {
    const sql = "INSERT INTO arrivals (task_id, text, files, urgent, first) VALUES (?, ?, ?, ?, ?)";
    return Number(this.#db.prepare(sql).run(taskId, text, JSON.stringify(files), Number(urgent), Number(first)).lastInsertRowid);
  }

  removeArrival(id: number): void {
    this.#db.prepare("DELETE FROM arrivals WHERE id = ?").run(id);
  }

  /** In the order you sent them. */
  arrivals(): Arrival[] {
    return this.#db
      .prepare("SELECT * FROM arrivals ORDER BY id")
      .all()
      .map(({ id, task_id, text, files, urgent, first }) => ({ id: Number(id), taskId: String(task_id), text: String(text), files: JSON.parse(String(files)) as FileLink[], urgent: !!urgent, first: !!first }));
  }

  clearPending(id: string): void {
    this.#db.prepare("UPDATE tasks SET pending = NULL WHERE id = ?").run(id);
  }

  get(id: string): WorkerTask | undefined {
    return this.#db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as WorkerTask | undefined;
  }

  all(): WorkerTask[] {
    return this.#db.prepare("SELECT * FROM tasks ORDER BY rowid").all() as unknown as WorkerTask[];
  }

  setRemovedAt(id: string, commit: string): void {
    this.#db.prepare("UPDATE tasks SET removed_at = ? WHERE id = ?").run(commit, id);
  }

  setPlan(id: string, plan: string): void {
    this.#db.prepare("UPDATE tasks SET planned = ? WHERE id = ?").run(plan, id);
  }

  approve(id: string): void {
    this.#db.prepare("UPDATE tasks SET phase = 'build', next_mode = NULL, cut_off = NULL WHERE id = ?").run(id);
  }

  /** What the hub is told on connecting. */
  report(): Hello["tasks"] {
    return this.#db
      .prepare("SELECT id, project, state, branch, seq, EXISTS (SELECT 1 FROM outbox WHERE task_id = id) AS unsent FROM tasks")
      .all()
      .map(({ id, project, state, branch, seq, unsent }) => ({
        id: String(id),
        project: String(project),
        state: state as TaskState,
        ...(branch ? { branch: String(branch) } : {}),
        seq: Number(seq),
        unsent: !!unsent,
      }));
  }

  /** The hub's term, and where else it may be found. */
  hub(): { term: number; hubs: string[] } {
    const row = this.#db.prepare("SELECT value FROM notes WHERE name = 'hub'").get();
    return row ? JSON.parse(String(row.value)) : { term: 0, hubs: [] };
  }

  setHub(hub: { term: number; hubs: string[] }): void {
    this.#db.prepare("INSERT OR REPLACE INTO notes (name, value) VALUES ('hub', ?)").run(JSON.stringify(hub));
  }

  inState(state: "queued" | "running" | "waiting"): WorkerTask[] {
    return this.#db
      .prepare("SELECT * FROM tasks WHERE state = ? ORDER BY place")
      .all(state) as unknown as WorkerTask[];
  }

  setState(id: string, state: TaskState): void {
    this.#db.prepare("UPDATE tasks SET state = ? WHERE id = ?").run(state, id);
  }

  wait(id: string, until: number): void {
    this.#db.prepare("UPDATE tasks SET state = 'waiting', resume_at = ?, waits = waits + 1 WHERE id = ?").run(until, id);
  }

  clearWaits(id: string): void {
    this.#db.prepare("UPDATE tasks SET waits = 0 WHERE id = ?").run(id);
  }

  setCutOff(id: string, message: string | null): void {
    this.#db.prepare("UPDATE tasks SET cut_off = ? WHERE id = ?").run(message, id);
  }

  setWorktree(id: string, tree: { branch: string | null; path: string; base: string | null }): void {
    this.#db
      .prepare("UPDATE tasks SET branch = ?, path = ?, base = ? WHERE id = ?")
      .run(tree.branch, tree.path, tree.base, id);
  }

  setStandsOn(id: string, branch: string): void {
    this.#db.prepare("UPDATE tasks SET stands_on = ? WHERE id = ?").run(branch, id);
  }

  setBase(id: string, base: string): void {
    this.#db.prepare("UPDATE tasks SET base = ? WHERE id = ?").run(base, id);
  }

  setReasoning(id: string, level: string): void {
    this.#db.prepare("UPDATE tasks SET reasoning = ? WHERE id = ?").run(level, id);
  }

  setNextMode(id: string, mode: TaskMode | null): void {
    this.#db.prepare("UPDATE tasks SET next_mode = ? WHERE id = ?").run(mode, id);
  }

  /** Applies a switch of the mode. Only for a run that starts, since a running one must keep its limits. */
  switchMode(id: string): void {
    this.#db
      .prepare(
        `UPDATE tasks SET next_mode = NULL,
          built = CASE WHEN next_mode = 'plan' AND phase IS NULL AND path IS NOT NULL THEN 1 ELSE built END,
          planned = CASE WHEN next_mode = 'plan' THEN NULL ELSE planned END,
          phase = CASE WHEN next_mode = 'plan' THEN iif(session_id IS NULL, 'plan', 'replan') ELSE iif(session_id IS NULL, NULL, 'unplan') END
        WHERE id = ? AND next_mode IS NOT NULL`,
      )
      .run(id);
  }

  /** Another model goes on, in a session of its own. */
  handOver(id: string, model: ModelName): void {
    const earlier = JSON.stringify(this.sessions(id));
    this.#db.prepare("UPDATE tasks SET handed_from = model, model = ?, session_id = NULL, earlier = ? WHERE id = ?").run(model, earlier, id);
  }

  /** Every session a task had, with the model it was for. */
  sessions(id: string): TaskSession[] {
    const task = this.get(id);
    if (!task) return [];
    const earlier = task.earlier ? (JSON.parse(task.earlier) as TaskSession[]) : [];
    return [...earlier, ...(task.session_id ? [{ model: task.model, session: task.session_id }] : [])];
  }

  /** Once the agent has deleted it. */
  forgetSession(id: string, session: string): void {
    const left = this.sessions(id).filter((each) => each.session !== session);
    this.#db.prepare("UPDATE tasks SET earlier = ?, session_id = NULL WHERE id = ?").run(JSON.stringify(left), id);
  }

  /** From now on the session knows what was cut off, handed over or approved. */
  setSession(id: string, sessionId: string): void {
    this.#db.prepare("UPDATE tasks SET session_id = ?, cut_off = NULL, handed_from = NULL, phase = CASE WHEN phase IN ('plan', 'replan') THEN 'plan' END WHERE id = ?").run(sessionId, id);
  }

  setPullRequest(id: string, pr: { url: string; body?: string | undefined }): void {
    this.#db.prepare("UPDATE tasks SET pr = ? WHERE id = ?").run(JSON.stringify(pr), id);
  }

  /** Finished tasks whose pull request is watched. */
  followed(): WorkerTask[] {
    return this.#db.prepare("SELECT * FROM tasks WHERE state = 'done' AND follow IS NOT NULL AND pr IS NOT NULL ORDER BY rowid").all() as unknown as WorkerTask[];
  }

  setFollowing(id: string, following: Following | null): void {
    this.#db.prepare("UPDATE tasks SET follow = ? WHERE id = ?").run(following && JSON.stringify(following), id);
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
