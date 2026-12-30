import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { globSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { TestEvent } from "node:test/reporters";
import pg from "pg";

export const testGlobs = ["test/**/*.test.ts", "../../whatsapp/*/test/**/*.test.ts"];

// Keep fixed ports and the lab's cluster-wide database names on one serial worker.
const fixedResources = new Set([
  "test/neo-core-application-verification-privacy.test.ts",
  "test/neo-core-booking-worker.test.ts",
  "test/neo-core-browser-runtime.test.ts",
  "test/whatsapp-lab.test.ts",
]);
const reporter = fileURLToPath(import.meta.url);

export function partition(files: string[], workers: number) {
  const fixed = files.filter((file) => fixedResources.has(file)).sort();
  const batches = files.filter((file) => !fixedResources.has(file)).sort().map((file) => [file]);
  if (fixed.length) batches.push(fixed);
  const weighted = batches.map((batch) => ({
    files: batch,
    weight: batch.reduce((total, file) => total + Math.max(1, statSync(file).size), 0),
  }));
  weighted.sort((a, b) => b.weight - a.weight || a.files[0].localeCompare(b.files[0], "en"));
  const shards = Array.from({ length: Math.min(workers, weighted.length) }, () => ({ files: [] as string[], weight: 0 }));
  for (const batch of weighted) {
    const lightest = shards.reduce((a, b) => a.weight <= b.weight ? a : b);
    lightest.files.push(...batch.files);
    lightest.weight += batch.weight;
  }
  return shards.map((shard) => shard.files.sort());
}

// The Node spec reporter keeps its normal output. IPC carries structured completion events.
interface Summary {
  file?: string;
  tests: number;
  success: boolean;
  durationMs: number;
}

export default async function* report(suite: AsyncIterable<TestEvent>) {
  for await (const event of suite) {
    if (event.type === "test:summary") {
      const { data } = event;
      process.send!({
        file: data.file,
        tests: data.counts.tests,
        success: data.success,
        durationMs: data.duration_ms,
      } satisfies Summary);
    }
  }
}

/** `2/4` keeps the second of four fixed slices, so separate machines can each run one. */
export function slice(files: string[], shard: string | undefined) {
  if (!shard) return files;
  const [, index, total] = /^(\d+)\/(\d+)$/.exec(shard)?.map(Number) ?? [];
  if (!(index >= 1 && index <= total)) throw new Error("Set NEO_TEST_POSTGRES_SHARD to a slice such as 1/4");
  return partition(files, total)[index - 1] ?? [];
}

export async function runWorker(files: string[], env: NodeJS.ProcessEnv, label: string, signal?: AbortSignal) {
  if (!files.length) throw new Error(`${label} has no assigned test files`);
  const child = spawn(process.execPath, [
    "--test", "--test-concurrency=1", "--import", import.meta.resolve("tsx"),
    "--test-reporter=spec", "--test-reporter-destination=stdout",
    `--test-reporter=${reporter}`, "--test-reporter-destination=stderr",
    ...files.map((file) => resolve(file)),
  ], {
    env: { ...env, NODE_TEST_CONTEXT: undefined },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    signal,
  });
  for (const [input, output] of [[child.stdout!, process.stdout], [child.stderr!, process.stderr]] as const) {
    createInterface({ input }).on("line", (line) => output.write(`[${label}] ${line}\n`));
  }
  const finished = new Set<string>();
  let duplicates = false;
  let summary: Summary | undefined;
  child.on("message", (result: Summary) => {
    if (result.file) {
      const file = resolve(result.file);
      if (finished.has(file)) duplicates = true;
      if (result.success && result.tests > 0) finished.add(file);
      console.log(`[${label}] ${result.file} took ${(result.durationMs / 1000).toFixed(2)}s`);
    } else {
      summary = result;
    }
  });
  let spawnError: Error | undefined;
  child.on("error", (error) => { spawnError = error; });
  const { code, termination } = await new Promise<{ code: number | null; termination: NodeJS.Signals | null }>((done) => {
    child.once("close", (code, termination) => done({ code, termination }));
  });
  if (spawnError) throw spawnError;
  if (code !== 0) throw new Error(`${label} exited with ${termination ?? code}`);
  if (!summary?.success || !(summary.tests > 0)) throw new Error(`${label} reported no successful test summary`);
  const missing = files.filter((file) => !finished.has(resolve(file)));
  if (duplicates || missing.length || finished.size !== files.length) {
    throw new Error(`${label} did not complete all assigned files exactly once (missing: ${missing.join(", ") || "none"})`);
  }
  return summary.tests;
}

async function migrateTemplate(url: string) {
  const { openDatabase, runMigrations } = await import("../src/shared/db");
  const { TEMPLATE_SCHEMA } = await import("../src/shared/postgres-worker");
  const db = openDatabase(url, { schema: TEMPLATE_SCHEMA, dropSchemaOnClose: false });
  try { await runMigrations(db); }
  finally { await db.close(); }
}

async function main() {
  const { runPostgresMigrations } = await import("../src/shared/postgres-migrations");
  const workers = Number(process.env.NEO_TEST_POSTGRES_WORKERS ?? 2);
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) throw new Error("Use 1 to 4 PostgreSQL test workers");
  const discovered = [...new Set(globSync(testGlobs))].sort();
  const requested = process.argv.slice(2);
  if (requested.some((file) => !discovered.includes(file))) throw new Error("Pass paths from the PostgreSQL test suite");
  const files = slice(requested.length ? [...new Set(requested)] : discovered, process.env.NEO_TEST_POSTGRES_SHARD);
  if (!files.length) throw new Error("No PostgreSQL test files found");

  const base = new URL(process.env.NEO_TEST_POSTGRES_URL || process.env.POSTGRES_DATABASE_URL
    || "postgresql://neo:neo@127.0.0.1:5432/neo_test");
  if (!["postgres:", "postgresql:"].includes(base.protocol)
      || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
      || !/^\/neo_test(?:_[a-z0-9_]+)?$/.test(base.pathname) || base.search) {
    throw new Error("Use a loopback PostgreSQL test URL named neo_test or neo_test_<suffix> without query parameters");
  }
  const adminUrl = new URL(base);
  adminUrl.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: adminUrl.href });
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  admin.on("error", (error) => stop.abort(error));
  const created: string[] = [];
  // Every test database is a copy of this one, so the migrations run once instead of once per test.
  // A runner started by a test must build its own template, not copy the outer one.
  delete process.env.NEO_TEST_POSTGRES_TEMPLATE;
  const template = `neo_test_tpl_${randomUUID().slice(0, 8)}`;
  const start = performance.now();
  try {
    await admin.connect();
    const shards = partition(files, workers);
    if (shards.length > 1) {
      const { rows: [settings] } = await admin.query("SHOW max_locks_per_transaction");
      const minimum = 256 * shards.length;
      if (Number(settings.max_locks_per_transaction) < minimum) {
        throw new Error(`Set PostgreSQL max_locks_per_transaction to at least ${minimum} for ${shards.length} workers, then restart PostgreSQL`);
      }
    }

    await admin.query(`CREATE DATABASE "${template}"`);
    created.push(template);
    await migrateTemplate(new URL(`/${template}`, base).href);
    await admin.query(`ALTER DATABASE "${template}" WITH ALLOW_CONNECTIONS false`);

    const results = await Promise.allSettled(shards.map(async (shard, index) => {
      const label = `pg ${index + 1}`;
      const name = `neo_test_shard_${randomUUID().replaceAll("-", "")}`;
      stop.signal.throwIfAborted();
      await admin.query(`CREATE DATABASE "${name}"`);
      created.push(name);
      stop.signal.throwIfAborted();
      const url = new URL(base);
      url.pathname = `/${name}`;
      const env = {
        ...process.env,
        NEO_TEST_POSTGRES_URL: url.href,
        POSTGRES_DATABASE_URL: url.href,
        DATABASE_URL: url.href,
        NEO_TEST_POSTGRES_TEMPLATE: template,
        // The slice is already chosen; a test that starts the runner again must see all of its own files.
        NEO_TEST_POSTGRES_SHARD: undefined,
      };
      console.log(`[${label}] ${shard.length} files on ${name}`);
      await runPostgresMigrations(url.href);
      return runWorker(shard, env, label, stop.signal);
    }));
    stop.signal.throwIfAborted();
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "PostgreSQL test shards failed");
    console.log(`PostgreSQL suite: ${results.reduce((total, result) => total + (result.status === "fulfilled" ? result.value : 0), 0)} tests in ${files.length} files, ${results.length} workers, ${((performance.now() - start) / 1000).toFixed(2)}s`);
  } finally {
    try {
      await admin.end();
      if (created.length) {
        // Use a fresh connection so a lost admin session cannot strand the worker databases.
        const cleanup = new pg.Client({ connectionString: adminUrl.href });
        cleanup.on("error", (error) => console.error("PostgreSQL cleanup connection failed", error));
        try {
          await cleanup.connect();
          // Tests that stopped before closing leave their copies behind.
          const { rows } = await cleanup.query("SELECT datname FROM pg_database WHERE shobj_description(oid, 'pg_database') = $1", [template]);
          created.push(...rows.map((row) => String(row.datname)));
          const drops = await Promise.allSettled(created.map((name) => cleanup.query(`DROP DATABASE "${name}" WITH (FORCE)`)));
          const failures = drops.filter((result) => result.status === "rejected");
          if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "PostgreSQL shard cleanup failed");
        } finally {
          await cleanup.end();
        }
      }
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      stop.signal.throwIfAborted();
    }
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
