import { randomUUID } from "node:crypto";
import { parentPort } from "node:worker_threads";
import { Pool, types, type PoolClient, type QueryResult } from "pg";

import { isConnectionLossError, PostgresQueryTimeoutError } from "./postgres-errors";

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
  /** Client-side time budget for the query (0 or undefined disables the budget). */
  queryTimeoutMs?: number;
  /** Bound for shutdown work such as rolling back open transactions and ending the pool. */
  shutdownTimeoutMs?: number;
  // init-only pool tuning.
  max?: number;
  connectionTimeoutMillis?: number;
  idleTimeoutMillis?: number;
  statementTimeoutMillis?: number;
};

let pool: Pool | undefined;
let databaseUrl: string | undefined;
let testSchema: string | undefined;
let dropSchemaOnClose = false;
let defaultQueryTimeoutMs = 0;
let defaultShutdownTimeoutMs = 5_000;
const transactions = new Map<string, { client: PoolClient; owned: boolean }>();
const locks = new Map<string, { client: PoolClient; key: string; owned: boolean; transactional: boolean }>();
/** Every client we checked out, so close() can force-destroy stragglers and releases are idempotent. */
const checkedOut = new Set<PoolClient>();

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
    defaultQueryTimeoutMs = request.queryTimeoutMs ?? 0;
    defaultShutdownTimeoutMs = request.shutdownTimeoutMs ?? 5_000;
    if (testSchema) {
      assertIdentifier(testSchema);
      const admin = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: request.connectionTimeoutMillis ?? 5_000 });
      try { await admin.query(`CREATE SCHEMA IF NOT EXISTS "${testSchema}"`); }
      finally { await admin.end(); }
    }
    pool = new Pool({
      connectionString: databaseUrl,
      max: request.max ?? 10,
      connectionTimeoutMillis: request.connectionTimeoutMillis ?? 5_000,
      idleTimeoutMillis: request.idleTimeoutMillis ?? 30_000,
      ...(request.statementTimeoutMillis ? { statement_timeout: request.statementTimeoutMillis } : {}),
      ...(testSchema ? { options: `-c search_path=${testSchema}` } : {}),
    });
    // Failed queries still reject. An asynchronous socket error must not kill the worker or its pool.
    pool.on("connect", (client) => client.on("error", () => {}));
    pool.on("error", () => {});
    const client = await acquireClient();
    try { await timedQuery(client, "SELECT 1", [], defaultQueryTimeoutMs); }
    finally { releaseClient(client); }
    return {};
  }
  const activePool = requiredPool();
  const timeoutMs = request.queryTimeoutMs ?? defaultQueryTimeoutMs;
  if (request.operation === "query") {
    const held = request.transactionId ? transactions.get(request.transactionId)?.client : request.lockId ? locks.get(request.lockId)?.client : undefined;
    if ((request.transactionId || request.lockId) && !held) throw new Error("Postgres query connection is not active.");
    const sql = required(request.sql, "SQL");
    if (held) {
      const result = await timedQuery(held, sql, request.params ?? [], timeoutMs);
      return { rows: result.rows, rowCount: result.rowCount ?? 0 };
    }
    const client = await acquireClient();
    let failure: unknown;
    try {
      const result = await timedQuery(client, sql, request.params ?? [], timeoutMs);
      return { rows: result.rows, rowCount: result.rowCount ?? 0 };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      releaseClient(client, failure);
    }
  }
  if (request.operation === "begin") {
    const held = request.lockId ? locks.get(request.lockId) : undefined;
    if (request.lockId && !held) throw new Error("Postgres advisory lock is not active.");
    const client = held?.client ?? await acquireClient();
    const transactionId = randomUUID();
    try {
      await timedQuery(client, "BEGIN", [], timeoutMs);
      transactions.set(transactionId, { client, owned: !held });
      return { transactionId };
    }
    catch (error) { if (!held) releaseClient(client, error); throw error; }
  }
  if (request.operation === "commit" || request.operation === "rollback") {
    const id = required(request.transactionId, "Transaction id");
    const transaction = transactions.get(id);
    if (!transaction) throw new Error("Postgres transaction is not active.");
    let failure: unknown;
    try {
      await timedQuery(transaction.client, request.operation === "commit" ? "COMMIT" : "ROLLBACK", [], timeoutMs);
      return {};
    }
    catch (error) { failure = error; throw error; }
    finally { transactions.delete(id); if (transaction.owned) releaseClient(transaction.client, failure); }
  }
  if (request.operation === "lock") {
    const held = request.transactionId ? transactions.get(request.transactionId) : request.lockId ? locks.get(request.lockId) : undefined;
    if ((request.transactionId || request.lockId) && !held) throw new Error("Postgres lock connection is not active.");
    const client = held?.client ?? await acquireClient();
    const lockId = randomUUID();
    const key = required(request.key, "Advisory lock key");
    try {
      const fn = request.tryLock
        ? request.transactionId ? "pg_try_advisory_xact_lock" : "pg_try_advisory_lock"
        : request.transactionId ? "pg_advisory_xact_lock" : "pg_advisory_lock";
      // Waiting for another holder is expected, so only a try-lock is bound by the query budget.
      const result = await timedQuery(client, `SELECT ${fn}(hashtext($1)) AS acquired`, [key], request.tryLock ? timeoutMs : 0);
      if (request.tryLock && !result.rows[0]?.acquired) {
        if (!held) releaseClient(client);
        return {};
      }
      locks.set(lockId, { client, key, owned: !held, transactional: Boolean(request.transactionId) });
      return { lockId };
    }
    catch (error) { if (!held) releaseClient(client, error); throw error; }
  }
  if (request.operation === "unlock") {
    const lockId = required(request.lockId, "Lock id");
    const lock = locks.get(lockId);
    if (!lock) throw new Error("Postgres advisory lock is not active.");
    try {
      if (!lock.transactional) await timedQuery(lock.client, "SELECT pg_advisory_unlock(hashtext($1))", [lock.key], timeoutMs);
      if (lock.owned) releaseClient(lock.client);
    } catch (error) {
      if (!lock.owned) throw error;
      // Ending the session frees the lock, so a failed unlock must not replace the action's outcome.
      if (checkedOut.delete(lock.client)) lock.client.release(true);
    } finally { locks.delete(lockId); }
    return {};
  }
  if (request.operation === "close") {
    const shutdownMs = request.shutdownTimeoutMs ?? defaultShutdownTimeoutMs;
    const clients = new Set([...transactions.values(), ...locks.values()].map((entry) => entry.client));
    for (const client of clients) {
      try {
        await timedQuery(client, "ROLLBACK", [], shutdownMs);
        await timedQuery(client, "SELECT pg_advisory_unlock_all()", [], shutdownMs);
      }
      catch { destroyConnection(client); }
      finally { releaseClient(client); }
    }
    transactions.clear();
    locks.clear();
    await endPool(shutdownMs);
    if (dropSchemaOnClose && testSchema && databaseUrl) {
      const admin = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: shutdownMs });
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

