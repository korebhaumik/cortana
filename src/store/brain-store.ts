import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./database.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS notes (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, speaker TEXT NOT NULL, text TEXT NOT NULL);`;
const KEPT = 20;
/** How much of each message a new session is given. */
export const MAX_SAID = 1000;

type Note = "summary" | "summarised" | "model" | "reasoning";

export interface Said {
  speaker: "User" | "Cortana";
  text: string;
}

/** What a new Cortana session needs to pick up where the last one stopped. */
export class BrainStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    this.#db = openDatabase(path, SCHEMA);
  }

  note(name: Note): string | undefined {
    const row = this.#db.prepare("SELECT value FROM notes WHERE name = ?").get(name);
    return row && String(row.value);
  }

  setNote(name: Note, value: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO notes (name, value) VALUES (?, ?)").run(name, value);
  }

  /** Keeps only the latest messages. */
  addMessage({ speaker, text }: Said): void {
    this.#db.prepare("INSERT INTO chat (speaker, text) VALUES (?, ?)").run(speaker, text);
    this.#db.prepare("DELETE FROM chat WHERE id NOT IN (SELECT id FROM chat ORDER BY id DESC LIMIT ?)").run(KEPT);
  }

  messages(): Said[] {
    return this.#db.prepare("SELECT speaker, text FROM chat ORDER BY id").all() as unknown as Said[];
  }

  /** Saves what was said so far in short. */
  setSummary(text: string): void {
    this.setNote("summary", text);
    this.setNote("summarised", String(this.#db.prepare("SELECT max(id) AS last FROM chat").get()?.last ?? 0));
  }

  /** Whether the kept messages hold, in full, everything said since the last summary. */
  holdsAll(): boolean {
    const upTo = Number(this.note("summarised") ?? 0);
    const kept = this.#db.prepare("SELECT id, length(text) AS size FROM chat ORDER BY id").all() as unknown as { id: number; size: number }[];
    return (!kept.length || kept[0]!.id <= upTo + 1) && kept.every(({ id, size }) => id <= upTo || size <= MAX_SAID);
  }

  close(): void {
    this.#db.close();
  }
}
