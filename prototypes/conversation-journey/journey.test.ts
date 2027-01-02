// Needs the test PostgreSQL server (BENCH_POSTGRES) and psql. No model: decisions are scripted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { judge } from "./journey";
import { tools } from "./router";

test("a check cannot pass because the thing it is about never happened", () => {
  const home = { area: "Karsana", rent: "250000000", status: "draft" };
  const never = judge(7, { homes: [home], items: [], reminders: [] }, "ok");
  assert.match(never.join(), /saved, then cancelled/);
  assert.deepEqual(judge(7, { homes: [home], items: [{ state: "cancelled", requirements: "running shoes" }], reminders: [] }, "ok"), []);
  assert.notDeepEqual(judge(2, { homes: [], items: [{ state: "draft", requirements: "running shoes" }], reminders: [] }, ""), []);
});

test("the capability contract in the report is the one the prototype runs", () => {
  const report = readFileSync(new URL("../../docs/research/NEO_CONVERSATION_FRAMEWORKS.md", import.meta.url), "utf8");
  const written = [...report.matchAll(/^\| `([a-z_]+)` \| ([^|]*) \|/gm)]
    .map(([, name, args]) => `${name}(${[...args!.matchAll(/`([a-z_]+): (string|integer)`/g)].map(([, key, type]) => `${key}:${type}`).join()})`);
  assert.deepEqual(written, tools.map(({ function: f }) =>
    `${f.name}(${Object.entries(f.parameters.properties).map(([key, value]) => `${key}:${(value as { type: string }).type}`).join()})`));
});

test("both routing arms complete every step, survive a restart and recover from a killed worker", () => {
  const out = join(mkdtempSync(join(tmpdir(), "journey-")), "results.jsonl");
  execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("bench.ts", import.meta.url))],
    { stdio: "ignore", env: { ...process.env, BENCH_OUT: out, BENCH_ARMS: "router,langgraph", SCRIPTED: "1", BENCH_PREFIX: "journey_test" } });
  const rows = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 2 * 3 * 9);
  assert.deepEqual(rows.filter((r) => r.failures.length).map((r) => `${r.arm} ${r.variant}.${r.step}: ${r.failures}`), []);
  // The last step ran in another process than the first.
  assert.equal(new Set(rows.filter((r) => r.arm === "router" && r.variant === 0).map((r) => r.pid)).size, 2);
  const faults = JSON.parse(readFileSync(out.replace(/\.jsonl$/, ".faults.json"), "utf8"));
  assert.equal(faults.length, 4);
  for (const fault of faults) assert.ok(fault.died && fault.recovered && !fault.failures.length && fault.reminders === 1, JSON.stringify(fault));
});
