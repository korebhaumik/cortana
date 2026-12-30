import type { DatabaseSync } from "node:sqlite";
import type { Repeat } from "../hub/times.ts";
import type { TaskRequest } from "../hub/tools.ts";
import { openDatabase } from "./database.ts";

/** What happens when it is due. */
export type Work =
  | { kind: "reminder"; text: string }
  | { kind: "task"; start: TaskRequest };

export interface Schedule {
  id: string;
  title: string;
  work: Work;
  /** The first time, in the hub's local time. Repeats count from it. */
  first: string;
  repeat: Repeat | null;
  due: number;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, work TEXT NOT NULL, first TEXT NOT NULL, repeat TEXT, due INTEGER NOT NULL
  );`;

/** What Cortana does later. It is in the hub's database, so a hub that takes over has it too. */
export class ScheduleStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = openDatabase(path, SCHEMA);
  }

  add({ id, title, work, first, repeat, due }: Schedule): void {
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

  /** Moves it to its next time. */
  advance(id: string, due: number): void {
    this.#db.prepare("UPDATE schedules SET due = ? WHERE id = ?").run(due, id);
  }

  remove(id: string): boolean {
    return this.#db.prepare("DELETE FROM schedules WHERE id = ?").run(id).changes > 0;
  }

  close(): void {
    this.#db.close();
  }
}
