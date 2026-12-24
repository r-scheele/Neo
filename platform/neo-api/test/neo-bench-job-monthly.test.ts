import assert from "node:assert/strict";
import test from "node:test";
import { benchBefore, benchCostNgn } from "../scripts/fixtures/bench-job-monthly";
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
