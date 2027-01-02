import "./support/block-network";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { benchBefore, benchCostNgn, LIST_PRICE_USD, TARGET_NGN } from "../scripts/fixtures/bench-job-monthly";
import { runBenchAfter } from "../scripts/support/bench-job-monthly-run";

const billable = (operations: Awaited<ReturnType<typeof runBenchAfter>>["operations"]) => operations.filter((item) => item.billable);

for (const [optOut, before, after, attempts] of [[false, 749, 59, 60], [true, 374, 29, 29]] as const) {
  test(`bench-job-monthly-v1 ${optOut ? "opt-out" : "full month"}: ${before} messages before, ${after} after`, async () => {
    assert.equal(benchBefore(optOut).length, before);
    const run = await runBenchAfter(optOut);
    assert.equal(billable(run.operations).length, after);
    assert.equal(run.sent.length, after);
    // Full month counts one rejected attempt that was retried; the opt-out run stops before it.
    assert.equal(run.attempts, attempts);
    assert.equal(run.held.filter((item) => item === "d12:daily_report:template_unavailable").length, 1);
    assert.equal(run.held.length, optOut ? 31 : 1);
    assert.equal(new Set(run.operations.map((item) => item.sourceOperationId)).size, run.operations.length);
    assert.ok(run.operations.every((item) => /^bench-job-monthly-v1:d(0[1-9]|[12]\d|30):[a-z_]+:\d+$/.test(item.sourceOperationId)));
    if (!optOut) {
      assert.equal(benchCostNgn(run.operations, 1500).toFixed(0), "593");
      assert.equal(benchCostNgn(run.operations, 1600).toFixed(0), "632");
    }
  });
}

test("the benchmark document states the healthy month, the break-even rate and the price source", () => {
  const doc = readFileSync(new URL("../../../docs/neo-core/0545-communication-cost-benchmark.md", import.meta.url), "utf8");
  for (const days of [30, 31]) {
    // Healthy: one approval batch and one report every day.
    const usd = days * 2 * LIST_PRICE_USD.utility;
    assert.ok(doc.includes(`${days * 2} messages`), `${days}-day message count`);
    assert.ok(doc.includes(`NGN ${(usd * 1500).toFixed(0)}`), `${days}-day cost`);
    assert.ok(doc.includes(`NGN ${Math.floor(TARGET_NGN / usd).toLocaleString("en-US")} per USD`), `${days}-day break-even`);
  }
  const source = "0515-notification-policy-research.md";
  assert.ok(doc.includes(`(${source})`) && existsSync(new URL(`../../../docs/neo-core/${source}`, import.meta.url)));
  assert.match(doc.replace(/\s+/g, " "), /dated 2026-12-24[\s\S]*not been confirmed against Meta's own rate card[\s\S]*exclude tax[\s\S]*free service allowance/);
});
