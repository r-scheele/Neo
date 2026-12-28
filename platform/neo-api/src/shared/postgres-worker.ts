import { createHash, randomUUID } from "node:crypto";
import { parentPort } from "node:worker_threads";
import { Pool, types, type PoolClient } from "pg";

types.setTypeParser(20, (value) => Number(value));

type Request = {
  operation: "init" | "adopt" | "query" | "begin" | "commit" | "rollback" | "lock" | "unlock" | "close";
  databaseUrl?: string;
  schema?: string;
  sql?: string;
  params?: unknown[];
  transactionId?: string;
  key?: string;
  lockId?: string;
  dropSchemaOnClose?: boolean;
  tryLock?: boolean;
  requestId: string;
};

let pool: Pool | undefined;
// A lock taken outside a transaction keeps its connection until its work ends, also while that work waits for storage or
// a provider. The database work inside runs on that same connection. Its own pool keeps such work from stopping the rest.
let lockPool: Pool | undefined;
let databaseUrl: string | undefined;
let testSchema: string | undefined;
let dropSchemaOnClose = false;
// Set when this test schema lives in its own copy of the migrated template database.
let clone: string | undefined;

/** The test runner migrates this schema once, in a database that tests then copy. */
export const TEMPLATE_SCHEMA = "neo_template";
const template = () => process.env.NEO_TEST_POSTGRES_TEMPLATE;
// Named from the schema alone, so a script started by a test finds the copy without any extra setting.
const cloneName = (schema: string) => `neo_test_copy_${createHash("md5").update(schema).digest("hex")}`;
const transactions = new Map<string, { client: PoolClient; owned: boolean }>();
const locks = new Map<string, { client: PoolClient; key: string; owned: boolean; transactional: boolean }>();

parentPort?.on("message", (request: Request) => { void handle(request); });

async function handle(request: Request): Promise<void> {
  try {
    const result = await execute(request);
    parentPort?.postMessage({ ok: true, ...result, requestId: request.requestId });
  } catch (error) {
    const typed = error as Error & { code?: string };
    parentPort?.postMessage({ ok: false, error: { name: typed.name, message: typed.message, code: typed.code }, requestId: request.requestId });
  }
}

