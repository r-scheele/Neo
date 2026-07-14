import { randomUUID } from "node:crypto";
import { parentPort, type MessagePort } from "node:worker_threads";
import { Pool, types, type PoolClient } from "pg";

types.setTypeParser(20, (value) => Number(value));

type Request = {
  operation: "init" | "query" | "begin" | "commit" | "rollback" | "lock" | "unlock" | "close";
  databaseUrl?: string; schema?: string; sql?: string; params?: unknown[]; transactionId?: string; key?: string; lockId?: string;
  dropSchemaOnClose?: boolean;
  requestId?: string; signal?: SharedArrayBuffer; port?: MessagePort;
};

let pool: Pool | undefined;
let databaseUrl: string | undefined;
let testSchema: string | undefined;
let dropSchemaOnClose = false;
const transactions = new Map<string, PoolClient>();
const locks = new Map<string, PoolClient>();

parentPort?.on("message", (request: Request) => { void handle(request); });

async function handle(request: Request): Promise<void> {
  try {
    const result = await execute(request);
    reply(request, { ok: true, ...result });
  } catch (error) {
    const typed = error as Error & { code?: string };
    reply(request, { ok: false, error: { name: typed.name, message: typed.message, code: typed.code } });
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
    await pool.query("SELECT 1");
    return {};
  }
  const activePool = requiredPool();
  if (request.operation === "query") {
    const client = request.transactionId ? transactions.get(request.transactionId) : undefined;
    if (request.transactionId && !client) throw new Error("Postgres transaction is not active.");
    const result = await (client ?? activePool).query(required(request.sql, "SQL"), request.params ?? []);
    return { rows: result.rows, rowCount: result.rowCount ?? 0 };
  }
  if (request.operation === "begin") {
    const client = await activePool.connect();
    const transactionId = randomUUID();
    try { await client.query("BEGIN"); transactions.set(transactionId, client); return { transactionId }; }
    catch (error) { client.release(); throw error; }
  }
  if (request.operation === "commit" || request.operation === "rollback") {
    const id = required(request.transactionId, "Transaction id");
    const client = transactions.get(id);
    if (!client) throw new Error("Postgres transaction is not active.");
    try { await client.query(request.operation === "commit" ? "COMMIT" : "ROLLBACK"); }
    finally { transactions.delete(id); client.release(); }
    return {};
  }
  if (request.operation === "lock") {
    const client = await activePool.connect();
    const lockId = randomUUID();
    try { await client.query("SELECT pg_advisory_lock(hashtext($1))", [required(request.key, "Advisory lock key")]); locks.set(lockId, client); return { lockId }; }
    catch (error) { client.release(); throw error; }
  }
  if (request.operation === "unlock") {
    const lockId = required(request.lockId ?? request.transactionId, "Lock id");
    const client = locks.get(lockId);
    if (!client) throw new Error("Postgres advisory lock is not active.");
    try { await client.query("SELECT pg_advisory_unlock_all()"); }
    finally { locks.delete(lockId); client.release(); }
    return {};
  }
  if (request.operation === "close") {
    for (const client of transactions.values()) { try { await client.query("ROLLBACK"); } finally { client.release(); } }
    transactions.clear();
    for (const client of locks.values()) { try { await client.query("SELECT pg_advisory_unlock_all()"); } finally { client.release(); } }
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

function reply(request: Request, response: Record<string, unknown>): void {
  if (request.port && request.signal) {
    request.port.postMessage(response);
    request.port.close();
    const state = new Int32Array(request.signal);
    Atomics.store(state, 0, 1);
    Atomics.notify(state, 0);
    return;
  }
  parentPort?.postMessage({ ...response, requestId: request.requestId });
}

function requiredPool(): Pool { if (!pool) throw new Error("Postgres worker is not initialized."); return pool; }
function required(value: string | undefined, label: string): string { if (!value) throw new Error(`${label} is required.`); return value; }
function assertIdentifier(value: string): void { if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error("Unsafe Postgres schema name."); }
