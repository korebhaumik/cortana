import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./database.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS notes (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, speaker TEXT NOT NULL, text TEXT NOT NULL);`;
const KEPT = 20;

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

  note(name: "summary" | "model" | "reasoning"): string | undefined {
    const row = this.#db.prepare("SELECT value FROM notes WHERE name = ?").get(name);
    return row && String(row.value);
  }

  setNote(name: "summary" | "model" | "reasoning", value: string): void {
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

  close(): void {
    this.#db.close();
  }
}
