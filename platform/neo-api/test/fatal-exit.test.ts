import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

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
