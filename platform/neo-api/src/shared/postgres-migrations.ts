import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Pool, type PoolClient, type PoolConfig } from "pg";

import { applySqlMigration } from "./migration-sql";

type QueryResult = { rows: Array<Record<string, unknown>> };

export type PostgresMigrationClient = {
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
};

const MIGRATIONS_DIR = resolve(process.cwd(), "db/migrations");

export function isPostgresDatabaseUrl(databaseUrl: string | undefined): boolean {
  return Boolean(databaseUrl && /^postgres(?:ql)?:\/\//i.test(databaseUrl));
}

export async function runPostgresMigrations(databaseUrl: string, migrationsDir: string = MIGRATIONS_DIR): Promise<string[]> {
  if (!isPostgresDatabaseUrl(databaseUrl)) {
    throw new Error("POSTGRES_DATABASE_URL must be a postgres:// or postgresql:// URL.");
  }

  const pool = new Pool(postgresPoolConfig(databaseUrl));
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    return await runPostgresMigrationsWithClient(client, migrationsDir);
  } finally {
    client?.release();
    await pool.end();
  }
}

export async function runPostgresMigrationsWithClient(client: PostgresMigrationClient, migrationsDir: string = MIGRATIONS_DIR): Promise<string[]> {
  const appliedMigrations: string[] = [];

  const session = {
    execute: (sql: string, params?: unknown[]) => client.query(sql, params),
    queryOne: async (sql: string, params?: unknown[]) => (await client.query(sql, params)).rows[0],
  };
  const db = {
    ...session,
    async transaction(action: (tx: typeof session) => Promise<void>) {
      await client.query("BEGIN;");
      try {
        await action(session);
        await client.query("COMMIT;");
      } catch (error) {
        await client.query("ROLLBACK;");
        throw error;
      }
    },
    async withAdvisoryLock(key: string, action: () => Promise<void>) {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
      try { await action(); }
      finally { await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]); }
    },
  };
  await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);");

  for (const fileName of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()) {
    const applied = await client.query("SELECT id FROM schema_migrations WHERE id = $1", [fileName]);

    if (applied.rows.length > 0) {
      continue;
    }

    const ran = await applySqlMigration(db, fileName, readFileSync(join(migrationsDir, fileName), "utf8"), "postgres");
    if (ran) appliedMigrations.push(fileName);
  }

  return appliedMigrations;
}

function postgresPoolConfig(databaseUrl: string): PoolConfig {
  const url = new URL(databaseUrl);
  const sslMode = url.searchParams.get("sslmode");
  const ssl = sslMode && sslMode !== "disable" ? { rejectUnauthorized: sslMode === "verify-full" } : undefined;

  return ssl ? { connectionString: databaseUrl, ssl } : { connectionString: databaseUrl };
}
