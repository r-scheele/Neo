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
  /** Time left for work on the reserved connection. */
  reservedMs?: number;
  requestId: string;
};

// The idle limit frees the rows when the network dies and PostgreSQL cannot see that the client has gone.
const RESERVED_BEGIN = "BEGIN; SET LOCAL lock_timeout = '3s'; SET LOCAL idle_in_transaction_session_timeout = '10s'";
let pool: Pool | undefined;
let reservedPool: Pool | undefined;
let databaseUrl: string | undefined;
let testSchema: string | undefined;
let dropSchemaOnClose = false;
const transactions = new Map<string, { client: PoolClient; owned: boolean; timer?: ReturnType<typeof setTimeout> }>();
const locks = new Map<string, { client: PoolClient; key: string; owned: boolean; transactional: boolean }>();

parentPort?.on("message", (request: Request) => { void handle(request); });

async function handle(request: Request): Promise<void> {
  try {
    const result = await (request.reservedMs ? execute(request).catch(reservedFailure) : execute(request));
    parentPort?.postMessage({ ok: true, ...result, requestId: request.requestId });
  } catch (error) {
    const typed = error as Error & { code?: string };
    parentPort?.postMessage({ ok: false, error: { name: typed.name, message: typed.message, code: typed.code }, requestId: request.requestId });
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
      const admin = new Pool({ connectionString: databaseUrl });
      try { await admin.query(`CREATE SCHEMA IF NOT EXISTS "${testSchema}"`); }
      finally { await admin.end(); }
    }
    const config = { connectionString: databaseUrl, ...(testSchema ? { options: `-c search_path=${testSchema}` } : {}) };
    pool = new Pool(config);
    // Failed queries still reject. An asynchronous socket error must not kill the worker or its pool.
    pool.on("connect", (client) => client.on("error", () => {}));
    pool.on("error", () => {});
    await pool.query("SELECT 1");
    // Connects on first use.
    reservedPool = new Pool({ ...config, max: 1, connectionTimeoutMillis: 5_000 });
    reservedPool.on("connect", (client) => client.on("error", () => {}));
    reservedPool.on("error", () => {});
    return {};
  }
  const activePool = requiredPool(Boolean(request.reservedMs));
  if (request.operation === "query") {
    const client = request.transactionId ? transactions.get(request.transactionId)?.client : request.lockId ? locks.get(request.lockId)?.client : undefined;
    if ((request.transactionId || request.lockId) && !client) throw new Error("Postgres query connection is not active.");
    const result = await (client ?? activePool).query(required(request.sql, "SQL"), request.params ?? []);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  }
  if (request.operation === "begin") {
    const held = request.lockId ? locks.get(request.lockId) : undefined;
    if (request.lockId && !held) throw new Error("Postgres advisory lock is not active.");
    const expiresAt = performance.now() + (request.reservedMs ?? 0);
    const client = held?.client ?? await activePool.connect();
    const transactionId = randomUUID();
    // Closing the connection is the only end that cannot return an open transaction to the pool.
    const timer = request.reservedMs ? setTimeout(() => { if (transactions.delete(transactionId)) client.release(true); }, expiresAt - performance.now()) : undefined;
    transactions.set(transactionId, { client, owned: !held, timer });
    try { await client.query(request.reservedMs ? RESERVED_BEGIN : "BEGIN"); return { transactionId }; }
    catch (error) { endTransaction(transactionId); throw error; }
  }
  if (request.operation === "commit" || request.operation === "rollback") {
    const id = required(request.transactionId, "Transaction id");
    const transaction = transactions.get(id);
    if (!transaction) throw new Error("Postgres transaction is not active.");
    try { await transaction.client.query(request.operation === "commit" ? "COMMIT" : "ROLLBACK"); }
    finally { endTransaction(id); }
    return {};
  }
  if (request.operation === "lock") {
    const held = request.transactionId ? transactions.get(request.transactionId) : request.lockId ? locks.get(request.lockId) : undefined;
    if ((request.transactionId || request.lockId) && !held) throw new Error("Postgres lock connection is not active.");
    const client = held?.client ?? await activePool.connect();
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
    const reserved = new Set([...transactions.values()].filter((entry) => entry.timer).map((entry) => entry.client));
    // Take no new work from here on, or interrupted work could be recorded as failed for good.
    // Interrupted work can run again after a restart, so the server waits for its queue before it closes the database.
    const ended = Promise.all([pool?.end(), reservedPool?.end()]);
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
    reservedPool = undefined;
    if (dropSchemaOnClose && testSchema && databaseUrl) {
      const admin = new Pool({ connectionString: databaseUrl });
      try { await admin.query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`); }
      finally { await admin.end(); }
    }
    return {};
  }
  throw new Error(`Unsupported Postgres worker operation: ${request.operation}.`);
}

/** Releases a transaction's connection once, whoever ends it first. */
function endTransaction(id: string): void {
  const transaction = transactions.get(id);
  clearTimeout(transaction?.timer);
  if (transactions.delete(id) && transaction?.owned) transaction.client.release();
}

function requiredPool(reserved: boolean): Pool {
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
