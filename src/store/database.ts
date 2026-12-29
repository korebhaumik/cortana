import { DatabaseSync } from "node:sqlite";

/** `added` lists columns that came after a table's first version, as [table, column, definition]. */
export function openDatabase(path: string, schema: string, added: [string, string, string][] = []): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;");
  db.exec(schema);
  for (const [table, column, definition] of added) {
    const known = db.prepare(`PRAGMA table_info(${table})`).all().some(({ name }) => name === column);
    if (!known) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
  return db;
}
