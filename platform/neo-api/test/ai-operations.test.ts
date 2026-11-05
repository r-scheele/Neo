import assert from "node:assert/strict";
import test from "node:test";

import {
  AiOperationalContractError,
  conversationOutcomeCostReport,
  modelUsageCost,
  selectCompatiblePlannerRoute,
  type PlannerRoute,
} from "../src/shared/ai-operations";
import type { AppDatabase } from "../src/shared/db";

const routes: PlannerRoute[] = [
  {
    name: "primary",
    provider: "openai",
    model: "primary-model",
    promptVersion: "prompt-v1",
    schemaVersion: "schema-v1",
    toolRegistryVersion: "tools-v1",
    status: "qualified",
    supportsStructuredOutput: true,
    maximumInputTokens: 32_000,
    estimatedCostUsdPerTurn: 0.02,
  },
  {
    name: "compatible-fallback",
    provider: "openai",
    model: "fallback-model",
    promptVersion: "prompt-v1",
    schemaVersion: "schema-v1",
    toolRegistryVersion: "tools-v1",
    status: "qualified",
    supportsStructuredOutput: true,
    maximumInputTokens: 16_000,
    estimatedCostUsdPerTurn: 0.01,
  },
  {
    name: "deterministic-safe-path",
    provider: "local",
    model: "deterministic",
    promptVersion: "prompt-v1",
    schemaVersion: "schema-v1",
    toolRegistryVersion: "tools-v1",
    status: "safe_fallback",
    supportsStructuredOutput: true,
    maximumInputTokens: 8_000,
    estimatedCostUsdPerTurn: 0,
  },
];

test("planner routing uses only contract-compatible, healthy, in-budget routes", () => {
  const requirement = {
    primaryRoute: "primary",
    promptVersion: "prompt-v1",
    schemaVersion: "schema-v1",
    toolRegistryVersion: "tools-v1",
    requiresStructuredOutput: true,
    inputTokens: 2_000,
    maximumCostUsd: 0.03,
  };
  assert.equal(selectCompatiblePlannerRoute(routes, requirement).name, "primary");
  assert.equal(selectCompatiblePlannerRoute(routes, { ...requirement, unavailableRoutes: ["primary"] }).name, "compatible-fallback");
  assert.equal(selectCompatiblePlannerRoute(routes, { ...requirement, maximumCostUsd: 0 }).name, "deterministic-safe-path");
  assert.throws(
    () => selectCompatiblePlannerRoute(routes, { ...requirement, schemaVersion: "incompatible-v1" }),
    (error) => error instanceof AiOperationalContractError && error.code === "no_compatible_route",
  );
});

test("usage cost distinguishes cached input tokens", () => {
  assert.equal(modelUsageCost(
    { inputTokens: 1_000_000, cachedInputTokens: 250_000, outputTokens: 100_000 },
    { provider: "openai", model: "qualified-model", inputUsdPerMillionTokens: 2, cachedInputUsdPerMillionTokens: 0.5, outputUsdPerMillionTokens: 8 },
  ), 2.425);
});

test("outcome cost joins replay usage to durable user-visible lifecycle outcomes", async () => {
  const db = {
    async query(sql: string) {
      if (sql.includes("conversation_replay_envelopes")) {
        return [{
          decision_id: "decision-1",
          envelope_json: JSON.stringify({
            versions: { plannerProvider: "openai", plannerModel: "qualified-model" },
            metrics: { inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 200, totalTokens: 1_200 },
          }),
        }];
      }
      return [{
        trace_id: "trace-1",
        outcome: "completed",
        metadata_json: JSON.stringify({ decisionId: "decision-1" }),
      }];
    },
  } as unknown as AppDatabase;
  const report = await conversationOutcomeCostReport(db, {
    from: "2026-07-01T00:00:00.000Z",
    to: "2026-08-01T00:00:00.000Z",
    pricing: [{
      provider: "openai",
      model: "qualified-model",
      inputUsdPerMillionTokens: 2,
      cachedInputUsdPerMillionTokens: 0.5,
      outputUsdPerMillionTokens: 8,
    }],
  });

  assert.equal(report.outcomes, 1);
  assert.equal(report.successfulOutcomes, 1);
  assert.equal(report.unpricedOutcomes, 0);
  assert.equal(report.lines[0]?.cachedInputTokens, 400);
  assert.equal(report.costPerSuccessfulOutcomeUsd, report.totalCostUsd);
});
