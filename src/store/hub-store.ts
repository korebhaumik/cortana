import type { DatabaseSync } from "node:sqlite";
import type { AnswerMessage, TaskState } from "../protocol.ts";
import { openDatabase } from "./database.ts";

/** `auto join` is the voice channel that Cortana follows you into, as JSON, or empty. */
type Setting = "term" | "main" | "led by" | "auto join" | "notebook" | "attention" | "channel posts" | "suggestions" | "habits";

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
  /** The channel its thread hangs from, if that isn't the main one. */
  channel_id: string | null;
  last_seq: number;
  created_at: number;
  /** You asked for a stop that the host has not confirmed. */
  stopping: number;
  kind: TaskKind;
  /** The task this one reviews. It then has no thread of its own and speaks in that task's. */
  review_of: string | null;
  /** The question its agent is waiting on. */
  question: string | null;
  /** The address of its draft pull request. */
  pr: string | null;
  /** What you did with it from here. Otherwise it is a draft, as far as the hub knows. */
  pr_state: "ready" | "merged" | null;
  /** Its thread is closed. */
  archived: number;
  /** What it was scheduled as, until you were told how it ended. */
  scheduled: string | null;
  /** When it goes on, in milliseconds, while it waits for a plan's limit. */
  resumes: number | null;
  /** Since when it waits for you, in milliseconds. */
  waits: number | null;
  /** You were reminded of that. */
  nudged: number;
  /** When it last ended by itself, in milliseconds. */
  ended: number | null;
  /** It only makes a plan for now, and changes nothing until you give the go-ahead. */
  planning: number;
  /** The task whose branch this one was started on. */
  builds_on: string | null;
  /** What it reported last, for work that follows. */
  report: string | null;
  commits: number;
  /** The task it builds on has commits that it lacks. */
  behind: number;
  /** What its thread is called. Missing for tasks from before this was kept. */
  title: string | null;
  /** When it last started to run, in milliseconds. */
  began: number | null;
  /** What its post adds to its state: the open question, or how it ended. Safe to show. */
  note: string | null;
}

export type TaskKind = "light" | "heavy" | "review";

/** A button that keeps working after a restart. It is used once, and only from the message it is on. */
export interface Action {
  id: string;
  label: string;
  kind: string;
  task_id: string;
  data: string;
}

/** Where a task speaks. */
export const threadOf = (task: Pick<HubTask, "thread_id">) => task.thread_id.split("#")[0]!;

