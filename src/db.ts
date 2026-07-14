import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

import { readEnv } from "./env";
import { isPostgresDatabaseUrl } from "./postgres-migrations";

export type DatabaseDialect = "postgres" | "sqlite";
export type ExecuteResult = { changes: number };

export interface AppDatabase {
  readonly dialect: DatabaseDialect;
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  execute(sql: string, params?: unknown[]): Promise<ExecuteResult>;
  transaction<T>(action: (db: AppDatabase) => Promise<T> | T): Promise<T>;
  withAdvisoryLock<T>(key: string, action: () => Promise<T> | T): Promise<T>;
  close(): Promise<void>;

  /** Compatibility surface while service slices move to the async methods above. */
  prepare(sql: string): LegacyStatement;
  exec(sql: string): void;
  legacyTransaction<T>(action: () => T): T;
}

export interface LegacyStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): ExecuteResult;
}

const MIGRATIONS_DIR = resolve(process.cwd(), "db/migrations");

export type OpenDatabaseOptions = { schema?: string; dropSchemaOnClose?: boolean; useTestPostgresOverride?: boolean };

export function openDatabase(databaseUrl: string = runtimeDatabaseUrl(), options: OpenDatabaseOptions = {}): AppDatabase {
  if (isPostgresDatabaseUrl(databaseUrl)) {
    return new PostgresDatabase(databaseUrl, options.schema ?? process.env.NEO_TEST_POSTGRES_SCHEMA, options.dropSchemaOnClose);
  }
  const testPostgresUrl = process.env.NEO_TEST_POSTGRES_URL?.trim();
  if (options.useTestPostgresOverride !== false && testPostgresUrl) {
    return new PostgresDatabase(testPostgresUrl, `neo_test_${crypto.randomUUID().replaceAll("-", "")}`, true);
  }
  return new SqliteDatabase(databasePathFromUrl(databaseUrl));
}

export function runMigrations(db: AppDatabase, migrationsDir: string = MIGRATIONS_DIR): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);");
  for (const fileName of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()) {
    if (db.prepare("SELECT id FROM schema_migrations WHERE id = $1").get(fileName)) continue;
    const sql = readFileSync(join(migrationsDir, fileName), "utf8");
    db.legacyTransaction(() => {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)").run(fileName, new Date().toISOString());
    });
  }
  if (db.dialect === "postgres") ensurePostgresCompatibilityColumns(db);
}

export function runInTransaction<T>(db: AppDatabase, action: () => T): T {
  return db.legacyTransaction(action);
}

export function databasePathFromUrl(databaseUrl: string): string {
  if (databaseUrl === ":memory:" || databaseUrl === "file::memory:") return ":memory:";
  if (!databaseUrl.startsWith("file:")) throw new Error("SQLite DATABASE_URL must use a file: URL.");
  const databasePath = databaseUrl.slice("file:".length);
  if (!databasePath) throw new Error("SQLite DATABASE_URL must include a file path.");
  return resolve(process.cwd(), databasePath);
}

function runtimeDatabaseUrl(): string {
  return readEnv().DATABASE_URL ?? "file:./data/neo-dev.sqlite";
}

