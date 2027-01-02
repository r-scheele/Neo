import "./support/block-network";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { testPostgresDatabaseUrl } from "../src/shared/db";

// The conditions of Node's own regression test for the exit hang (nodejs/node#66171): V8 background threads that keep
// allocating, a used-up memory budget and a busy thread pool. An ordinary uncaught error then hangs every time on 24.24.0.
const underPressure = (started: boolean, open: string) => spawnSync(process.execPath, ["--stress-concurrent-allocation", "--input-type=module", "--eval", `
  import { pbkdf2, pbkdf2Sync } from "node:crypto";
  import { endOnFatalError } from ${JSON.stringify(new URL("../src/shared/fatal-exit.ts", import.meta.url).href)};
  endOnFatalError(() => ${started});
  const keep = []; for (let i = 0; i < 1e5; i++) keep.push({ i });
  const from = performance.now(); pbkdf2Sync("a", "b", 1e5, 64, "sha512");
  const iterations = Math.ceil(1e5 * 700 / (performance.now() - from));
  ${open}
  setTimeout(() => {
    pbkdf2("a", "b", iterations, 64, "sha512", () => {});
    for (let i = 0; i < 40; i++) new Array(1e5).fill(i);
    throw new Error("synthetic fatal error");
  }, 300);
`], { encoding: "utf8", timeout: 60_000 });

test("a failed start prints its error and ends with status 1 when an ordinary exit would hang", () => {
  const result = underPressure(false, "");
  assert.equal(result.error, undefined, "the process did not end");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /synthetic fatal error/);
});

test("a fatal error kills a started server, and a failed start that still holds something open", () => {
  for (const started of [true, false]) {
    const result = underPressure(started, "setInterval(() => {}, 1_000);");
    assert.equal(result.error, undefined, "the process did not end");
    assert.equal(result.signal, "SIGKILL", result.stderr);
    assert.match(result.stderr, /synthetic fatal error/);
  }
});

test("a start that fails after the database opened closes it and ends with status 1, instead of being killed later", () => {
  const { NODE_OPTIONS: _options, ...parent } = process.env;
  const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/entry/dev-server.ts", import.meta.url))], {
    env: { ...parent, APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl(), NEO_TEST_POSTGRES_SCHEMA: `neo_test_${randomUUID().replaceAll("-", "")}`,
      PORT: "0", WHATSAPP_NUMBER_ROUTES: "not a list of routes" },
    encoding: "utf8", timeout: 120_000,
  });
  assert.equal(result.error, undefined, "the process did not end");
  assert.match(result.stderr, /WHATSAPP_NUMBER_ROUTES/);
  assert.deepEqual([result.status, result.signal], [1, null], result.stderr);
});
