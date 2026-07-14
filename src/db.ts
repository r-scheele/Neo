import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { readEnv } from "./env";

export type AppDatabase = DatabaseSync;

const MIGRATIONS_DIR = resolve(process.cwd(), "db/migrations");

export function openDatabase(databaseUrl: string = readEnv().DATABASE_URL ?? "file:./data/neo-dev.sqlite"): AppDatabase {
  const databasePath = databasePathFromUrl(databaseUrl);

  if (databasePath !== ":memory:") {
    mkdirSync(dirname(databasePath), { recursive: true });
  }

  const db = new DatabaseSync(databasePath);
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

export function runMigrations(db: AppDatabase, migrationsDir: string = MIGRATIONS_DIR): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);");

  for (const fileName of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()) {
    const applied = db.prepare("SELECT id FROM schema_migrations WHERE id = ?").get(fileName);

    if (applied) {
      continue;
    }

    const sql = readFileSync(join(migrationsDir, fileName), "utf8");
    db.exec("BEGIN;");

    try {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(fileName, new Date().toISOString());
      db.exec("COMMIT;");
    } catch (error) {
      db.exec("ROLLBACK;");
      throw error;
    }
  }
}

export function runInTransaction<T>(db: AppDatabase, action: () => T): T {
  const alreadyInTransaction = Boolean((db as { isTransaction?: boolean }).isTransaction);

  if (alreadyInTransaction) {
    return action();
  }

  db.exec("BEGIN;");

  try {
    const result = action();
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    db.exec("ROLLBACK;");
    throw error;
  }
}

export function databasePathFromUrl(databaseUrl: string): string {
  if (databaseUrl === ":memory:" || databaseUrl === "file::memory:") {
    return ":memory:";
  }

  if (!databaseUrl.startsWith("file:")) {
    throw new Error("Only SQLite file: DATABASE_URL values are supported locally.");
  }

  const databasePath = databaseUrl.slice("file:".length);

  if (!databasePath) {
    throw new Error("SQLite DATABASE_URL must include a file path.");
  }

  return resolve(process.cwd(), databasePath);
}