/** Check out a client, remembering it so close() can force-destroy it and releases stay idempotent. */
async function acquireClient(): Promise<PoolClient> {
  const client = await requiredPool().connect();
  checkedOut.add(client);
  return client;
}

/** Release a pooled client, destroying it when its connection was lost so it is never reused. */
function releaseClient(client: PoolClient, error?: unknown): void {
  if (!checkedOut.delete(client)) return;
  if (error !== undefined && isConnectionLossError(error)) {
    client.release(error instanceof Error ? error : new Error(String(error)));
    return;
  }
  client.release();
}

/** Run a query, abandoning it and destroying the connection when the client-side budget is exceeded. */
function timedQuery(client: PoolClient, sql: string, params: unknown[], timeoutMs: number): Promise<QueryResult> {
  if (!timeoutMs) return client.query(sql, params);
  return new Promise<QueryResult>((resolve, reject) => {
    let settled = false;
    const settle = (action: () => void) => { if (!settled) { settled = true; action(); } };
    const timer = setTimeout(() => {
      destroyConnection(client);
      settle(() => reject(new PostgresQueryTimeoutError()));
    }, timeoutMs);
    client.query(sql, params).then(
      (result) => { clearTimeout(timer); settle(() => resolve(result)); },
      (error) => { clearTimeout(timer); settle(() => reject(error)); },
    );
  });
}

/** Destroy the client's socket so the in-flight query fails and the client is never reused. */
function destroyConnection(client: PoolClient): void {
  const connection = (client as { connection?: { stream?: { destroy?: () => void } } }).connection;
  connection?.stream?.destroy?.();
}

/** End the pool, force-destroying any still-checked-out client if the shutdown budget is exceeded. */
async function endPool(timeoutMs: number): Promise<void> {
  const activePool = requiredPool();
  const ending = activePool.end();
  const timer = setTimeout(() => { for (const client of [...checkedOut]) destroyConnection(client); }, timeoutMs);
  try { await ending; }
  finally { clearTimeout(timer); pool = undefined; }
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`${label} is required.`);
  return value;
}

function assertIdentifier(value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Unsafe Postgres schema name.");
}
