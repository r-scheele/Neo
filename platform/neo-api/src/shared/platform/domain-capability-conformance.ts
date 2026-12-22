import assert from "node:assert/strict";
import type { CapabilityQuote } from "./domain-capability-contract";
import type { CapabilityResult } from "./domain-capability-provider";

type Case = "quote" | "wrong_units" | "rate_limited" | "revoked" | "expired" | "wrong_evidence" | "acknowledged" | "lost_reply";

/** Adapter certification helper. Each scenario must exercise the bound capability, with isolated fixtures. */
export async function verifyProviderCapabilityConformance(fixture: {
  expectedQuote: CapabilityQuote;
  exercise(scenario: Case): Promise<{ result: CapabilityResult<unknown>; calls: number }>;
}): Promise<void> {
  const quote = await fixture.exercise("quote");
  assert.equal(quote.calls, 1);
  assert.equal(quote.result.status, "read");
  if (quote.result.status !== "read") throw new Error("Expected a canonical quote.");
  assert.deepEqual(quote.result.output, fixture.expectedQuote);

  for (const [scenario, code, calls] of [
    ["wrong_units", "invalid", 1],
    ["rate_limited", "rate_limited", 1],
    ["revoked", "policy_denied", 0],
    ["expired", "stale", 0],
  ] as const) {
    assert.deepEqual(await fixture.exercise(scenario), { result: { status: "failed", code }, calls }, scenario);
  }
  for (const [scenario, dispatch] of [
    ["wrong_evidence", "unknown"], ["acknowledged", "sent"], ["lost_reply", "unknown"],
  ] as const) {
    const { result, calls } = await fixture.exercise(scenario);
    assert.equal(calls, 1, scenario);
    assert.equal(result.status, "uncertain_outcome", scenario);
    if (result.status !== "uncertain_outcome") throw new Error("Expected a recoverable outcome.");
    assert.equal(result.dispatch, dispatch, scenario);
    assert.ok(result.targetId);
    assert.ok(result.idempotencyKey);
    if (dispatch === "sent") assert.ok(result.reference);
  }
}