class SqliteDatabase implements AppDatabase {
  readonly dialect = "sqlite" as const;
  readonly #db: DatabaseSync;
  readonly #transaction = new AsyncLocalStorage<boolean>();
  readonly #locks = new Map<string, Promise<void>>();
  #manualTransaction = false;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA foreign_keys = ON;");
  }

  prepare(sql: string): LegacyStatement {
    const statement = this.#db.prepare(sqliteSql(sql));
    return sqliteStatement(statement, sql);
  }

  exec(sql: string): void {
    const command = transactionCommand(sql);
    if (command === "begin") this.#manualTransaction = true;
    try { this.#db.exec(sql); }
    finally {
      if (command === "commit" || command === "rollback") this.#manualTransaction = false;
    }
  }

  async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.prepare(sql).all(...params) as T[];
  }

  async queryOne<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return this.prepare(sql).get(...params) as T | undefined;
  }

  async execute(sql: string, params: unknown[] = []): Promise<ExecuteResult> {
    if (params.length === 0 && !hasParameters(sql)) { this.exec(sql); return { changes: 0 }; }
    return this.prepare(sql).run(...params);
  }

  legacyTransaction<T>(action: () => T): T {
    if (this.#transaction.getStore() || this.#manualTransaction) return action();
    this.#db.exec("BEGIN;");
    try {
      const result = this.#transaction.run(true, action);
      if (isPromise(result)) throw new Error("Use db.transaction() for asynchronous transaction callbacks.");
      this.#db.exec("COMMIT;");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK;");
      throw error;
    }
  }

  async transaction<T>(action: (db: AppDatabase) => Promise<T> | T): Promise<T> {
    if (this.#transaction.getStore() || this.#manualTransaction) return await action(this);
    this.#db.exec("BEGIN;");
    try {
      const result = await this.#transaction.run(true, () => action(this));
      this.#db.exec("COMMIT;");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK;");
      throw error;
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
  readonly #pending = new Map<string, { resolve(value: WorkerResponse): void; reject(error: Error): void }>();
  #manualTransactionId: string | undefined;

  constructor(databaseUrl: string, schema?: string, dropSchemaOnClose = Boolean(schema)) {
    this.#worker = new Worker(new URL("./postgres-sync-worker.ts", import.meta.url), { execArgv: workerExecArgv(process.execArgv) });
    this.#worker.on("message", (response: WorkerResponse & { requestId?: string }) => {
      if (!response.requestId) return;
      const pending = this.#pending.get(response.requestId);
      if (!pending) return;
      this.#pending.delete(response.requestId);
      response.ok ? pending.resolve(response) : pending.reject(workerError(response));
    });
    this.#worker.on("error", (error) => {
      for (const pending of this.#pending.values()) pending.reject(error instanceof Error ? error : new Error(String(error)));
      this.#pending.clear();
    });
    this.#sync({ operation: "init", databaseUrl, schema, dropSchemaOnClose });
  }

  prepare(sql: string): LegacyStatement {
    return {
      get: (...params) => (this.#sync({ operation: "query", sql: postgresSql(sql), params, transactionId: this.#activeTransactionId() }).rows ?? [])[0],
      all: (...params) => this.#sync({ operation: "query", sql: postgresSql(sql), params, transactionId: this.#activeTransactionId() }).rows ?? [],
      run: (...params) => ({ changes: this.#sync({ operation: "query", sql: postgresSql(sql), params, transactionId: this.#activeTransactionId() }).rowCount ?? 0 }),
    };
  }

  exec(sql: string): void {
    const command = transactionCommand(sql);
    if (command === "begin") {
      if (this.#activeTransactionId()) throw new Error("Postgres transaction is already active.");
      this.#manualTransactionId = String(this.#sync({ operation: "begin" }).transactionId);
      return;
    }
    if (command === "commit" || command === "rollback") {
      const transactionId = this.#manualTransactionId;
      if (!transactionId) throw new Error("Postgres transaction is not active.");
      try { this.#sync({ operation: command, transactionId }); }
      finally { this.#manualTransactionId = undefined; }
      return;
    }
    this.#sync({ operation: "query", sql: postgresSql(sql), params: [], transactionId: this.#activeTransactionId() });
  }

  async query<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.#async({ operation: "query", sql: postgresSql(sql), params, transactionId: this.#activeTransactionId() });
    return (result.rows ?? []) as T[];
  }

  async queryOne<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.query<T>(sql, params))[0];
  }

  async execute(sql: string, params: unknown[] = []): Promise<ExecuteResult> {
    const result = await this.#async({ operation: "query", sql: postgresSql(sql), params, transactionId: this.#activeTransactionId() });
    return { changes: result.rowCount ?? 0 };
  }

  legacyTransaction<T>(action: () => T): T {
    if (this.#activeTransactionId()) return action();
    const transactionId = String(this.#sync({ operation: "begin" }).transactionId);
    return this.#transaction.run(transactionId, () => {
      try {
        const result = action();
        if (isPromise(result)) throw new Error("Use db.transaction() for asynchronous transaction callbacks.");
        this.#sync({ operation: "commit", transactionId });
        return result;
      } catch (error) {
        this.#sync({ operation: "rollback", transactionId });
        throw error;
      }
    });
  }

  async transaction<T>(action: (db: AppDatabase) => Promise<T> | T): Promise<T> {
    if (this.#activeTransactionId()) return await action(this);
    const transactionId = String((await this.#async({ operation: "begin" })).transactionId);
    return await this.#transaction.run(transactionId, async () => {
      try {
        const result = await action(this);
        await this.#async({ operation: "commit", transactionId });
        return result;
      } catch (error) {
        await this.#async({ operation: "rollback", transactionId });
        throw error;
      }
    });
  }

  async withAdvisoryLock<T>(key: string, action: () => Promise<T> | T): Promise<T> {
    const lockId = String((await this.#async({ operation: "lock", key })).lockId);
    try { return await action(); }
    finally { await this.#async({ operation: "unlock", lockId }); }
  }

  async close(): Promise<void> {
    try { this.#sync({ operation: "close" }); }
    finally { await this.#worker.terminate(); }
  }

  #sync(request: WorkerRequest): WorkerResponse {
    const signal = new SharedArrayBuffer(4);
    const state = new Int32Array(signal);
    const { port1, port2 } = new MessageChannel();
    this.#worker.postMessage({ ...request, signal, port: port2 }, [port2]);
    const wait = Atomics.wait(state, 0, 0, 30_000);
    if (wait === "timed-out") throw new Error(`Postgres ${request.operation} timed out.`);
    const response = receiveMessageOnPort(port1)?.message as WorkerResponse | undefined;
    port1.close();
    if (!response) throw new Error(`Postgres ${request.operation} returned no response.`);
    if (!response.ok) throw workerError(response);
    return response;
  }

  #async(request: WorkerRequest): Promise<WorkerResponse> {
    const requestId = crypto.randomUUID();
    return new Promise((resolveRequest, rejectRequest) => {
      this.#pending.set(requestId, { resolve: resolveRequest, reject: rejectRequest });
      this.#worker.postMessage({ ...request, requestId });
    });
  }

  #activeTransactionId(): string | undefined {
    return this.#transaction.getStore() ?? this.#manualTransactionId;
  }
}

type WorkerRequest = {
  operation: "init" | "query" | "begin" | "commit" | "rollback" | "lock" | "unlock" | "close";
  databaseUrl?: string; schema?: string; sql?: string; params?: unknown[]; transactionId?: string; key?: string; lockId?: string;
  dropSchemaOnClose?: boolean;
};
type WorkerResponse = {
  ok: boolean; rows?: Record<string, unknown>[]; rowCount?: number; transactionId?: string; lockId?: string;
  error?: { name: string; message: string; code?: string };
};

function sqliteStatement(statement: StatementSync, sql: string): LegacyStatement {
  return {
    get: (...params) => statement.get(...sqliteParams(sql, params) as SQLInputValue[]),
    all: (...params) => statement.all(...sqliteParams(sql, params) as SQLInputValue[]),
    run: (...params) => ({ changes: Number(statement.run(...sqliteParams(sql, params) as SQLInputValue[]).changes) }),
  };
}

function sqliteSql(sql: string): string { return sql.replace(/\$(\d+)/g, "?"); }
function sqliteParams(sql: string, params: unknown[]): unknown[] {
  const indexes = [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]) - 1);
  return indexes.length > 0 ? indexes.map((index) => params[index]) : params;
}

export function postgresSql(sql: string): string {
  let parameter = 0;
  let quote: "'" | '"' | undefined;
  let output = "";
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index]!;
    if (quote) {
      output += character;
      if (character === quote && sql[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') { quote = character; output += character; continue; }
    output += character === "?" ? `$${++parameter}` : character;
  }
  return output
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*\.)?rowid\b/g, (_match, prefix: string | undefined) => `${prefix ?? ""}neo_rowid`)
    .replace(/\bAS\s+([a-z][A-Za-z0-9_]*[A-Z][A-Za-z0-9_]*)\b/g, 'AS "$1"');
}

function ensurePostgresCompatibilityColumns(db: AppDatabase): void {
  const rows = db.prepare(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'`,
  ).all() as { table_name: string }[];
  for (const row of rows) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.table_name)) throw new Error("Unsafe Postgres table name.");
    db.exec(`ALTER TABLE "${row.table_name}" ADD COLUMN IF NOT EXISTS neo_rowid BIGSERIAL`);
  }
}

function hasParameters(sql: string): boolean { return /\$\d+|\?/.test(sql); }
function isPromise(value: unknown): value is Promise<unknown> { return Boolean(value && typeof (value as Promise<unknown>).then === "function"); }
function transactionCommand(sql: string): "begin" | "commit" | "rollback" | undefined {
  const command = sql.trim().replace(/;+$/, "").toLowerCase();
  return command === "begin" || command === "begin transaction" ? "begin" : command === "commit" ? "commit" : command === "rollback" ? "rollback" : undefined;
}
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
function workerError(response: WorkerResponse): Error & { code?: string } {
  const error = new Error(response.error?.message ?? "Postgres worker failed.") as Error & { code?: string };
  error.name = response.error?.name ?? "PostgresError";
  error.code = response.error?.code;
  return error;
}
