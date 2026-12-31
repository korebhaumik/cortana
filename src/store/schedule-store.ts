import type { DatabaseSync } from "node:sqlite";
import type { Repeat } from "../hub/times.ts";
import type { TaskRequest, ToolInput } from "../hub/tools.ts";
import { openDatabase } from "./database.ts";

/** The channel you asked for it in, if that isn't the main one. Its thread or result goes there. */
export interface Asked {
  channelId?: string | undefined;
}

/** Where findings go: the channel you asked in, or the alerts channel with or without a ping. */
export type PostTo = "here" | "alerts" | "ping";

/** What happens when it is due. */
export type Work = Asked & (
  | { kind: "reminder"; text: string }
  | { kind: "research"; prompt: string; model: ToolInput<"research">["model"]; onlyIfNew: boolean; postTo?: PostTo }
  | { kind: "task"; start: TaskRequest }
  | { kind: "brief"; postTo: PostTo }
);

export interface Schedule {
  id: string;
  title: string;
  work: Work;
  /** The first time, in the hub's local time. Repeats count from it. */
  first: string;
  repeat: Repeat | null;
  due: number;
  /** Findings or a brief that are not posted yet. */
  result: string | null;
  /** The findings posted before, so that the next run can tell what is new. For a brief, when the last one was. */
  last: string | null;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, work TEXT NOT NULL, first TEXT NOT NULL, repeat TEXT, due INTEGER NOT NULL
  );`;
const ADDED: [string, string, string][] = [
  ["schedules", "result", "TEXT"],
  ["schedules", "last", "TEXT"],
];

/** What Cortana does later. It is in the hub's database, so a hub that takes over has it too. */
export class ScheduleStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = openDatabase(path, SCHEMA, ADDED);
  }

  add({ id, title, work, first, repeat, due }: Omit<Schedule, "result" | "last">): void {
    this.#db.prepare("INSERT INTO schedules (id, title, work, first, repeat, due) VALUES (?, ?, ?, ?, ?, ?)").run(id, title, JSON.stringify(work), first, repeat, due);
  }

  get(id: string): Schedule | undefined {
    return this.all().find((schedule) => schedule.id === id);
  }

  /** The next one first. */
  all(): Schedule[] {
    const rows = this.#db.prepare("SELECT * FROM schedules ORDER BY due, rowid").all() as unknown as (Omit<Schedule, "work"> & { work: string })[];
    return rows.map((row) => ({ ...row, work: JSON.parse(row.work) as Work }));
  }

  setResult(id: string, result: string): void {
    this.#db.prepare("UPDATE schedules SET result = ? WHERE id = ?").run(result, id);
  }

  /** Moves it to its next time. */
  advance(id: string, due: number, last: string | null): void {
    this.#db.prepare("UPDATE schedules SET due = ?, last = ?, result = NULL WHERE id = ?").run(due, last, id);
  }

  remove(id: string): boolean {
    return this.#db.prepare("DELETE FROM schedules WHERE id = ?").run(id).changes > 0;
  }

  close(): void {
    this.#db.close();
  }
}
