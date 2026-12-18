import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { run } from "node:test";
import { Client } from "pg";

import { neoCoreScenarios } from "../benchmarks/neo-core/v1/scenarios";
import { withNeoCoreEvaluationDigest } from "./neo-core-eval-digest";

const artifact = "artifacts/neo-core-eval-v1.json";
rmSync(artifact, { force: true });
const connectionString = process.env.NEO_TEST_POSTGRES_URL?.trim();
if (!connectionString || !/^postgres(?:ql)?:\/\//.test(connectionString)) {
  throw new Error("Set NEO_TEST_POSTGRES_URL to an isolated PostgreSQL 17 test database.");
}

const db = new Client({ connectionString, connectionTimeoutMillis: 5_000 });
try {
  await db.connect();
  const { rows: [row] } = await db.query<{ server_version_num: string }>("SHOW server_version_num");
  if (Math.floor(Number(row?.server_version_num) / 10_000) !== 17) {
    throw new Error("Neo Core evaluation requires PostgreSQL 17.");
  }
} finally {
  await db.end();
}

// Run only the mapped tests to avoid migrations for unrelated cases in the same files.
const owners = neoCoreScenarios.flatMap(({ tests }) => [...tests]);
const files = [...new Set(owners.map(([file]) => file))];
const testNamePatterns = [...new Set(owners.map(([, name]) => name))]
  .map((name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
const results = new Map<string, string>();
const testKey = (file: string, name: string) => JSON.stringify([file, name]);
let successfulRun = false;
let counts;
for await (const event of run({ files, testNamePatterns, concurrency: 1, execArgv: ["--import", "tsx"], timeout: 120_000 })) {
  if (event.type === "test:summary" && !event.data.file) {
    successfulRun = event.data.success;
    counts = event.data.counts;
  } else if (event.type === "test:pass" || event.type === "test:fail") {
    const { file, name, nesting, skip, todo } = event.data;
    if (file && nesting === 0) {
      const key = testKey(relative(process.cwd(), file), name);
      const status = skip || todo ? "skipped" : event.type === "test:pass" ? "passed" : "failed";
      results.set(key, results.has(key) ? "duplicate" : status);
    }
    if (event.type === "test:fail") console.error(`FAIL ${name}`);
  }
}

const scenarios = neoCoreScenarios.map(({ id, tests }) => ({
  id,
  tests: tests.map(([file, name]) => ({ file, name, status: results.get(testKey(file, name)) ?? "missing" })),
}));
const passed = scenarios.filter(({ tests }) => tests.every(({ status }) => status === "passed")).length;
const report = withNeoCoreEvaluationDigest(
  { schemaVersion: 1, postgresMajor: 17, success: successfulRun && passed === scenarios.length, counts, scenarios },
  join(import.meta.dirname, "../benchmarks/neo-core/v1"),
);
mkdirSync("artifacts", { recursive: true });
writeFileSync(artifact, `${JSON.stringify(report, null, 2)}\n`);
console.log(`Neo Core evaluation: ${passed}/${scenarios.length} scenarios passed. SHA-256 ${report.digest} (${artifact})`);
if (!report.success) process.exitCode = 1;
