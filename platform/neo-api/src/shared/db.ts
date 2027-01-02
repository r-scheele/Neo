import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Pool } from "pg";

import { readEnv } from "./env";
import { applySqlMigration } from "./migration-sql";
import { isPostgresDatabaseUrl } from "./postgres-migrations";

export type DatabaseDialect = "postgres" | "sqlite";
export type ExecuteResult = { changes: number };

export interface AppDatabase {
  readonly dialect: DatabaseDialect;
  readonly inTransaction?: boolean;
  openTelemetryPool?(): Pool;
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  execute(sql: string, params?: unknown[]): Promise<ExecuteResult>;
  transaction<T>(action: (db: AppDatabase) => Promise<T> | T, options?: { requireTopLevel?: boolean }): Promise<T>;
  withAdvisoryLock<T>(key: string, action: () => Promise<T> | T): Promise<T>;
  tryWithAdvisoryLock?<T>(key: string, action: () => Promise<T> | T): Promise<{ value: T } | undefined>;
  close(): Promise<void>;
}

const reservedConnection = new AsyncLocalStorage<number>();

/**
 * Binds work that must commit while its caller still holds a connection. It runs outside the caller's
 * transaction, on the one connection kept for this, so it never waits for the shared pool. After `limitMs`
 * the caller gets a lock timeout (55P03), whatever the work is waiting for, and its connection is closed.
 */
export function bindReservedConnection<T>(action: () => Promise<T>, limitMs = 10_000): () => Promise<T> {
  return AsyncLocalStorage.bind(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("Reserved database work exceeded its deadline."), { code: "55P03" })), limitMs);
    });
    try { return await Promise.race([reservedConnection.run(performance.now() + limitMs, action), expired]); }
    finally { clearTimeout(timer); }
  });
}

const MIGRATIONS_DIR = resolve(process.cwd(), "db/migrations");

export type OpenDatabaseOptions = {
  schema?: string;
  dropSchemaOnClose?: boolean;
};

export function openDatabase(databaseUrl: string = runtimeDatabaseUrl(), options: OpenDatabaseOptions = {}): AppDatabase {
  if (!isPostgresDatabaseUrl(databaseUrl)) throw new Error("PostgreSQL is required for application and test databases.");
  return new PostgresDatabase(databaseUrl, options.schema ?? process.env.NEO_TEST_POSTGRES_SCHEMA, options.dropSchemaOnClose);
}

export function testPostgresDatabaseUrl(): string {
  const databaseUrl = process.env.NEO_TEST_POSTGRES_URL?.trim() || process.env.POSTGRES_DATABASE_URL?.trim();
  if (!databaseUrl || !isPostgresDatabaseUrl(databaseUrl)) {
    throw new Error("NEO_TEST_POSTGRES_URL or POSTGRES_DATABASE_URL must identify a PostgreSQL test database.");
  }
  return databaseUrl;
}

export function openTestDatabase(): AppDatabase {
  return new PostgresDatabase(testPostgresDatabaseUrl(), `neo_test_${crypto.randomUUID().replaceAll("-", "")}`, true);
}

export function openMigrationSourceDatabase(databaseUrl: string): AppDatabase {
  return new SqliteDatabase(databasePathFromUrl(databaseUrl));
}

export async function runMigrations(db: AppDatabase, migrationsDir: string = MIGRATIONS_DIR): Promise<void> {
  // Under the test runner, an untouched test schema becomes a copy of the already migrated template.
  if (db instanceof PostgresDatabase && migrationsDir === MIGRATIONS_DIR && await db.adoptTemplate()) return;
  await db.execute("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);");
  for (const fileName of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()) {
    if (await db.queryOne("SELECT id FROM schema_migrations WHERE id = $1", [fileName])) continue;
    await applySqlMigration(db, fileName, readFileSync(join(migrationsDir, fileName), "utf8"), db.dialect);
  }
}

export function databasePathFromUrl(databaseUrl: string): string {
  if (databaseUrl === ":memory:" || databaseUrl === "file::memory:") return ":memory:";
  if (!databaseUrl.startsWith("file:")) throw new Error("SQLite DATABASE_URL must use a file: URL.");
  const databasePath = databaseUrl.slice("file:".length);
  if (!databasePath) throw new Error("SQLite DATABASE_URL must include a file path.");
  return resolve(process.cwd(), databasePath);
}

function runtimeDatabaseUrl(): string {
  const databaseUrl = readEnv().DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  return databaseUrl;
}

