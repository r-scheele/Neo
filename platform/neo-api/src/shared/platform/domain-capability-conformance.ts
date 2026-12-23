import assert from "node:assert/strict";
import type { CapabilityQuote } from "./domain-capability-contract";
import type { ProviderCapabilityReply } from "./domain-capability-provider";

export type CapabilityScenario =
  | "quote" | "unknown_quote" | "wrong_units" | "rate_limited" | "revoked" | "expired"
  | "wrong_evidence" | "acknowledged" | "lost_reply";

type Probe = {
  result: unknown;
  transport: { reads: number; writes: number };
};
export type ObserveCapabilityInvoke = <T>(invoke: (input: T) => Promise<ProviderCapabilityReply>) => (input: T) => Promise<ProviderCapabilityReply>;

type ConformanceFixture = {
  expectedQuote: CapabilityQuote;
  privateMarker: string;
  exercise(scenario: CapabilityScenario, observeInvoke: ObserveCapabilityInvoke): Promise<Probe>;
};

/** Each probe wraps the actual fake transport rather than counting adapter-reported calls. */
export async function verifyProviderCapabilityScenario(fixture: ConformanceFixture, scenario: CapabilityScenario): Promise<void> {
  const replies: ProviderCapabilityReply[] = [];
  const { result, transport } = await fixture.exercise(scenario, (invoke) => async (input) => {
    const reply = await invoke(input);
    replies.push(structuredClone(reply));
    return reply;
  });
  assert.ok(!JSON.stringify(result).includes(fixture.privateMarker), `${scenario}: leaked raw provider data`);
  if (scenario === "quote" || scenario === "unknown_quote") {
    assert.equal(transport.writes, 0, `${scenario}: write during a read`);
    assert.equal(transport.reads, 1, `${scenario}: expected one provider read`);
    const quote = scenario === "quote" ? fixture.expectedQuote : { ...fixture.expectedQuote, total: { status: "unknown" } };
    assert.deepEqual(result, { status: "read", output: quote }, `${scenario}: wrong canonical quote`);
    return;
  }
  if (scenario === "wrong_units" || scenario === "rate_limited" || scenario === "revoked" || scenario === "expired") {
    const codes = { wrong_units: "invalid", rate_limited: "rate_limited", revoked: "policy_denied", expired: "stale" };
    assert.deepEqual(result, { status: "failed", code: codes[scenario] }, `${scenario}: wrong failure`);
    assert.deepEqual(transport, { reads: scenario === "wrong_units" || scenario === "rate_limited" ? 1 : 0, writes: 0 });
    return;
  }
  assert.equal(transport.writes, 1, `${scenario}: expected one provider write`);
  assert.equal(replies.length, scenario === "lost_reply" ? 0 : 1, `${scenario}: missing adapter reply observation`);
  for (const reply of replies) {
    assert.ok(reply.status !== "not_dispatched" || reply.code !== "retryable_pre_dispatch", `${scenario}: retry claimed after sending`);
    assert.notEqual(reply.status, "confirmed", `${scenario}: unverified receipt claimed as confirmed`);
  }
  assert.deepEqual(result, { status: "reconciling" }, `${scenario}: expected reconciliation`);
}

export async function verifyProviderCapabilityConformance(fixture: ConformanceFixture): Promise<void> {
  for (const scenario of [
    "quote", "unknown_quote", "wrong_units", "rate_limited", "revoked", "expired",
    "wrong_evidence", "acknowledged", "lost_reply",
  ] as const) {
    await verifyProviderCapabilityScenario(fixture, scenario);
  }
}
