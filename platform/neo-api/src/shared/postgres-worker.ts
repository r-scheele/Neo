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
  /** Time left for work on the reserved connection. */
  reservedMs?: number;
  requestId: string;
};

// The idle limit frees the rows when the network dies and PostgreSQL cannot see that the client has gone.
const RESERVED_BEGIN = "BEGIN; SET LOCAL lock_timeout = '3s'; SET LOCAL idle_in_transaction_session_timeout = '10s'";
let pool: Pool | undefined;
let reservedPool: Pool | undefined;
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
const transactions = new Map<string, { client: PoolClient; owned: boolean; timer?: ReturnType<typeof setTimeout> }>();
const locks = new Map<string, { client: PoolClient; key: string; owned: boolean; transactional: boolean }>();
// Tells a dropped advisory-lock connection whose work can safely run again from one that may have saved something.
// A plain SELECT counts as saving nothing, so a function that writes must be called inside a transaction.
const broken = new WeakSet<PoolClient>();
const saved = new WeakSet<PoolClient>();

parentPort?.on("message", (request: Request) => { void handle(request); });

async function handle(request: Request): Promise<void> {
  try {
    const result = await (request.reservedMs ? execute(request).catch(reservedFailure) : execute(request));
    parentPort?.postMessage({ ok: true, ...result, requestId: request.requestId });
  } catch (error) {
    const typed = error as Error & { code?: string; nothingSaved?: boolean };
    parentPort?.postMessage({ ok: false, error: { name: typed.name, message: typed.message, code: typed.code, nothingSaved: typed.nothingSaved }, requestId: request.requestId });
  }
}

