// Needs a PostgreSQL server on 127.0.0.1 in FW_TEST_SERVER (a URL ending in an existing database). It makes its own databases and removes them.
import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { claim, onThisMachine } from "./benchmark-database";
const server = process.env.FW_TEST_SERVER && onThisMachine(process.env.FW_TEST_SERVER, "FW_TEST_SERVER");
test("the database must be on this machine", async () => { await assert.rejects(claim("postgres://u:p@db.example.test:5432/neo", "native", "1"), /FW_DB must be a database on 127\.0\.0\.1/);
  for (const url of ["postgres://u:p@db.example.test:5432/postgres", "postgres://u:p@127.0.0.1:5432/postgres?host=db.example.test", "postgres://127.0.0.1:1@db.example.test:5432/postgres"]) assert.throws(() => onThisMachine(url, "FW_TEST_SERVER"), /FW_TEST_SERVER must be/); });
test("the restart test writes only to a database it found empty, for the same arm, one step at a time", { skip: !server && "FW_TEST_SERVER is not set" }, async (t) => {
  const admin = new pg.Client(server); await admin.connect(); let n = 0; const made: string[] = [];
  t.after(async () => { for (const name of made) await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); });
  const fresh = async (sql = "") => { const name = `framework_benchmark_test_${process.pid}_${n++}`; await admin.query(`CREATE DATABASE ${name}`); made.push(name);
    const url = server!.replace(/\/\w+$/, "/" + name), db = new pg.Client(url); await db.connect(); if (sql) await db.query(sql); t.after(() => db.end().catch(() => undefined)); db.on("error", () => undefined); return { url, db }; };
  const rows = async (db: pg.Client) => (await db.query("SELECT (SELECT count(*)::int FROM information_schema.tables WHERE table_schema = 'public') AS tables, (SELECT state FROM turns) AS state")).rows[0];

  const theirs = await fresh("CREATE TABLE turns (chat text PRIMARY KEY, state text); INSERT INTO turns VALUES ('person-1', 'theirs')");
  await assert.rejects(claim(theirs.url, "native", "1"), /not empty/); await assert.rejects(claim(theirs.url, "native", "2"), /not this benchmark's/);
  // Having a table of the right name proves nothing.
  await theirs.db.query("CREATE TABLE framework_benchmark (arm text)"); await assert.rejects(claim(theirs.url, "native", "2"), /not the one step 1 left/);
  await theirs.db.query("INSERT INTO framework_benchmark VALUES ('native')"); await assert.rejects(claim(theirs.url, "native", "2"), /not the one step 1 left/);
  assert.deepEqual(await rows(theirs.db), { tables: 2, state: "theirs" });

  const ours = await fresh(), first = await claim(ours.url, "native", "1"); await first.db.query("CREATE TABLE turns (chat text PRIMARY KEY, state text)");
  await assert.rejects(claim(ours.url, "native", "2"), /in use/); await first.seal(); await first.db.end();
  await assert.rejects(claim(ours.url, "native", "1"), /not empty/); await assert.rejects(claim(ours.url, "mastra", "2"), /not the one step 1 left/);
  await (await claim(ours.url, "native", "2")).db.end();
  await ours.db.query("CREATE TABLE somebody_elses (id int)"); await assert.rejects(claim(ours.url, "native", "3"), /not the one step 1 left/);
});
