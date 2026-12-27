import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

import { runPostgresMigrationsWithClient } from "./postgres-migrations";

// Tests name an isolated schema. Replaying every migration into each one dominated the suite, so the
// first test migrates a template database and later tests copy it with CREATE DATABASE ... TEMPLATE.
const TEMPLATE_PREFIX = "neo_template_";
const CLONE_PREFIX = "neo_clone_";
const TEMPLATE_SCHEMA = "neo_template_schema";
const MAX_TEMPLATES = 6;
const ABANDONED_CLONE_AGE = "3 hours";

/** Prepares `schema`. `cloneUrl` is set when it lives in its own database instead of `databaseUrl`. */
export async function openTestSchema(
  databaseUrl: string, schema: string, migrationsDir?: string,
): Promise<{ cloneUrl?: string; copiedTemplate: boolean }> {
  const clone = CLONE_PREFIX + sha256(`${new URL(databaseUrl).pathname}:${schema}`);
  const cloneUrl = withDatabase(databaseUrl, clone);
  return await withClient(withDatabase(databaseUrl, "postgres"), async (admin) => {
    // Held until this client disconnects, so peers opening the same schema wait for a finished copy.
    await admin.query("SELECT pg_advisory_lock(hashtext($1))", [clone]);
    if (await databaseExists(admin, clone)) return { cloneUrl, copiedTemplate: false };
    const inBase = await withClient(databaseUrl, async (base) => {
      const found = await base.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
      if (!found.rowCount && !migrationsDir) await base.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      return Boolean(found.rowCount);
    });
    if (inBase || !migrationsDir) return { copiedTemplate: false };
    // The final name appears only once the copy is ready, so a killed process cannot leave a broken one.
    const copying = temporaryName();
    try {
      await cloneTemplate(admin, databaseUrl, copying, migrationsDir);
      await withClient(withDatabase(databaseUrl, copying), (client) => renameSchema(client, schema));
      await admin.query(`ALTER DATABASE "${copying}" RENAME TO "${clone}"`);
    } catch (error) {
      await dropDatabase(admin, copying);
      throw error;
    }
    return { cloneUrl, copiedTemplate: true };
  });
}

export async function dropTestClone(cloneUrl: string): Promise<void> {
  const clone = new URL(cloneUrl).pathname.slice(1);
  if (!clone.startsWith(CLONE_PREFIX)) throw new Error("Only cloned test databases can be dropped.");
  await withClient(withDatabase(cloneUrl, "postgres"), (admin) => dropDatabase(admin, clone));
}

async function cloneTemplate(admin: Client, databaseUrl: string, clone: string, migrationsDir: string): Promise<void> {
  // FILE_COPY is several times faster but syncs every file unless the server runs with fsync off.
  const { rows: [{ fsync }] } = await admin.query<{ fsync: string }>("SHOW fsync");
  const strategy = fsync === "off" ? "FILE_COPY" : "WAL_LOG";
  for (let attempt = 1; ; attempt += 1) {
    const template = await ensureTemplate(admin, databaseUrl, migrationsDir);
    try {
      await admin.query(`CREATE DATABASE "${clone}" TEMPLATE "${template}" STRATEGY ${strategy}`);
      return;
    } catch (error) {
      // Another checkout can evict the template between the lookup and the copy.
      if ((error as { code?: string }).code !== "3D000" || attempt === 3) throw error;
    }
  }
}

async function ensureTemplate(admin: Client, databaseUrl: string, migrationsDir: string): Promise<string> {
  const hash = createHash("sha256").update(readFileSync(new URL("./migration-sql.ts", import.meta.url)))
    .update(readFileSync(new URL("./postgres-migrations.ts", import.meta.url)));
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    hash.update(`${file}\0`).update(readFileSync(join(migrationsDir, file))).update("\0");
  }
  const template = TEMPLATE_PREFIX + hash.digest("hex").slice(0, 32);
  if (await databaseExists(admin, template)) return template;

  await admin.query("SELECT pg_advisory_lock(hashtext($1))", [TEMPLATE_PREFIX]);
  try {
    if (await databaseExists(admin, template)) return template;
    await removeStale(admin);
    // The final name appears only after every migration succeeded.
    const building = temporaryName();
    await admin.query(`CREATE DATABASE "${building}" TEMPLATE template0`);
    try {
      await withClient(withDatabase(databaseUrl, building), async (client) => {
        await client.query(`CREATE SCHEMA ${TEMPLATE_SCHEMA}`);
        await client.query(`SET search_path = ${TEMPLATE_SCHEMA}`);
        await runPostgresMigrationsWithClient(client, migrationsDir);
      });
      await admin.query(`ALTER DATABASE "${building}" WITH ALLOW_CONNECTIONS false`);
      await admin.query(`ALTER DATABASE "${building}" RENAME TO "${template}"`);
    } catch (error) {
      await dropDatabase(admin, building);
      throw error;
    }
    return template;
  } finally {
    await admin.query("SELECT pg_advisory_unlock(hashtext($1))", [TEMPLATE_PREFIX]);
  }
}

/** Bounds disk use: killed test runs leave copies behind, and each migration set has its own template. */
async function removeStale(admin: Client): Promise<void> {
  const { rows } = await admin.query<{ name: string }>(
    `WITH owned AS (
       SELECT oid, datname AS name, datname LIKE '${TEMPLATE_PREFIX.replaceAll("_", "\\_")}%' AS template,
              (pg_stat_file('base/' || oid || '/PG_VERSION', true)).modification AS created
         FROM pg_database WHERE datname ~ '^(${TEMPLATE_PREFIX}|${CLONE_PREFIX})'
     ), ranked AS (SELECT *, row_number() OVER (PARTITION BY template ORDER BY created DESC) AS position FROM owned)
     SELECT name FROM ranked
      WHERE CASE WHEN template THEN position >= ${MAX_TEMPLATES}
                 ELSE created < now() - interval '${ABANDONED_CLONE_AGE}'
                      AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datid = ranked.oid) END`,
  );
  for (const { name } of rows) await dropDatabase(admin, name);
}

async function renameSchema(client: Client, schema: string): Promise<void> {
  await client.query(`ALTER SCHEMA ${TEMPLATE_SCHEMA} RENAME TO "${schema}"`);
  // Functions pinned with SET search_path store the schema by name, so the rename does not reach them.
  const { rows } = await client.query<{ statement: string }>(
    `SELECT format('ALTER FUNCTION %s SET search_path TO %s', p.oid::regprocedure,
                   replace(substr(setting, length('search_path=') + 1), '${TEMPLATE_SCHEMA}', quote_ident($1))) AS statement
       FROM pg_proc p, unnest(p.proconfig) AS setting
      WHERE p.pronamespace = to_regnamespace(quote_ident($1)) AND setting LIKE 'search\\_path=%${TEMPLATE_SCHEMA}%'`,
    [schema],
  );
  if (rows.length) await client.query(rows.map((row) => row.statement).join(";\n"));
}

async function databaseExists(admin: Client, name: string): Promise<boolean> {
  return Boolean((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount);
}

async function dropDatabase(admin: Client, name: string): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}

async function withClient<T>(connectionString: string, action: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  await client.connect();
  try { return await action(client); }
  finally { await client.end(); }
}

function withDatabase(databaseUrl: string, database: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${database}`;
  return url.href;
}

function temporaryName(): string {
  return `${CLONE_PREFIX}new_${randomUUID().replaceAll("-", "")}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}
