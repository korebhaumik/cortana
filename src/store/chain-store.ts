import type { DatabaseSync } from "node:sqlite";
import type { TaskRequest, ToolInput } from "../hub/tools.ts";
import { openDatabase } from "./database.ts";
import type { Asked, PostTo } from "./schedule-store.ts";

/** What starts once the work before it is done. */
export type NextWork = Asked & (
  | { kind: "task"; start: TaskRequest }
  | { kind: "research"; prompt: string; model: ToolInput<"research">["model"]; postTo: PostTo }
  /** Wakes Cortana, which then does what you asked for. */
  | { kind: "follow_up"; text: string }
);

export interface Link {
  /** The ID it will have once it starts, so that more work can wait for it already. */
  id: string;
  /** The task or research it waits for. */
  after: string;
  title: string;
  work: NextWork;
}

/** What research found, for work that builds on it. */
export interface Finding {
  id: string;
  title: string;
  text: string;
}

const KEPT_FINDINGS = 20;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS chain (id TEXT PRIMARY KEY, after TEXT NOT NULL, title TEXT NOT NULL, work TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS findings (id TEXT PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL);`;

/** Work that waits for other work. It is in the hub's database, so a hub that takes over has it too. */
export class ChainStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = openDatabase(path, SCHEMA);
  }

  add({ id, after, title, work }: Link): void {
    this.#db.prepare("INSERT INTO chain (id, after, title, work) VALUES (?, ?, ?, ?)").run(id, after, title, JSON.stringify(work));
  }

  /** In the order they were asked for. */
  all(): Link[] {
    const rows = this.#db.prepare("SELECT * FROM chain ORDER BY rowid").all() as unknown as (Omit<Link, "work"> & { work: string })[];
    return rows.map((row) => ({ ...row, work: JSON.parse(row.work) as NextWork }));
  }

  remove(id: string): void {
    this.#db.prepare("DELETE FROM chain WHERE id = ?").run(id);
  }

  /** Keeps the latest few. */
  addFinding({ id, title, text }: Finding): void {
    this.#db.prepare("INSERT OR REPLACE INTO findings (id, title, text) VALUES (?, ?, ?)").run(id, title, text);
    this.#db.prepare("DELETE FROM findings WHERE rowid NOT IN (SELECT rowid FROM findings ORDER BY rowid DESC LIMIT ?)").run(KEPT_FINDINGS);
  }

  finding(id: string): Finding | undefined {
    return this.#db.prepare("SELECT * FROM findings WHERE id = ?").get(id) as unknown as Finding | undefined;
  }

  findings(): Omit<Finding, "text">[] {
    return this.#db.prepare("SELECT id, title FROM findings ORDER BY rowid DESC").all() as unknown as Omit<Finding, "text">[];
  }

  close(): void {
    this.#db.close();
  }
}
