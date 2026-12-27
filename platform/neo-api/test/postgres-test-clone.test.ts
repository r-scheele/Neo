import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import pg from "pg";

import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { runPostgresMigrationsWithClient } from "../src/shared/postgres-migrations";

const baseUrl = testPostgresDatabaseUrl();
const newSchema = () => `neo_test_${randomUUID().replaceAll("-", "")}`;

async function connect(connectionString: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
}

// Every definition a migration can create, with the schema's own name removed.
async function definitions(client: pg.Client, schema: string): Promise<string[]> {
  const { rows } = await client.query<{ definition: string }>(
    `WITH n AS (SELECT oid FROM pg_namespace WHERE nspname = $1)
     SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull || ' '
            || COALESCE(pg_get_expr(d.adbin, d.adrelid), '') AS definition
       FROM n JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'v') JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(p.oid) FROM n JOIN pg_constraint p ON p.connamespace = n.oid
     UNION ALL SELECT 'index ' || pg_get_indexdef(i.indexrelid) FROM n JOIN pg_class c ON c.relnamespace = n.oid JOIN pg_index i ON i.indexrelid = c.oid
     UNION ALL SELECT 'function ' || pg_get_functiondef(p.oid) FROM n JOIN pg_proc p ON p.pronamespace = n.oid
     UNION ALL SELECT 'trigger ' || pg_get_triggerdef(t.oid) FROM n JOIN pg_class c ON c.relnamespace = n.oid JOIN pg_trigger t ON t.tgrelid = c.oid AND NOT t.tgisinternal
     UNION ALL SELECT 'view ' || pg_get_viewdef(c.oid) FROM n JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind = 'v'`,
    [schema],
  );
  return rows.map((row) => row.definition.replaceAll(schema, "<schema>")).sort();
}

test("a cloned test schema matches a full migration replay and disappears on close", async () => {
  const schema = newSchema();
  const replayed = newSchema();
  const db = openDatabase(baseUrl, { schema });
  const base = await connect(baseUrl);
  let clone: pg.Client | undefined;
  let closed = false;
  try {
    await runMigrations(db);
    const cloneUrl = testPostgresDatabaseUrl(schema);
    assert.notEqual(cloneUrl, baseUrl);
    clone = await connect(cloneUrl);
    await clone.query(`SET search_path = ${schema}`);
    await base.query(`CREATE SCHEMA ${replayed}`);
    await base.query(`SET search_path = ${replayed}`);
    await runPostgresMigrationsWithClient(base);
    const [actual, expected] = [await definitions(clone, schema), await definitions(base, replayed)];
    assert.ok(expected.some((definition) => definition.includes("SET search_path TO '<schema>'")));
    assert.deepEqual(actual, expected);
    await clone.end();
    clone = undefined;
    closed = true;
    await db.close();
    const name = new URL(cloneUrl).pathname.slice(1);
    assert.equal((await base.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount, 0);
  } finally {
    await clone?.end();
    if (!closed) await db.close();
    await base.query(`DROP SCHEMA IF EXISTS ${replayed} CASCADE`);
    await base.end();
  }
});

test("connections that name the same test schema share one clone, even when they migrate together", async () => {
  const schema = newSchema();
  const first = openDatabase(baseUrl, { schema });
  const second = openDatabase(baseUrl, { schema, dropSchemaOnClose: false });
  const other = openDatabase(baseUrl, { schema: newSchema() });
  try {
    await Promise.all([runMigrations(first), runMigrations(second), runMigrations(other)]);
    await first.execute("CREATE TABLE clone_probe (id INTEGER)");
    await second.execute("INSERT INTO clone_probe VALUES (1)");
    assert.equal((await first.queryOne<{ count: number }>("SELECT count(*) AS count FROM clone_probe"))?.count, 1);
    assert.equal((await other.queryOne<{ probe: string | null }>("SELECT to_regclass('clone_probe')::text AS probe"))?.probe, null);
  } finally {
    await second.close();
    await first.close();
    await other.close();
  }
});

test("a later migration run on an existing clone still replays what it is missing", async () => {
  const schema = newSchema();
  const first = openDatabase(baseUrl, { schema });
  try {
    await runMigrations(first);
    await first.execute("DROP TABLE schema_migrations");
    const second = openDatabase(baseUrl, { schema, dropSchemaOnClose: false });
    try {
      await assert.rejects(runMigrations(second), /already exists/);
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
});

test("a named schema stays in the database the caller chose", async () => {
  const schema = "neo_named_schema_probe";
  const db = openDatabase(baseUrl, { schema });
  const base = await connect(baseUrl);
  try {
    await runMigrations(db);
    assert.equal(testPostgresDatabaseUrl(schema), baseUrl);
    assert.ok((await base.query(`SELECT 1 FROM ${schema}.schema_migrations LIMIT 1`)).rowCount);
  } finally {
    await base.end();
    await db.close();
  }
});

test("a schema that already has partial migrations is upgraded in place", async () => {
  const schema = newSchema();
  const directory = mkdtempSync(join(tmpdir(), "neo-partial-migrations-"));
  writeFileSync(join(directory, "000_marker.sql"), "CREATE TABLE upgrade_marker (id INTEGER);");
  const old = openDatabase(baseUrl, { schema, dropSchemaOnClose: false });
  const upgraded = openDatabase(baseUrl, { schema });
  try {
    await runMigrations(old, directory);
    await runMigrations(upgraded, resolve("db/migrations"));
    assert.equal(testPostgresDatabaseUrl(schema), baseUrl);
    assert.equal((await upgraded.queryOne<{ marker: string }>("SELECT to_regclass('upgrade_marker')::text AS marker"))?.marker, "upgrade_marker");
    assert.ok(await upgraded.queryOne("SELECT 1 FROM schema_migrations WHERE id = '001_identity_core.sql'"));
  } finally {
    await old.close();
    await upgraded.close();
    rmSync(directory, { recursive: true });
  }
});
