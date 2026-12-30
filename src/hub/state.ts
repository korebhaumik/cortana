import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { HubStore } from "../store/hub-store.ts";

export interface Copy {
  database: string;
  memory: string;
}

/** Notices changes to what the hub remembers, and copies it while it is in use. */
export class State {
  readonly #database: string;
  readonly #memory: string;
  readonly #db: DatabaseSync;

  constructor(database: string, memory: string) {
    this.#database = database;
    this.#memory = memory;
    this.#db = new DatabaseSync(database);
    this.#db.exec("PRAGMA busy_timeout = 3000;");
  }

  /** Differs whenever something was saved. */
  version(): string {
    const { data_version } = this.#db.prepare("PRAGMA data_version").get()!;
    const memory = existsSync(this.#memory) ? statSync(this.#memory).mtimeMs : 0;
    return `${data_version} ${memory}`;
  }

  take(): Copy {
    const file = `${this.#database}.${randomBytes(4).toString("hex")}.copy`;
    try {
      this.#db.prepare("VACUUM INTO ?").run(file);
      return { database: readFileSync(file).toString("base64"), memory: existsSync(this.#memory) ? readFileSync(this.#memory, "utf8") : "" };
    } finally {
      rmSync(file, { force: true });
    }
  }

  close(): void {
    this.#db.close();
  }
}

/** Puts another hub's copy in place of this one's. No hub may be running here. */
export function applyCopy(copy: Copy, database: string, memory: string, host: string): void {
  const next = `${database}.next`;
  writeFileSync(next, Buffer.from(copy.database, "base64"), { mode: 0o600 });
  new HubStore(next).close(); // Refuses a damaged copy.
  // If this Mac ran the hub on its own for a while, what it did then would be lost.
  if (existsSync(database) && rolesIn(database).ledBy === host) {
    copyFileSync(database, `${database}.before`);
    if (existsSync(memory)) copyFileSync(memory, `${memory}.before`);
  }
  for (const end of ["-wal", "-shm"]) {
    rmSync(`${database}${end}`, { force: true });
    rmSync(`${next}${end}`, { force: true });
  }
  renameSync(next, database);
  writeFileSync(`${memory}.next`, copy.memory, { mode: 0o600 });
  renameSync(`${memory}.next`, memory);
}

export interface Roles {
  term: number;
  ledBy: string | undefined;
  standbys: string[];
}

/** Reads who may run the hub, while none runs here. */
export function rolesIn(database: string): Roles {
  const store = new HubStore(database);
  try {
    return { term: store.term, ledBy: store.setting("led by"), standbys: store.standbys().map(({ name }) => name) };
  } finally {
    store.close(); // Also writes everything into the one file.
  }
}

/** The active hub no longer accepts this one, so it must not take over later either. */
export function forbid(database: string, host: string): void {
  const store = new HubStore(database);
  store.setStandby(host, false);
  store.close();
}