export interface Host {
  name: string;
  key_hash: string;
  paused: number;
  /** It may run the hub. */
  standby: number;
  /** Where its hub listens. */
  address: string | null;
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
  );
  CREATE TABLE IF NOT EXISTS actions (
    id TEXT PRIMARY KEY, message_id TEXT NOT NULL, label TEXT NOT NULL, kind TEXT NOT NULL, task_id TEXT NOT NULL,
    data TEXT NOT NULL, text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS answers (question_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, message TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS discards (task_id TEXT PRIMARY KEY, host TEXT NOT NULL COLLATE NOCASE);
  CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS warnings (name TEXT PRIMARY KEY, at INTEGER NOT NULL);`;
const ADDED: [string, string, string][] = [
  ["tasks", "kind", "TEXT NOT NULL DEFAULT 'heavy'"],
  ["tasks", "review_of", "TEXT"],
  ["tasks", "question", "TEXT"],
  ["tasks", "pr", "TEXT"],
  ["tasks", "archived", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "scheduled", "TEXT"],
  ["tasks", "resumes", "INTEGER"],
  ["tasks", "waits", "INTEGER"],
  ["tasks", "nudged", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "ended", "INTEGER"],
  ["tasks", "planning", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "builds_on", "TEXT"],
  ["tasks", "report", "TEXT"],
  ["tasks", "commits", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "behind", "INTEGER NOT NULL DEFAULT 0"],
  ["tasks", "title", "TEXT"],
  ["tasks", "began", "INTEGER"],
  ["tasks", "note", "TEXT"],
  ["tasks", "channel_id", "TEXT"],
  ["tasks", "pr_state", "TEXT"],
  ["hosts", "standby", "INTEGER NOT NULL DEFAULT 0"],
  ["hosts", "address", "TEXT"],
];

export class HubStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = openDatabase(path, SCHEMA, ADDED);
  }

  add(task: Omit<HubTask, "state" | "branch" | "last_seq" | "created_at" | "stopping" | "question" | "pr" | "pr_state" | "archived" | "scheduled" | "resumes" | "waits" | "nudged" | "ended" | "planning" | "builds_on" | "report" | "commits" | "behind" | "began" | "note" | "channel_id"> & { channel_id?: string | undefined; scheduled?: string | undefined; planning?: boolean | undefined; builds_on?: string | undefined }): void {
    this.#db
      .prepare(
        `INSERT INTO tasks (id, project, host, prompt, model, reasoning, state, thread_id, status_id, created_at, kind, review_of, scheduled, planning, builds_on, title, channel_id)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(task.id, task.project, task.host, task.prompt, task.model, task.reasoning, task.thread_id, task.status_id, Date.now(), task.kind, task.review_of, task.scheduled ?? null, Number(!!task.planning), task.builds_on ?? null, task.title, task.channel_id ?? null);
  }

  get(id: string): HubTask | undefined {
    return this.#db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as HubTask | undefined;
  }

  byThread(threadId: string): HubTask | undefined {
    return this.#db.prepare("SELECT * FROM tasks WHERE thread_id = ?").get(threadId) as unknown as HubTask | undefined;
  }

  setPullRequest(id: string, url: string): void {
    this.#db.prepare("UPDATE tasks SET pr = ?, pr_state = CASE WHEN pr = ? THEN pr_state END WHERE id = ?").run(url, url, id);
  }

  setPullState(id: string, state: "ready" | "merged" | null): void {
    this.#db.prepare("UPDATE tasks SET pr_state = ? WHERE id = ?").run(state, id);
  }

  setPlanning(id: string, planning: boolean): void {
    this.#db.prepare("UPDATE tasks SET planning = ? WHERE id = ?").run(Number(planning), id);
  }

  setReport(id: string, report: string, commits: number): void {
    this.#db.prepare("UPDATE tasks SET report = ?, commits = ? WHERE id = ?").run(report, commits, id);
  }

  setBehind(id: string, behind: boolean): void {
    this.#db.prepare("UPDATE tasks SET behind = ? WHERE id = ?").run(Number(behind), id);
  }

  /** Tasks that were started on this one's branch. */
  builtOn(id: string): HubTask[] {
    return this.#db.prepare("SELECT * FROM tasks WHERE builds_on = ? ORDER BY created_at").all(id) as unknown as HubTask[];
  }

  setReported(id: string): void {
    this.#db.prepare("UPDATE tasks SET scheduled = NULL WHERE id = ?").run(id);
  }

  setArchived(id: string, archived: boolean): void {
    this.#db.prepare("UPDATE tasks SET archived = ? WHERE id = ?").run(Number(archived), id);
  }

  /** Tasks whose thread you archived. */
  archived(): HubTask[] {
    return this.#db.prepare("SELECT * FROM tasks WHERE archived = 1 AND review_of IS NULL ORDER BY created_at").all() as unknown as HubTask[];
  }

  /** Forgets a task and its reviews, once their thread is gone. Their Mac still has to delete what it has of them. */
  remove(id: string): void {
    const all = "(SELECT id FROM tasks WHERE id = ?1 OR review_of = ?1)";
    this.#db.prepare(`INSERT OR IGNORE INTO discards SELECT id, host FROM tasks WHERE id IN ${all} AND host COLLATE NOCASE IN (SELECT name FROM hosts)`).run(id);
    this.#db.prepare(`DELETE FROM actions WHERE task_id IN ${all}`).run(id);
    this.#db.prepare(`DELETE FROM answers WHERE task_id IN ${all}`).run(id);
    this.#db.prepare("DELETE FROM tasks WHERE id = ?1 OR review_of = ?1").run(id);
  }

  /** Deleted tasks whose sessions and worktrees a host still has to delete. */
  discards(host: string): string[] {
    return this.#db.prepare("SELECT task_id FROM discards WHERE host = ? ORDER BY rowid").all(host).map((row) => String(row.task_id));
  }

  discarded(ids: string[]): void {
    for (const id of ids) this.#db.prepare("DELETE FROM discards WHERE task_id = ?").run(id);
  }

  /** Tasks with a thread of their own that is still open. */
  withOpenThread(): HubTask[] {
    return this.#db.prepare("SELECT * FROM tasks WHERE archived = 0 AND review_of IS NULL ORDER BY created_at").all() as unknown as HubTask[];
  }

  setNote(id: string, note: string | null): void {
    this.#db.prepare("UPDATE tasks SET note = ? WHERE id = ?").run(note, id);
  }

  setQuestion(id: string, question: string | null, note: string | null = null): void {
    this.#db
      .prepare(
        `UPDATE tasks SET question = ?1, note = ?4, nudged = CASE WHEN ?1 IS NULL THEN nudged ELSE 0 END,
           waits = CASE WHEN ?1 IS NOT NULL THEN ?2 WHEN state IN ('queued', 'running', 'waiting') THEN NULL ELSE waits END WHERE id = ?3`,
      )
      .run(question, Date.now(), id, note);
  }

  /** From now on it waits for you. */
  setWaitsForYou(id: string): void {
    this.#db.prepare("UPDATE tasks SET waits = ?, nudged = 0 WHERE id = ?").run(Date.now(), id);
  }

  /** You dealt with it, unless it went on and waits again since then. */
  stopWaiting(id: string, since: number): void {
    this.#db.prepare("UPDATE tasks SET waits = NULL WHERE id = ? AND waits = ?").run(id, since);
  }

  setNudged(id: string): void {
    this.#db.prepare("UPDATE tasks SET nudged = 1 WHERE id = ?").run(id);
  }

  /** Tasks that ended since then and didn't go on. Reviews belong to the task they are about. */
  endedSince(time: number): HubTask[] {
    return this.#db.prepare("SELECT * FROM tasks WHERE ended >= ? AND review_of IS NULL ORDER BY ended").all(time) as unknown as HubTask[];
  }

  /** What waits for you, the longest first. A review speaks through the task it is about, except for its questions. */
  waitingOnYou(): HubTask[] {
    return this.#db
      .prepare(
        `SELECT * FROM tasks AS task WHERE waits IS NOT NULL AND archived = 0 AND (review_of IS NULL OR question IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM tasks WHERE review_of = task.id AND state IN ('queued', 'running', 'waiting'))
         ORDER BY waits, rowid`,
      )
      .all() as unknown as HubTask[];
  }

  /** Keeps an answer until the host confirms it, in case the link is down. */
  addAnswer(answer: AnswerMessage): void {
    this.#db.prepare("INSERT OR REPLACE INTO answers (question_id, task_id, message) VALUES (?, ?, ?)").run(answer.questionId, answer.taskId, JSON.stringify(answer));
  }

  answersFor(taskId: string): AnswerMessage[] {
    return this.#db.prepare("SELECT message FROM answers WHERE task_id = ?").all(taskId).map((row) => JSON.parse(String(row.message)));
  }

  removeAnswer(questionId: string): void {
    this.#db.prepare("DELETE FROM answers WHERE question_id = ?").run(questionId);
  }

  /** Unfinished reviews of a task. */
  reviewsOf(id: string): HubTask[] {
    return this.active().filter((task) => task.review_of === id);
  }

  /** Finished reviews of a task, the latest first. */
  finishedReviewsOf(id: string): HubTask[] {
    return this.#db.prepare("SELECT * FROM tasks WHERE review_of = ? AND state = 'done' ORDER BY rowid DESC").all(id) as unknown as HubTask[];
  }

  addActions(messageId: string, text: string, actions: Action[]): void {
    const add = this.#db.prepare("INSERT INTO actions (id, message_id, label, kind, task_id, data, text) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const { id, label, kind, task_id, data } of actions) add.run(id, messageId, label, kind, task_id, data, text);
  }

  /** The button, if it is still open and really on that message. */
  action(id: string, messageId: string): (Action & { text: string }) | undefined {
    return this.#db.prepare("SELECT * FROM actions WHERE id = ? AND message_id = ?").get(id, messageId) as unknown as
      | (Action & { text: string })
      | undefined;
  }

  /** Every open button on a message. */
  actionsOn(messageId: string): Action[] {
    return this.#db.prepare("SELECT id, label, kind, task_id, data FROM actions WHERE message_id = ? ORDER BY rowid").all(messageId) as unknown as Action[];
  }

  /** Closes a message's buttons. False if they already were, so that two quick presses count once. */
  closeActions(messageId: string): boolean {
    return this.#db.prepare("DELETE FROM actions WHERE message_id = ?").run(messageId).changes > 0;
  }

  /** Whether a task has an open button of this kind. */
  offers(taskId: string, kind: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM actions WHERE task_id = ? AND kind = ?").get(taskId, kind);
  }

  /** Messages with open buttons about a task. */
  openMessages(taskId: string): { message_id: string; text: string }[] {
    return this.#db.prepare("SELECT DISTINCT message_id, text FROM actions WHERE task_id = ?").all(taskId) as unknown as {
      message_id: string;
      text: string;
    }[];
  }

  active(host?: string): HubTask[] {
    return this.#db
      .prepare("SELECT * FROM tasks WHERE state IN ('queued', 'running', 'waiting') AND host = coalesce(?, host) ORDER BY created_at")
      .all(host ?? null) as unknown as HubTask[];
  }

  /** How many tasks take up a place on this host. A waiting one leaves its place to others. */
  places(host: string): number {
    return this.active(host).filter((task) => task.state !== "waiting").length;
  }

  recent(limit: number): HubTask[] {
    return this.#db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as unknown as HubTask[];
  }

  /** The latest tasks that aren't active any more. */
  ended(limit: number): HubTask[] {
    return this.#db
      .prepare("SELECT * FROM tasks WHERE state NOT IN ('queued', 'running', 'waiting') ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as unknown as HubTask[];
  }

  /** One that ended waits for you, unless you stopped it yourself. */
  setState(id: string, state: TaskState, branch?: string): void {
    const waits = state === "done" || state === "failed" || state === "interrupted" ? Date.now() : null;
    this.#db.prepare("UPDATE tasks SET state = ?1, branch = coalesce(?2, branch), waits = ?3, ended = ?3, nudged = 0, note = NULL, began = CASE WHEN ?1 = 'running' AND state <> 'running' THEN ?5 ELSE began END WHERE id = ?4").run(state, branch ?? null, waits, id, Date.now());
  }

  /** Waits until then, in milliseconds. */
  setWaiting(id: string, until: number): void {
    this.#db.prepare("UPDATE tasks SET state = 'waiting', resumes = ?, waits = NULL, ended = NULL, note = NULL WHERE id = ?").run(until, id);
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

  /** Every host that may run the hub, the active one included. */
  standbys(): Host[] {
    return this.hosts().filter(({ standby }) => standby);
  }

  setStandby(name: string, standby: boolean): void {
    this.#db.prepare("UPDATE hosts SET standby = ? WHERE name = ?").run(Number(standby), name);
  }

  setAddress(name: string, address: string): void {
    this.#db.prepare("UPDATE hosts SET address = ? WHERE name = ? AND address IS NOT ?").run(address, name, address);
  }

  setting(name: Setting): string | undefined {
    const row = this.#db.prepare("SELECT value FROM settings WHERE name = ?").get(name);
    return row && String(row.value);
  }

  set(name: Setting, value: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)").run(name, value);
  }

  /** Goes up each time another hub takes over. */
  get term(): number {
    return Number(this.setting("term") ?? 0);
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
    this.#db.prepare("DELETE FROM discards WHERE host = ?").run(name);
    this.#db.prepare("DELETE FROM hosts WHERE name = ?").run(name);
  }

  setSettings(id: string, model: string, reasoning: string): void {
    this.#db.prepare("UPDATE tasks SET model = ?, reasoning = ? WHERE id = ?").run(model, reasoning, id);
  }

  setStopping(id: string, stopping: boolean): void {
    this.#db.prepare("UPDATE tasks SET stopping = ? WHERE id = ?").run(Number(stopping), id);
  }

  /** Whether to give a warning now, which is at most once in that time. */
  warnNow(name: string, everyMs: number, now = Date.now()): boolean {
    const add = "INSERT INTO warnings (name, at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at WHERE at <= ?";
    return this.#db.prepare(add).run(name, now, now - everyMs).changes > 0;
  }

  /** Catches up with a host whose events went to another hub. */
  catchUp(id: string, state: TaskState, seq: number, branch?: string): void {
    this.setState(id, state, branch);
    this.#db.prepare("UPDATE tasks SET last_seq = ?, stopping = 0, question = NULL, resumes = NULL WHERE id = ?").run(seq, id);
  }

  /** False when this event was already handled, which happens when a worker resends after a dropped link. */
  isNew(id: string, seq: number): boolean {
    return this.#db.prepare("UPDATE tasks SET last_seq = ? WHERE id = ? AND last_seq < ?").run(seq, id, seq).changes > 0;
  }

  close(): void {
    this.#db.close();
  }
}