/** Without a PostgreSQL code, the reserved connection itself failed. */
function reservedFailure(error: Error & { code?: string }): never {
  if (!/\d/.test(error.code ?? "")) error.code = "08006";
  throw error;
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
    pool = createPool();
    reservedPool = createPool(true);
    await pool.query("SELECT 1");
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
    await Promise.all([requiredPool().end(), reservedPool?.end(), lockPool?.end()]);
    pool = reservedPool = lockPool = undefined;
    await administer(required(databaseUrl, "Postgres database URL"), async (admin) => {
      await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${source}"`);
      // The runner drops what is left of its own copies, and only its own.
      await admin.query(`COMMENT ON DATABASE "${name}" IS '${source}'`);
    });
    clone = name;
    pool = createPool();
    reservedPool = createPool(true);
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
  const activePool = () => requiredPool(Boolean(request.reservedMs));
  if (request.operation === "query") {
    const client = request.transactionId ? transactions.get(request.transactionId)?.client : request.lockId ? locks.get(request.lockId)?.client : undefined;
    if ((request.transactionId || request.lockId) && !client) throw new Error("Postgres query connection is not active.");
    const sql = required(request.sql, "SQL");
    if (client && !request.transactionId && !broken.has(client) && !/^\s*SELECT\b/i.test(sql)) saved.add(client);
    const result = await (client ?? activePool()).query(sql, request.params ?? []);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  }
  if (request.operation === "begin") {
    const held = request.lockId ? locks.get(request.lockId) : undefined;
    if (request.lockId && !held) throw new Error("Postgres advisory lock is not active.");
    const expiresAt = performance.now() + (request.reservedMs ?? 0);
    const client = held?.client ?? await activePool().connect();
    const transactionId = randomUUID();
    // Closing the connection is the only end that cannot return an open transaction to the pool.
    const timer = request.reservedMs ? setTimeout(() => { if (transactions.delete(transactionId)) client.release(true); }, expiresAt - performance.now()) : undefined;
    transactions.set(transactionId, { client, owned: !held, timer });
    try { await client.query(request.reservedMs ? RESERVED_BEGIN : "BEGIN"); return { transactionId }; }
    catch (error) { endTransaction(transactionId, true); throw error; }
  }
  if (request.operation === "commit" || request.operation === "rollback") {
    const id = required(request.transactionId, "Transaction id");
    const transaction = transactions.get(id);
    if (!transaction) throw new Error("Postgres transaction is not active.");
    // Marked before it is sent: a commit whose answer is lost may still have been saved.
    if (request.operation === "commit" && !broken.has(transaction.client)) saved.add(transaction.client);
    // A connection that could not begin, end, lock or unlock is closed: PostgreSQL may have ended it before the pool can see that, and the next caller would get it.
    let ended = false;
    try { await transaction.client.query(request.operation === "commit" ? "COMMIT" : "ROLLBACK"); ended = true; }
    finally { endTransaction(id, !ended); }
    return {};
  }
  if (request.operation === "lock") {
    const held = request.transactionId ? transactions.get(request.transactionId) : request.lockId ? locks.get(request.lockId) : undefined;
    if ((request.transactionId || request.lockId) && !held) throw new Error("Postgres lock connection is not active.");
    const client = held?.client ?? await (request.reservedMs ? activePool() : (lockPool ??= createPool())).connect();
    const lockId = randomUUID();
    const key = required(request.key, "Advisory lock key");
    if (!held) saved.delete(client);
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
    catch (error) { if (!held) client.release(true); throw error; }
  }
  if (request.operation === "unlock") {
    const lockId = required(request.lockId, "Lock id");
    const lock = locks.get(lockId);
    if (!lock) throw new Error("Postgres advisory lock is not active.");
    let unlocked = false;
    try { if (!lock.transactional) await lock.client.query("SELECT pg_advisory_unlock(hashtext($1))", [lock.key]); unlocked = true; }
    catch (error) { throw Object.assign(error as Error, { nothingSaved: !saved.has(lock.client) }); }
    finally { locks.delete(lockId); if (lock.owned) lock.client.release(!unlocked); }
    return {};
  }
  if (request.operation === "close") {
    const clients = new Set([...transactions.values(), ...locks.values()].map((entry) => entry.client));
    const reserved = new Set([...transactions.values()].filter((entry) => entry.timer).map((entry) => entry.client));
    // Take no new work from here on, or interrupted work could be recorded as failed for good.
    // Interrupted work can run again after a restart, so the server waits for its queue before it closes the database.
    const ended = Promise.all([pool?.end(), reservedPool?.end(), lockPool?.end()]);
    // Forget the work before undoing it: a commit that arrives later must fail, not report a save that was rolled back.
    for (const { timer } of transactions.values()) clearTimeout(timer);
    // An unlock still running must not release its connection too.
    for (const lock of locks.values()) lock.owned = false;
    transactions.clear();
    locks.clear();
    await Promise.all([...clients].map(async (client) => {
      let limit: ReturnType<typeof setTimeout> | undefined;
      const undone = client.query("ROLLBACK").then(() => client.query("SELECT pg_advisory_unlock_all()")).then(() => true, () => false);
      // The reserved connection keeps a time limit, so a dead network cannot hold up closing.
      const late = new Promise<boolean>((resolve) => { if (reserved.has(client)) limit = setTimeout(resolve, 3_000, false); });
      const clean = await Promise.race([undone, late]);
      clearTimeout(limit);
      client.release(!clean);
    }));
    await ended;
    pool = undefined;
    reservedPool = lockPool = undefined;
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

function createPool(reserved = false): Pool {
  const next = new Pool({
    connectionString: currentUrl(),
    ...(testSchema ? { options: `-c search_path=${testSchema}` } : {}),
    ...(reserved ? { max: 1, connectionTimeoutMillis: 5_000 } : {}),
  });
  // Failed queries still reject. An asynchronous socket error must not kill the worker or its pool.
  next.on("connect", (client) => client.on("error", () => { broken.add(client); }));
  next.on("error", () => {});
  return next;
}

async function administer(url: string, action: (admin: Pool) => Promise<unknown>): Promise<void> {
  const admin = new Pool({ connectionString: url, max: 1 });
  try { await action(admin); }
  finally { await admin.end(); }
}

/** Releases a transaction's connection once, whoever ends it first. */
function endTransaction(id: string, close = false): void {
  const transaction = transactions.get(id);
  clearTimeout(transaction?.timer);
  if (transactions.delete(id) && transaction?.owned) transaction.client.release(close);
}

function requiredPool(reserved = false): Pool {
  const active = reserved ? reservedPool : pool;
  if (!active) throw new Error("Postgres worker is not initialized.");
  return active;
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`${label} is required.`);
  return value;
}

function assertIdentifier(value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Unsafe Postgres schema name.");
}
