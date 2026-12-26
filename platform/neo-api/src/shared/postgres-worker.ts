import { randomUUID } from "node:crypto";
import { parentPort } from "node:worker_threads";
import { Pool, types, type PoolClient } from "pg";

types.setTypeParser(20, (value) => Number(value));

type Request = {
  operation: "init" | "query" | "begin" | "commit" | "rollback" | "lock" | "unlock" | "close";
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
let databaseUrl: string | undefined;
let testSchema: string | undefined;
let dropSchemaOnClose = false;
const transactions = new Map<string, { client: PoolClient; owned: boolean }>();
const locks = new Map<string, { client: PoolClient; key: string; owned: boolean; transactional: boolean }>();
// Tells a dropped advisory-lock connection whose work can safely run again from one that may have saved something.
// A plain SELECT counts as saving nothing, so a function that writes must be called inside a transaction.
const broken = new WeakSet<PoolClient>();
const saved = new WeakSet<PoolClient>();

parentPort?.on("message", (request: Request) => { void handle(request); });

async function handle(request: Request): Promise<void> {
  try {
    const result = await execute(request);
    parentPort?.postMessage({ ok: true, ...result, requestId: request.requestId });
  } catch (error) {
    const typed = error as Error & { code?: string; nothingSaved?: boolean };
    parentPort?.postMessage({ ok: false, error: { name: typed.name, message: typed.message, code: typed.code, nothingSaved: typed.nothingSaved }, requestId: request.requestId });
  }
}

async function execute(request: Request): Promise<Record<string, unknown>> {
  if (request.operation === "init") {
    databaseUrl = required(request.databaseUrl, "Postgres database URL");
    testSchema = request.schema;
    dropSchemaOnClose = request.dropSchemaOnClose ?? false;
    if (testSchema) {
      assertIdentifier(testSchema);
      const admin = new Pool({ connectionString: databaseUrl });
      try { await admin.query(`CREATE SCHEMA IF NOT EXISTS "${testSchema}"`); }
      finally { await admin.end(); }
    }
    pool = new Pool({ connectionString: databaseUrl, ...(testSchema ? { options: `-c search_path=${testSchema}` } : {}) });
    // Failed queries still reject. An asynchronous socket error must not kill the worker or its pool.
    pool.on("connect", (client) => client.on("error", () => { broken.add(client); }));
    pool.on("error", () => {});
    await pool.query("SELECT 1");
    return {};
  }
  const activePool = requiredPool();
  if (request.operation === "query") {
    const client = request.transactionId ? transactions.get(request.transactionId)?.client : request.lockId ? locks.get(request.lockId)?.client : undefined;
    if ((request.transactionId || request.lockId) && !client) throw new Error("Postgres query connection is not active.");
    const sql = required(request.sql, "SQL");
    if (client && !request.transactionId && !broken.has(client) && !/^\s*SELECT\b/i.test(sql)) saved.add(client);
    const result = await (client ?? activePool).query(sql, request.params ?? []);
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
    // Marked before it is sent: a commit whose answer is lost may still have been saved.
    if (request.operation === "commit" && !broken.has(transaction.client)) saved.add(transaction.client);
    try { await transaction.client.query(request.operation === "commit" ? "COMMIT" : "ROLLBACK"); }
    finally { transactions.delete(id); if (transaction.owned) transaction.client.release(); }
    return {};
  }
  if (request.operation === "lock") {
    const held = request.transactionId ? transactions.get(request.transactionId) : request.lockId ? locks.get(request.lockId) : undefined;
    if ((request.transactionId || request.lockId) && !held) throw new Error("Postgres lock connection is not active.");
    const client = held?.client ?? await activePool.connect();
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
    catch (error) { if (!held) client.release(); throw error; }
  }
  if (request.operation === "unlock") {
    const lockId = required(request.lockId, "Lock id");
    const lock = locks.get(lockId);
    if (!lock) throw new Error("Postgres advisory lock is not active.");
    try { if (!lock.transactional) await lock.client.query("SELECT pg_advisory_unlock(hashtext($1))", [lock.key]); }
    catch (error) { throw Object.assign(error as Error, { nothingSaved: !saved.has(lock.client) }); }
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
    await activePool.end();
    pool = undefined;
    if (dropSchemaOnClose && testSchema && databaseUrl) {
      const admin = new Pool({ connectionString: databaseUrl });
      try { await admin.query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`); }
      finally { await admin.end(); }
    }
    return {};
  }
  throw new Error(`Unsupported Postgres worker operation: ${request.operation}.`);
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
