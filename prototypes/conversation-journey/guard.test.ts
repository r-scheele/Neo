// The runner creates and drops databases, so these prove what it refuses. Nothing here can reach a real database:
// psql is a stand-in that only records its arguments, and the server address is a closed loopback port.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Databases, assertLocalEnvironment, choices, databaseServer, modelUrl, prefix, runDatabase } from "./guard";

test("only a literal loopback address with a port is accepted", () => {
  assert.equal(databaseServer("postgresql://neo:neo@127.0.0.1:5549"), "postgresql://neo:neo@127.0.0.1:5549");
  assert.equal(modelUrl("http://127.0.0.1:8123/v1"), "http://127.0.0.1:8123/v1");
  for (const url of ["postgresql://neo@db.example.com:5432", "postgresql://neo@localhost:5432", "postgresql://127.0.0.1",
    "postgresql://neo@127.0.0.1:5549?host=db.example.com", "postgresql://neo@127.0.0.1:5549/postgres",
    "postgresql://neo@127.0.0.1.example.com:5432", "postgresql://127.0.0.1:5432@db.example.com:5432", "postgresql://127.0.0.1:99999"])
    assert.throws(() => databaseServer(url), url);
  for (const url of ["http://api.example.com/v1", "https://127.0.0.1:8123/v1", "http://127.0.0.1/v1",
    "http://127.0.0.1:8123@example.com/v1", "http://127.0.0.1:8123/v1?to=example.com"]) assert.throws(() => modelUrl(url), url);
  assert.ok(runDatabase("postgresql://neo:neo@127.0.0.1:5549/journey_0123456789ab_router_0"));
  for (const name of ["postgres", "neo", "journey_router_0"])
    assert.throws(() => runDatabase("postgresql://neo:neo@127.0.0.1:5549/" + name), name);
});

test("inherited settings that could send a connection elsewhere are refused", () => {
  assert.doesNotThrow(() => assertLocalEnvironment({ PGPASSWORD: "neo", DATABASE_URL: "postgresql://neo@127.0.0.1:5549/x" }));
  for (const env of [{ PGHOST: "db.example.com" }, { PGHOSTADDR: "10.0.0.1" }, { PGSERVICE: "prod" }, { PGSERVICEFILE: "/x" },
    { DATABASE_URL: "postgresql://neo@db.example.com:5432/neo" }, { NEO_TEST_POSTGRES_URL: "postgresql://neo@10.0.0.1:5432/neo" },
    { AI_DRAFT_BASE_URL: "https://api.example.com/v1" }, { NEO_TEST_POSTGRES_TEMPLATE: "neo" }, { NODE_USE_ENV_PROXY: "1" },
    { NODE_OPTIONS: "--use-env-proxy" }]) assert.throws(() => assertLocalEnvironment(env), JSON.stringify(env));
});

test("tracing to an outside service is refused", () => {
  for (const env of [{ LANGSMITH_TRACING: "true" }, { LANGSMITH_API_KEY: "x" }, { LANGCHAIN_TRACING_V2: "true" }, { LANGCHAIN_ENDPOINT: "https://api.example.com" },
    { LANGFUSE_SECRET_KEY: "x" }, { OTEL_EXPORTER_OTLP_ENDPOINT: "https://api.example.com" }]) assert.throws(() => assertLocalEnvironment(env), JSON.stringify(env));
  assert.doesNotThrow(() => assertLocalEnvironment({ LANGSMITH_TRACING: "false", LANGCHAIN_TRACING_V2: "false" }));
});

test("arms, wordings and prefixes come from closed sets", () => {
  assert.deepEqual(choices("router,current", ["current", "router"], "arms"), ["router", "current"]);
  for (const value of ["", "router,router", "router;drop", "other"]) assert.throws(() => choices(value, ["current", "router"], "arms"), value);
  assert.equal(prefix("journey_test"), "journey_test");
  for (const value of ["", "Journey", "a-b", 'a"; drop database neo; --', "a".repeat(30)]) assert.throws(() => prefix(value), value);
});

