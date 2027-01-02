import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { assistantQualityTranscriptFixtures } from "../benchmarks/assistant-quality/v1/transcripts";
import {
  ASSISTANT_BENCHMARK_SCHEMA_VERSION,
  runAssistantQualityBenchmark,
  validateAssistantTranscriptFixtures,
} from "../src/shared/assistant-quality-benchmark";
import { DIALOGUE_POLICY_VERSION, SEMANTIC_TURN_DELTA_VERSION } from "../src/shared/conversation-policy";
import { GROUNDED_RESPONSE_COMPOSER_VERSION } from "../src/shared/conversation-response";

test("AQ3 transcript fixtures completely describe every benchmark turn", () => {
  assert.deepEqual(validateAssistantTranscriptFixtures(assistantQualityTranscriptFixtures), []);
  assert.ok(assistantQualityTranscriptFixtures.length >= 6);
  assert.ok(assistantQualityTranscriptFixtures.every((fixture) => fixture.turns.length >= 2));
  assert.ok(assistantQualityTranscriptFixtures.some((fixture) => fixture.tags.includes("no_result_recovery")));
  assert.ok(assistantQualityTranscriptFixtures.some((fixture) => fixture.tags.includes("goal_switch")));
  assert.ok(assistantQualityTranscriptFixtures.some((fixture) => fixture.tags.includes("correction")));
  assert.ok(assistantQualityTranscriptFixtures.every((fixture) => fixture.turns.every((turn) => turn.recordedPlannerOutput.semanticDelta)));
});

test("AQ3 benchmark runs policy and grounded composition through the flagged runtime without writes or provider calls", async () => {
  const report = await runAssistantQualityBenchmark(assistantQualityTranscriptFixtures);

  assert.equal(report.schemaVersion, ASSISTANT_BENCHMARK_SCHEMA_VERSION);
  assert.equal(report.baseline.runtime, "current-whatsapp-runtime");
  assert.equal(report.baseline.plannerMode, "recorded-production-output");
  assert.equal(report.metrics.totalScoredTurns, assistantQualityTranscriptFixtures.reduce((sum, fixture) => sum + fixture.turns.length, 0));
  assert.equal(report.metrics.unintendedWriteRate, 0);
  assert.equal(report.metrics.correctToolRate, 1);
  assert.equal(report.metrics.groundedClaimRate, 1);
  assert.equal(report.metrics.noResultRecoveryRate, 1);
  assert.equal(report.metrics.staleConstraintCarryoverRate, 0);
  assert.equal(report.metrics.unnecessaryClarificationRate, 0);
  assert.ok(report.turns.every((turn) => turn.actual.semanticDelta?.schemaVersion === SEMANTIC_TURN_DELTA_VERSION));
  assert.ok(report.turns.every((turn) => turn.actual.dialoguePolicyVersion === DIALOGUE_POLICY_VERSION));
  assert.ok(report.turns.every((turn) => turn.actual.dialoguePolicyApplied));
  assert.ok(report.turns.every((turn) => turn.actual.dialoguePolicyRejections.length === 0));
  assert.ok(report.turns.every((turn) => turn.actual.responseComposition?.version === GROUNDED_RESPONSE_COMPOSER_VERSION));
  assert.ok(report.turns.every((turn) => turn.actual.responseComposerVersion === GROUNDED_RESPONSE_COMPOSER_VERSION));
  assert.ok(report.turns.every((turn) => turn.actual.responseComposition?.groundedFacts.length));
  assert.ok(report.turns.every((turn) => turn.actual.responseComposition?.nextStep));

  const motivatingCase = report.turns.find((turn) => turn.fixtureId === "relax-failed-price-ceiling" && turn.turnId === "recovery-follow-up");
  assert.ok(motivatingCase);
  assert.equal(motivatingCase.pass, true);
  assert.equal(motivatingCase.expected.dialogue.constraints.some((constraint) => constraint.operation === "relax"), true);
  assert.equal(motivatingCase.actual.nextState.buyer.maximumPriceNaira, undefined);
  assert.equal(motivatingCase.actual.ordersCreated, 0);
  assert.equal(motivatingCase.actual.paymentsCreated, 0);
});