async function execute(request: Request): Promise<Record<string, unknown>> {
  if (request.operation === "init") {
    databaseUrl = required(request.databaseUrl, "Postgres database URL");
    testSchema = request.schema;
    dropSchemaOnClose = request.dropSchemaOnClose ?? false;
    if (testSchema) {
      assertIdentifier(testSchema);
      await administer(databaseUrl, async (admin) => {
        // A second connection to a copied schema, or a restart, has to find the same copy.
        const name = cloneName(testSchema!);
        const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
        if (rowCount) { clone = name; return; }
        await admin.query(`CREATE SCHEMA IF NOT EXISTS "${testSchema}"`);
      });
    }
    pool = await connect();
    return { database: currentUrl() };
  }
  if (request.operation === "adopt") {
    const source = template();
    if (!source || !testSchema || clone) return { database: currentUrl(), adopted: Boolean(clone) };
    // Only a schema nothing has been written to can be swapped for the copy.
    const used = await requiredPool().query("SELECT 1 FROM pg_class WHERE relnamespace = to_regnamespace($1) UNION ALL SELECT 1 FROM pg_proc WHERE pronamespace = to_regnamespace($1) LIMIT 1", [testSchema]);
    if (used.rowCount) return { database: currentUrl(), adopted: false };
    assertIdentifier(source);
    const name = cloneName(testSchema);
    await requiredPool().query(`DROP SCHEMA "${testSchema}"`);
    await Promise.all([requiredPool().end(), lockPool?.end()]);
    await administer(required(databaseUrl, "Postgres database URL"), async (admin) => {
      await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${source}"`);
      // The runner drops what is left of its own copies, and only its own.
      await admin.query(`COMMENT ON DATABASE "${name}" IS '${source}'`);
    });
    clone = name;
    pool = await connect();
    await pool.query(`ALTER SCHEMA "${TEMPLATE_SCHEMA}" RENAME TO "${testSchema}"`);
    // Migrations pin some functions to their schema by name, which the rename does not follow.
    await pool.query(`DO $$
      DECLARE routine record;
      BEGIN
        FOR routine IN
          SELECT p.oid::regprocedure AS signature, substr(setting, length('search_path=') + 1) AS path
          FROM pg_proc p, unnest(p.proconfig) AS setting
          WHERE p.pronamespace = '${testSchema}'::regnamespace AND setting LIKE 'search_path=%'
        LOOP
          EXECUTE format('ALTER FUNCTION %s SET search_path = %s', routine.signature, replace(routine.path, '${TEMPLATE_SCHEMA}', '${testSchema}'));
        END LOOP;
      END $$`);
    return { database: currentUrl(), adopted: true };
  }
  const activePool = requiredPool();
  if (request.operation === "query") {
    const client = request.transactionId ? transactions.get(request.transactionId)?.client : request.lockId ? locks.get(request.lockId)?.client : undefined;
    if ((request.transactionId || request.lockId) && !client) throw new Error("Postgres query connection is not active.");
    const result = await (client ?? activePool).query(required(request.sql, "SQL"), request.params ?? []);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  }
  if (request.operation === "begin") {
    const held = request.lockId ? locks.get(request.lockId) : undefined;
    if (request.lockId && !held) throw new Error("Postgres advisory lock is not active.");
    const client = held?.client ?? await activePool.connect();
    const transactionId = randomUUID();
    try { await client.query("BEGIN"); transactions.set(transactionId, { client, owned: !held }); return { transactionId }; }
    catch (error) { if (!held) client.release(); throw error; }
  }
  if (request.operation === "commit" || request.operation === "rollback") {
    const id = required(request.transactionId, "Transaction id");
    const transaction = transactions.get(id);
    if (!transaction) throw new Error("Postgres transaction is not active.");
    try { await transaction.client.query(request.operation === "commit" ? "COMMIT" : "ROLLBACK"); }
    finally { transactions.delete(id); if (transaction.owned) transaction.client.release(); }
    return {};
  }
  if (request.operation === "lock") {
    const held = request.transactionId ? transactions.get(request.transactionId) : request.lockId ? locks.get(request.lockId) : undefined;
    if ((request.transactionId || request.lockId) && !held) throw new Error("Postgres lock connection is not active.");
    const client = held?.client ?? await lockPool!.connect();
    const lockId = randomUUID();
    const key = required(request.key, "Advisory lock key");
    try {
      const fn = request.tryLock
        ? request.transactionId ? "pg_try_advisory_xact_lock" : "pg_try_advisory_lock"
        : request.transactionId ? "pg_advisory_xact_lock" : "pg_advisory_lock";
      const result = await client.query<{ acquired: boolean }>(`SELECT ${fn}(hashtext($1)) AS acquired`, [key]);
      if (request.tryLock && !result.rows[0]?.acquired) {
        if (!held) client.release();
        return {};
      }
      locks.set(lockId, { client, key, owned: !held, transactional: Boolean(request.transactionId) });
      return { lockId };
    }
    catch (error) { if (!held) client.release(); throw error; }
  }
  if (request.operation === "unlock") {
    const lockId = required(request.lockId, "Lock id");
    const lock = locks.get(lockId);
    if (!lock) throw new Error("Postgres advisory lock is not active.");
    try { if (!lock.transactional) await lock.client.query("SELECT pg_advisory_unlock(hashtext($1))", [lock.key]); }
    finally { locks.delete(lockId); if (lock.owned) lock.client.release(); }
    return {};
  }
  if (request.operation === "close") {
    const clients = new Set([...transactions.values(), ...locks.values()].map((entry) => entry.client));
    for (const client of clients) {
      try { await client.query("ROLLBACK"); await client.query("SELECT pg_advisory_unlock_all()"); }
      finally { client.release(); }
    }
    transactions.clear();
    locks.clear();
    await Promise.all([activePool.end(), lockPool?.end()]);
    pool = lockPool = undefined;
    if (dropSchemaOnClose && testSchema && databaseUrl) {
      await administer(databaseUrl, (admin) => admin.query(clone
        ? `DROP DATABASE IF EXISTS "${clone}" WITH (FORCE)`
        : `DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`));
    }
    return {};
  }
  throw new Error(`Unsupported Postgres worker operation: ${request.operation}.`);
}

function currentUrl(): string {
  if (!clone) return required(databaseUrl, "Postgres database URL");
  const url = new URL(required(databaseUrl, "Postgres database URL"));
  url.pathname = `/${clone}`;
  return url.href;
}

async function connect(): Promise<Pool> {
  const config = { connectionString: currentUrl(), max: 10, ...(testSchema ? { options: `-c search_path=${testSchema}` } : {}) };
  const next = new Pool(config);
  lockPool = new Pool(config);
  // Failed queries still reject. An asynchronous socket error must not kill the worker or its pool.
  for (const each of [next, lockPool]) {
    each.on("connect", (client) => client.on("error", () => {}));
    each.on("error", () => {});
  }
  await next.query("SELECT 1");
  return next;
}

async function administer(url: string, action: (admin: Pool) => Promise<unknown>): Promise<void> {
  const admin = new Pool({ connectionString: url, max: 1 });
  try { await action(admin); }
  finally { await admin.end(); }
}

function requiredPool(): Pool {
  if (!pool) throw new Error("Postgres worker is not initialized.");
  return pool;
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`${label} is required.`);
  return value;
}

function assertIdentifier(value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Unsafe Postgres schema name.");
}
