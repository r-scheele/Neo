import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { partition, runWorker, slice, testGlobs } from "../scripts/test-postgres-sharded";

test("PostgreSQL shards cover the serial suite once and keep fixed resources together", () => {
  const serial = JSON.parse(readFileSync("package.json", "utf8")).scripts["test:postgres"];
  assert.deepEqual(testGlobs, [...serial.matchAll(/"([^"]+\.test\.ts)"/g)].map((match) => match[1]));
  const files = [...new Set(globSync(testGlobs))].sort();
  assert.ok(files.some((file) => file.startsWith("../../whatsapp/")));
  const shards = partition(files, 4);
  assert.equal(shards.length, 4);
  assert.ok(shards.every((shard) => shard.length > 0));
  assert.deepEqual(shards.flat().sort(), files);
  assert.deepEqual(partition([...files].reverse(), 4), shards);
  const fixed = shards.find((shard) => shard.includes("test/whatsapp-lab.test.ts"));
  for (const file of ["neo-core-application-verification-privacy", "neo-core-booking-worker", "neo-core-browser-runtime"]) {
    assert.ok(fixed?.includes(`test/${file}.test.ts`));
  }
});

test("CI slices cover every file exactly once", () => {
  const files = [...new Set(globSync(testGlobs))].sort();
  const slices = [1, 2, 3, 4].map((index) => slice(files, `${index}/4`));
  assert.deepEqual(slices.flat().sort(), files);
  assert.deepEqual(slice(files, undefined), files);
  for (const bad of ["0/4", "5/4", "1", "a/b"]) assert.throws(() => slice(files, bad), /such as 1\/4/);
});

test("an untouched test schema is copied from the template and a second connection finds it", {
  skip: !process.env.NEO_TEST_POSTGRES_TEMPLATE && "only the sharded runner provides a template database",
}, async () => {
  const db = openTestDatabase();
  let peer: AppDatabase | undefined;
  try {
    await runMigrations(db);
    const here = await db.queryOne<{ database: string; schema: string }>("SELECT current_database() AS database, current_schema() AS schema");
    assert.match(here!.database, /^neo_test_copy_/);
    // Functions that pin their schema by name have to follow the rename.
    const stale = await db.query("SELECT proname FROM pg_proc WHERE array_to_string(proconfig, ',') LIKE '%neo_template%'");
    assert.deepEqual(stale, []);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema: here!.schema, dropSchemaOnClose: false });
    assert.deepEqual(await peer.queryOne("SELECT current_database() AS database, current_schema() AS schema"), here);
  } finally {
    await peer?.close();
    await db.close();
  }
});

test("PostgreSQL shards reject failures, crashes and missing file completions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "neo-pg-shard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = (name: string, source: string) => {
    const path = join(dir, `${name}.test.mjs`);
    writeFileSync(path, source);
    return path;
  };
  const pass = fixture("pass", 'import test from "node:test"; test("passed", () => {});');
  const fail = fixture("fail", 'import test from "node:test"; test("failed", () => { throw new Error("fixture"); });');
  const crash = fixture("crash", 'process.kill(process.pid, "SIGKILL");');
  const empty = fixture("empty", "");
  const run = (...files: string[]) => runWorker(files, process.env, "fixture");

  assert.equal(await run(pass), 1);
  await assert.rejects(run(fail), /exited with 1/);
  await assert.rejects(run(crash), /exited with 1/);
  await assert.rejects(run(), /no assigned test files/);
  await assert.rejects(run(empty), /missing: .*empty\.test\.mjs/);
  await assert.rejects(run(pass, empty), /missing: .*empty\.test\.mjs/);
});

test("the PostgreSQL runner exits non-zero when one of its workers fails", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "neo-pg-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "db", "migrations"), { recursive: true });
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "test", "pass.test.ts"), 'import test from "node:test"; test("passed", () => {});');
  writeFileSync(join(dir, "test", "fail.test.ts"), 'import test from "node:test"; test("failed", () => { throw new Error("fixture"); });');

  // Lower-capacity databases can still exercise the serial failure path.
  const db = new pg.Client({ connectionString: testPostgresDatabaseUrl() });
  await db.connect();
  let workers: string;
  try {
    const { rows: [settings] } = await db.query("SHOW max_locks_per_transaction");
    workers = Number(settings.max_locks_per_transaction) >= 512 ? "2" : "1";
  } finally {
    await db.end();
  }
  const script = fileURLToPath(new URL("../scripts/test-postgres-sharded.ts", import.meta.url));
  const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), script], {
    cwd: dir,
    env: { ...process.env, NEO_TEST_POSTGRES_WORKERS: workers, NEO_TEST_POSTGRES_SHARD: undefined, NODE_TEST_CONTEXT: undefined },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /✔ passed/);
  assert.match(child.stdout, /✖ failed/);
  if (workers === "2") assert.match(child.stdout, /\[pg 2\] 1 files on/);
  assert.match(child.stderr, /PostgreSQL test shards failed/);
});
