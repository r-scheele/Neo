import assert from "node:assert/strict";
import test from "node:test";

import {
  buildOutcomeFunnelReport,
  evaluateOutcomeReleaseThresholds,
  type OutcomeLifecycleObservation,
} from "../src/shared/outcome-funnels";

test("outcome funnel identifies completion, invisible abandonment, recovery, and first failure layer", () => {
  const observations: OutcomeLifecycleObservation[] = [
    event("trace-1", "session-1", "plan", "started", "conversation.requested", "2026-07-28T00:00:00.000Z", { scenarioId: "B01" }),
    event("trace-1", "session-1", "policy", "completed", "conversation.validated", "2026-07-28T00:00:01.000Z", { scenarioId: "B01" }),
    event("trace-1", "session-1", "tool", "blocked", "conversation.executed", "2026-07-28T00:00:02.000Z", { scenarioId: "B01" }),
    event("trace-1", "session-1", "response", "blocked", "conversation.user_visible_missing", "2026-07-28T00:00:03.000Z", { scenarioId: "B01", state: "buyer_no_result" }),
    event("trace-2", "session-1", "plan", "started", "conversation.requested", "2026-07-28T00:01:00.000Z", { scenarioId: "B01" }),
    event("trace-2", "session-1", "policy", "completed", "conversation.validated", "2026-07-28T00:01:01.000Z", { scenarioId: "B01" }),
    event("trace-2", "session-1", "tool", "completed", "conversation.executed", "2026-07-28T00:01:02.000Z", { scenarioId: "B01" }),
    event("trace-2", "session-1", "response", "completed", "conversation.user_visible", "2026-07-28T00:01:03.000Z", { scenarioId: "B01", state: "buyer_discovery_results" }),
    event("trace-3", undefined, "plan", "started", "conversation.requested", "2026-07-28T00:00:00.000Z", { scenarioId: "X12" }),
  ];
  const report = buildOutcomeFunnelReport(observations, {
    from: "2026-07-28T00:00:00.000Z",
    to: "2026-07-29T00:00:00.000Z",
    now: "2026-07-28T01:00:00.000Z",
    abandonmentAfterMs: 30 * 60_000,
  });

  assert.equal(report.completed, 1);
  assert.equal(report.blocked, 1);
  assert.equal(report.abandoned, 1);
  assert.equal(report.recoveryAttempts, 1);
  assert.equal(report.recoverySuccesses, 1);
  assert.equal(report.noResultRecoveries, 1);
  assert.equal(report.traces.find((trace) => trace.traceId === "trace-1")?.firstFailureLayer, "tool");
  assert.equal(report.scenarioResults.find((scenario) => scenario.scenarioId === "B01")?.completed, 1);
});

test("release thresholds combine deterministic correctness with usefulness outcomes", () => {
  const report = buildOutcomeFunnelReport([
    event("trace-1", "session-1", "plan", "started", "conversation.requested", "2026-07-28T00:00:00.000Z", {}),
    event("trace-1", "session-1", "policy", "completed", "conversation.validated", "2026-07-28T00:00:01.000Z", {}),
    event("trace-1", "session-1", "response", "completed", "conversation.user_visible", "2026-07-28T00:00:02.000Z", { state: "buyer_results" }),
  ], {
    from: "2026-07-28T00:00:00.000Z",
    to: "2026-07-29T00:00:00.000Z",
    now: "2026-07-28T01:00:00.000Z",
  });
  assert.deepEqual(evaluateOutcomeReleaseThresholds(report, {
    minimumCompletionRate: 1,
    minimumRecoverySuccessRate: 1,
    maximumInvisibleFailures: 0,
    maximumContractViolations: 0,
  }), { pass: true, reasons: [] });
  assert.equal(evaluateOutcomeReleaseThresholds(report, {
    minimumCompletionRate: 1.1,
    minimumRecoverySuccessRate: 1,
    maximumInvisibleFailures: 0,
    maximumContractViolations: 0,
  }).pass, false);
});

function event(
  traceId: string,
  sessionId: string | undefined,
  stage: OutcomeLifecycleObservation["stage"],
  outcome: OutcomeLifecycleObservation["outcome"],
  code: string,
  occurredAt: string,
  metadata: Record<string, unknown>,
): OutcomeLifecycleObservation {
  return { traceId, ...(sessionId ? { sessionId } : {}), stage, outcome, code, occurredAt, metadata };
}