test("cleanup drops only what this run created", () => {
  const sql: string[] = [];
  const databases = new Databases((statement) => { if (statement.includes("taken")) throw new Error("already exists"); sql.push(statement); });
  databases.create("mine_one");
  assert.throws(() => databases.create("taken"));
  databases.create("mine_two", "mine_one");
  databases.dropAll();
  databases.dropAll();
  assert.deepEqual(sql, ["create database mine_one", "create database mine_two template mine_one",
    "drop database mine_two with (force)", "drop database mine_one with (force)"]);
});

function bench(env: Record<string, string>, psqlExit = 0) {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  writeFileSync(join(dir, "psql"), `#!/bin/sh\nfor last; do :; done\nprintf '%s\\n' "$last" >> "${dir}/calls"\nexit ${psqlExit}\n`);
  chmodSync(join(dir, "psql"), 0o755);
  const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("bench.ts", import.meta.url))],
    { env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, BENCH_POSTGRES: "postgresql://neo:neo@127.0.0.1:1", ...env }, timeout: 120_000 });
  const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
  return { status: result.status, calls, dir };
}

test("the runner refuses bad input before it touches a database", () => {
  for (const env of [{ BENCH_POSTGRES: "postgresql://neo@db.example.com:5432" }, { BENCH_PREFIX: "x;y" }, { BENCH_ARMS: "router,evil" },
    { BENCH_VARIANTS: "0,9" }, { MODEL_URL: "http://example.com/v1" }, { PGHOSTADDR: "10.0.0.1" }, { LANGSMITH_TRACING: "true" }] as Record<string, string>[]) {
    const run = bench(env);
    assert.notEqual(run.status, 0, JSON.stringify(env));
    assert.deepEqual(run.calls, [], JSON.stringify(env));
  }
});

test("an existing output file, or a link to one, is left as it was", () => {
  const dir = mkdtempSync(join(tmpdir(), "guard-out-"));
  writeFileSync(join(dir, "kept.jsonl"), "kept");
  writeFileSync(join(dir, "other.faults.json"), "kept");
  symlinkSync(join(dir, "kept.jsonl"), join(dir, "link.jsonl"));
  for (const name of ["kept.jsonl", "link.jsonl", "other.jsonl"]) {
    const run = bench({ BENCH_OUT: join(dir, name) });
    assert.notEqual(run.status, 0, name);
    assert.deepEqual(run.calls, [], name);
  }
  assert.equal(readFileSync(join(dir, "kept.jsonl"), "utf8"), "kept");
  assert.equal(readFileSync(join(dir, "other.faults.json"), "utf8"), "kept");
});

test("a database that could not be created is never dropped, and one that was is dropped after a failure", () => {
  const refused = bench({}, 1);
  assert.notEqual(refused.status, 0);
  assert.equal(refused.calls.length, 1);
  assert.match(refused.calls[0]!, /^create database journey_[0-9a-f]{12}_template$/);
  // The stand-in "creates" the template, then migrating it fails because nothing listens on the port.
  const failed = bench({});
  assert.notEqual(failed.status, 0);
  const name = failed.calls[0]!.replace("create database ", "");
  assert.deepEqual(failed.calls, [`create database ${name}`, `drop database ${name} with (force)`]);
  assert.notEqual(refused.calls[0], failed.calls[0]);
});

test("a model request that is redirected fails without following", async () => {
  let followed = 0;
  const target = createServer((_, response) => { followed++; response.end("{}"); }).listen(0, "127.0.0.1");
  const first = createServer((_, response) => { response.writeHead(307, { location: `http://127.0.0.1:${(target.address() as any).port}/` }); response.end(); })
    .listen(0, "127.0.0.1");
  await Promise.all([target, first].map((s) => new Promise((done) => s.once("listening", done))));
  process.env.MODEL_URL = `http://127.0.0.1:${(first.address() as any).port}/v1`;
  await import("./model");
  await assert.rejects(fetch(process.env.MODEL_URL + "/chat/completions", { method: "POST", body: "{}" }));
  await assert.rejects(fetch(process.env.MODEL_URL + "x/chat"), /only call the local model/);
  assert.equal(followed, 0);
  target.close(); first.close();
});
