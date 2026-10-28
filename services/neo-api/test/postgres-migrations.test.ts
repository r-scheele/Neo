import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { isPostgresDatabaseUrl, runPostgresMigrationsWithClient, type PostgresMigrationClient } from "../src/shared/postgres-migrations";

test("detects Postgres database URLs", () => {
  assert.equal(isPostgresDatabaseUrl("postgres://neo:secret@localhost:5432/neo"), true);
  assert.equal(isPostgresDatabaseUrl("postgresql://neo:secret@localhost:5432/neo"), true);
  assert.equal(isPostgresDatabaseUrl("file:./data/neo.sqlite"), false);
  assert.equal(isPostgresDatabaseUrl(undefined), false);
});

test("runs unapplied Postgres migrations in filename order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-pg-migrations-"));
  const client = new FakePostgresClient(["002_skip.sql"]);

  try {
    writeFileSync(join(dir, "002_skip.sql"), "CREATE TABLE skipped (id TEXT PRIMARY KEY);");
    writeFileSync(join(dir, "001_first.sql"), "CREATE TABLE first (id TEXT PRIMARY KEY);");
    writeFileSync(join(dir, "003_second.sql"), "CREATE TABLE second (id TEXT PRIMARY KEY);");

    const applied = await runPostgresMigrationsWithClient(client, dir);

    assert.deepEqual(applied, ["001_first.sql", "003_second.sql"]);
    assert.deepEqual(
      client.queries.filter((query) => query.sql.startsWith("CREATE TABLE ") && query.sql !== "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);").map((query) => query.sql),
      ["CREATE TABLE first (id TEXT PRIMARY KEY);", "CREATE TABLE second (id TEXT PRIMARY KEY);"],
    );
    assert.deepEqual(client.insertedMigrationIds, ["001_first.sql", "003_second.sql"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rolls back a failed Postgres migration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-pg-migrations-"));
  const client = new FakePostgresClient();

  try {
    writeFileSync(join(dir, "001_broken.sql"), "CREATE TABLE broken (id TEXT PRIMARY KEY);");
    client.failOnSql = "CREATE TABLE broken";

    await assert.rejects(() => runPostgresMigrationsWithClient(client, dir), /boom/);
    assert.deepEqual(
      client.queries.map((query) => query.sql),
      [
        "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);",
        "SELECT id FROM schema_migrations WHERE id = $1",
        "BEGIN;",
        "CREATE TABLE broken (id TEXT PRIMARY KEY);",
        "ROLLBACK;",
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

class FakePostgresClient implements PostgresMigrationClient {
  readonly insertedMigrationIds: string[] = [];
  readonly queries: Array<{ params?: unknown[]; sql: string }> = [];
  failOnSql?: string;
  private readonly alreadyApplied: Set<string>;

  constructor(alreadyApplied: Iterable<string> = []) {
    this.alreadyApplied = new Set(alreadyApplied);
  }

  async query(sql: string, params?: unknown[]) {
    this.queries.push({ sql, params });

    if (this.failOnSql && sql.includes(this.failOnSql)) {
      throw new Error("boom");
    }

    if (sql.startsWith("SELECT id FROM schema_migrations")) {
      const id = String(params?.[0] ?? "");
      return { rows: this.alreadyApplied.has(id) ? [{ id }] : [] };
    }

    if (sql.startsWith("INSERT INTO schema_migrations")) {
      this.insertedMigrationIds.push(String(params?.[0] ?? ""));
    }

    return { rows: [] };
  }
}
