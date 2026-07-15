import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Pool, type PoolClient, type PoolConfig } from "pg";

import { migrationSqlForDialect } from "./migration-sql";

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

  await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);");

  for (const fileName of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()) {
    const applied = await client.query("SELECT id FROM schema_migrations WHERE id = $1", [fileName]);

    if (applied.rows.length > 0) {
      continue;
    }

    await client.query("BEGIN;");

    try {
      await client.query(migrationSqlForDialect(readFileSync(join(migrationsDir, fileName), "utf8"), "postgres"));
      await client.query("INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)", [fileName, new Date().toISOString()]);
      await client.query("COMMIT;");
      appliedMigrations.push(fileName);
    } catch (error) {
      await client.query("ROLLBACK;");
      throw error;
    }
  }

  return appliedMigrations;
}

function postgresPoolConfig(databaseUrl: string): PoolConfig {
  const url = new URL(databaseUrl);
  const sslMode = url.searchParams.get("sslmode");
  const ssl = sslMode && sslMode !== "disable" ? { rejectUnauthorized: sslMode === "verify-full" } : undefined;

  return ssl ? { connectionString: databaseUrl, ssl } : { connectionString: databaseUrl };
}