class SqliteDatabase implements AppDatabase {
  readonly dialect = "sqlite" as const;
  readonly #db: DatabaseSync;
  readonly #transaction = new AsyncLocalStorage<boolean>();
  #transactionTail: Promise<void> = Promise.resolve();
  readonly #locks = new Map<string, Promise<void>>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA foreign_keys = ON;");
  }

  async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const statement = this.#db.prepare(sqliteSql(sql));
    return statement.all(...sqliteParams(sql, params) as SQLInputValue[]) as T[];
  }

  async queryOne<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const statement = this.#db.prepare(sqliteSql(sql));
    return statement.get(...sqliteParams(sql, params) as SQLInputValue[]) as T | undefined;
  }

  async execute(sql: string, params: unknown[] = []): Promise<ExecuteResult> {
    if (params.length === 0 && !hasParameters(sql)) { this.#db.exec(sql); return { changes: 0 }; }
    const statement = this.#db.prepare(sqliteSql(sql));
    return { changes: Number(statement.run(...sqliteParams(sql, params) as SQLInputValue[]).changes) };
  }

  async transaction<T>(action: (db: AppDatabase) => Promise<T> | T, options?: { requireTopLevel?: boolean }): Promise<T> {
    if (this.#transaction.getStore()) {
      if (options?.requireTopLevel) throw new Error("This operation requires a committed transaction before continuing.");
      return await action(this);
    }
    const previous = this.#transactionTail;
    let release!: () => void;
    const current = new Promise<void>((resolveTransaction) => { release = resolveTransaction; });
    this.#transactionTail = previous.then(() => current);
    await previous;
    this.#db.exec("BEGIN;");
    try {
      const result = await this.#transaction.run(true, () => action(this));
      this.#db.exec("COMMIT;");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK;");
      throw error;
    } finally {
      release();
    }
  }

  async withAdvisoryLock<T>(key: string, action: () => Promise<T> | T): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveLock) => { release = resolveLock; });
    const tail = previous.then(() => current);
    this.#locks.set(key, tail);
    await previous;
    try { return await action(); }
    finally { release(); if (this.#locks.get(key) === tail) this.#locks.delete(key); }
  }

  async close(): Promise<void> { this.#db.close(); }
}

class PostgresDatabase implements AppDatabase {
  readonly dialect = "postgres" as const;
  readonly #worker: Worker;
  readonly #transaction = new AsyncLocalStorage<string>();
  readonly #advisory = new AsyncLocalStorage<{ lockId: string; operations: Promise<void> }>();
  readonly #pending = new Map<string, { resolve(value: WorkerResponse): void; reject(error: Error): void }>();
  readonly #ready: Promise<WorkerResponse>;
  #exited = false;
  #physicalUrl: string;

  constructor(databaseUrl: string, private readonly schema?: string, dropSchemaOnClose = Boolean(schema)) {
    this.#physicalUrl = databaseUrl;
    this.#worker = new Worker(new URL("./postgres-worker.ts", import.meta.url), { execArgv: workerExecArgv(process.execArgv) });
    this.#worker.on("message", (response: WorkerResponse & { requestId?: string }) => {
      if (!response.requestId) return;
      const pending = this.#pending.get(response.requestId);
      if (!pending) return;
      this.#pending.delete(response.requestId);
      response.ok ? pending.resolve(response) : pending.reject(workerError(response));
    });
    this.#worker.on("error", (error) => this.#rejectPending(error instanceof Error ? error : new Error(String(error))));
    // Closing ends the worker. A request it has not answered by then never will be, so it must not be left waiting.
    this.#worker.on("exit", () => {
      this.#exited = true;
      this.#rejectPending(closedError());
    });
    this.#ready = this.#async({ operation: "init", databaseUrl, schema, dropSchemaOnClose }).then((response) => {
      this.#physicalUrl = response.database ?? databaseUrl;
      return response;
    });
  }

  async adoptTemplate(): Promise<boolean> {
    if (!process.env.NEO_TEST_POSTGRES_TEMPLATE) return false;
    await this.#ready;
    const response = await this.#async({ operation: "adopt" });
    this.#physicalUrl = response.database ?? this.#physicalUrl;
    return Boolean(response.adopted);
  }

  openTelemetryPool(): Pool {
    return new Pool({
      connectionString: this.#physicalUrl,
      ...(this.schema ? { options: `-c search_path=${this.schema}` } : {}),
      max: 1, allowExitOnIdle: true, idleTimeoutMillis: 2_000, connectionTimeoutMillis: 250, statement_timeout: 250, lock_timeout: 100, query_timeout: 500,
    });
  }

  async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    await this.#ready;
    const result = await this.#withConnectionOperation(() => this.#async({ operation: "query", sql, params, transactionId: this.#activeTransactionId(), lockId: this.#advisory.getStore()?.lockId }));
    return (result.rows ?? []) as T[];
  }

  async queryOne<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.query<T>(sql, params))[0];
  }

  async execute(sql: string, params: unknown[] = []): Promise<ExecuteResult> {
    await this.#ready;
    const result = await this.#withConnectionOperation(() => this.#async({ operation: "query", sql, params, transactionId: this.#activeTransactionId(), lockId: this.#advisory.getStore()?.lockId }));
    return { changes: result.rowCount ?? 0 };
  }

  async transaction<T>(action: (db: AppDatabase) => Promise<T> | T, options?: { requireTopLevel?: boolean }): Promise<T> {
    if (this.#activeTransactionId()) {
      if (options?.requireTopLevel) throw new Error("This operation requires a committed transaction before continuing.");
      return await action(this);
    }
    await this.#ready;
    return await this.#withConnectionOperation(async () => {
      const transactionId = String((await this.#async({ operation: "begin", lockId: this.#advisory.getStore()?.lockId })).transactionId);
      return await this.#transaction.run(transactionId, async () => {
        try {
          const result = await action(this);
          await this.#async({ operation: "commit", transactionId });
          return result;
        } catch (error) {
          await this.#async({ operation: "rollback", transactionId }).catch(() => undefined);
          throw error;
        }
      });
    });
  }

  async withAdvisoryLock<T>(key: string, action: () => Promise<T> | T): Promise<T> {
    await this.#ready;
    const current = this.#advisory.getStore();
    const lockId = String((await this.#withConnectionOperation(() => this.#async({ operation: "lock", key, transactionId: this.#activeTransactionId(), lockId: current?.lockId }))).lockId);
    try {
      return current ? await action() : await this.#advisory.run({ lockId, operations: Promise.resolve() }, action);
    } finally { await this.#withConnectionOperation(() => this.#async({ operation: "unlock", lockId })); }
  }

  async tryWithAdvisoryLock<T>(key: string, action: () => Promise<T> | T): Promise<{ value: T } | undefined> {
    await this.#ready;
    const current = this.#advisory.getStore();
    const { lockId } = await this.#withConnectionOperation(() =>
      this.#async({ operation: "lock", key, tryLock: true, transactionId: this.#activeTransactionId(), lockId: current?.lockId }));
    if (!lockId) return undefined;
    try {
      return { value: current ? await action() : await this.#advisory.run({ lockId, operations: Promise.resolve() }, action) };
    } finally {
      await this.#withConnectionOperation(() => this.#async({ operation: "unlock", lockId }));
    }
  }

  async close(): Promise<void> {
    if (this.#exited) return;
    try { await this.#ready; await this.#async({ operation: "close" }); }
    finally { await this.#worker.terminate(); }
  }

  #rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }

  async #withConnectionOperation<T>(action: () => Promise<T>): Promise<T> {
    const advisory = this.#advisory.getStore();
    if (!advisory || this.#activeTransactionId()) return await action();
    const previous = advisory.operations;
    let release!: () => void;
    advisory.operations = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await action(); }
    finally { release(); }
  }

  #async(request: WorkerRequest): Promise<WorkerResponse> {
    const requestId = crypto.randomUUID();
    return new Promise((resolveRequest, rejectRequest) => {
      if (this.#exited) return rejectRequest(closedError());
      this.#pending.set(requestId, { resolve: resolveRequest, reject: rejectRequest });
      const deadline = reservedConnection.getStore();
      this.#worker.postMessage({ ...request, reservedMs: deadline && Math.max(1, deadline - performance.now()), requestId });
    });
  }

  get inTransaction(): boolean { return this.#activeTransactionId() !== undefined; }

  #activeTransactionId(): string | undefined {
    return this.#transaction.getStore();
  }
}

type WorkerRequest = {
  operation: "init" | "adopt" | "query" | "begin" | "commit" | "rollback" | "lock" | "unlock" | "close";
  databaseUrl?: string; schema?: string; sql?: string; params?: unknown[]; transactionId?: string; key?: string; lockId?: string;
  dropSchemaOnClose?: boolean;
  tryLock?: boolean;
};
type WorkerResponse = {
  ok: boolean; database?: string; adopted?: boolean; rows?: Record<string, unknown>[]; rowCount?: number; transactionId?: string; lockId?: string;
  error?: { name: string; message: string; code?: string; nothingSaved?: boolean };
};

function closedError(): Error { return new Error("Postgres database is closed."); }
function sqliteSql(sql: string): string { return sql.replace(/\$(\d+)/g, "?"); }
function sqliteParams(sql: string, params: unknown[]): unknown[] {
  const indexes = [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]) - 1);
  return indexes.length > 0 ? indexes.map((index) => params[index]) : params;
}

function hasParameters(sql: string): boolean { return /\$\d+|\?/.test(sql); }
function workerExecArgv(args: string[]): string[] {
  const allowed: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--import" || argument === "--loader") {
      const value = args[index + 1];
      if (value) { allowed.push(argument, value); index += 1; }
    } else if (argument.startsWith("--import=") || argument.startsWith("--loader=")) {
      allowed.push(argument);
    }
  }
  return allowed;
}
function workerError(response: WorkerResponse): Error & { code?: string; nothingSaved?: boolean } {
  const error = new Error(response.error?.message ?? "Postgres worker failed.") as Error & { code?: string; nothingSaved?: boolean };
  error.name = response.error?.name ?? "PostgresError";
  error.code = response.error?.code;
  if (response.error?.nothingSaved) error.nothingSaved = true;
  return error;
}
