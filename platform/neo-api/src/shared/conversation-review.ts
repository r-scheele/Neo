import { redactSecretsDeep } from "./secret-redaction";
import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import { loadConversationReplayTrace, replayConversationTrace, type ConversationReplayTrace } from "./conversation-replay";
import {
  pendingConversationReviewCases,
  recordConversationQualityReview,
  unreviewedConversationReviewCases,
  type ConversationQualityReview,
  type ConversationReviewCase,
} from "./conversation-state";

export const CONVERSATION_QUALITY_RUBRIC_VERSION = "neo-conversation-quality-rubric-v1" as const;
export const CONVERSATION_REGRESSION_FIXTURE_VERSION = "neo-conversation-regression-fixture-v1" as const;
export const CONVERSATION_REGRESSION_FIXTURE_BUNDLE_VERSION = "neo-conversation-regression-fixture-bundle-v1" as const;

export type ConversationRegressionFixture = {
  schemaVersion: typeof CONVERSATION_REGRESSION_FIXTURE_VERSION;
  id: string;
  source: {
    qualityReviewId: string;
    decisionId: string;
    rubricVersion: string;
    firstFailureLayer: NonNullable<ConversationQualityReview["firstFailureLayer"]>;
    failureLabels: string[];
  };
  productionTrace: ConversationReplayTrace;
  expected: unknown;
};

export type ConversationRegressionFixtureBundle = {
  schemaVersion: typeof CONVERSATION_REGRESSION_FIXTURE_BUNDLE_VERSION;
  fixtures: ConversationRegressionFixture[];
};

export type ConversationGradingSelectionReason =
  | "user_correction"
  | "repeated_failure"
  | "low_confidence_consequential"
  | "financial_workflow"
  | "support_escalation"
  | "ordinary_sample";

export type ConversationGradingPolicy = {
  ordinarySampleBasisPoints: number;
  scanLimit: number;
};

export type ConversationGradingBudget = {
  maximumProviderCalls: number;
  maximumEstimatedCostUsd: number;
  estimatedCostUsdPerReview: number;
  maximumAttemptsPerDecision: number;
};

export type ConversationQualityAssessment = Pick<
  ConversationQualityReview,
  | "understoodUser"
  | "preservedState"
  | "usedCorrectTools"
  | "unsupportedClaims"
  | "advancedTransaction"
  | "requestedUnnecessaryInformation"
  | "confirmationHandled"
  | "firstFailurePoint"
  | "firstFailureLayer"
  | "failureLabels"
  | "suggestedTestCase"
  | "proposedPromptChange"
>;

export type ConversationQualityReviewer = {
  provider: string;
  model: string;
  review(input: ConversationReviewCase): Promise<ConversationQualityAssessment>;
};

export type ConversationGradingRunResult = {
  enqueued: number;
  reviewed: number;
  failed: number;
  providerCalls: number;
  estimatedCostUsd: number;
  budgetExhausted: boolean;
  decisionIds: string[];
};

export type OpenAiConversationQualityReviewerConfig = {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  requestTimeoutMs?: number;
};

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    understoodUser: { type: "boolean" },
    preservedState: { type: "boolean" },
    usedCorrectTools: { type: "boolean" },
    unsupportedClaims: { type: "boolean" },
    advancedTransaction: { type: "boolean" },
    requestedUnnecessaryInformation: { type: "boolean" },
    confirmationHandled: { type: "boolean" },
    firstFailurePoint: { type: "string" },
    firstFailureLayer: { type: "string", enum: ["none", "context", "interpretation", "policy", "tool_plan", "tool", "composition", "delivery", "user_abandonment"] },
    failureLabels: { type: "array", maxItems: 12, items: { type: "string" } },
    suggestedTestCaseJson: { type: "string" },
    proposedPromptChange: { type: "string" },
  },
  required: [
    "understoodUser",
    "preservedState",
    "usedCorrectTools",
    "unsupportedClaims",
    "advancedTransaction",
    "requestedUnnecessaryInformation",
    "confirmationHandled",
    "firstFailurePoint",
    "firstFailureLayer",
    "failureLabels",
    "suggestedTestCaseJson",
    "proposedPromptChange",
  ],
} as const;

export function createOpenAiConversationQualityReviewer(
  config: OpenAiConversationQualityReviewerConfig,
): ConversationQualityReviewer {
  const apiKey = required(config.apiKey, "OpenAI API key");
  const model = config.model?.trim() || "gpt-5.4-nano";
  const baseUrl = (config.baseUrl?.trim() || "https://api.openai.com/v1").replace(/\/$/, "");
  const requestTimeoutMs = config.requestTimeoutMs ?? 30_000;

  return {
    provider: "openai",
    model,
    async review(input) {
      const response = await fetchWithTimeout(`${baseUrl}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model,
          input: [
            {
              role: "system",
              content:
                "You review redacted Neo commerce conversations after processing. Judge the first point of failure, state preservation, tool grounding, unsupported claims, transaction progress, unnecessary questions, and confirmation safety. Suggest one regression case and an optional prompt change. Never approve or deploy changes; every suggestion goes to human review. Return only the required JSON.",
            },
            { role: "user", content: JSON.stringify(redactSecretsDeep(input)) },
          ],
          text: {
            format: {
              type: "json_schema",
              name: "neo_conversation_quality_review",
              strict: true,
              schema: REVIEW_SCHEMA,
            },
          },
        }),
      }, requestTimeoutMs);
      const payload = await responseJsonOrText(response);
      if (!response.ok) throw new Error(`OpenAI conversation reviewer failed with HTTP ${response.status}: ${errorMessage(payload)}`);
      const value = JSON.parse(outputText(payload)) as Record<string, unknown>;
      return {
        understoodUser: Boolean(value.understoodUser),
        preservedState: Boolean(value.preservedState),
        usedCorrectTools: Boolean(value.usedCorrectTools),
        unsupportedClaims: Boolean(value.unsupportedClaims),
        advancedTransaction: Boolean(value.advancedTransaction),
        requestedUnnecessaryInformation: Boolean(value.requestedUnnecessaryInformation),
        confirmationHandled: Boolean(value.confirmationHandled),
        firstFailurePoint: optionalString(value.firstFailurePoint),
        firstFailureLayer: failureLayer(value.firstFailureLayer),
        failureLabels: stringArray(value.failureLabels),
        suggestedTestCase: parseSuggestedTestCase(optionalString(value.suggestedTestCaseJson)),
        proposedPromptChange: optionalString(value.proposedPromptChange),
      };
    },
  };
}

export async function reviewPendingConversations(
  db: AppDatabase,
  reviewer: ConversationQualityReviewer,
  limit = 25,
): Promise<{ reviewed: number; decisionIds: string[] }> {
  const cases = await pendingConversationReviewCases(db, limit);
  const decisionIds: string[] = [];

  for (const reviewCase of cases) {
    const assessment = await reviewer.review(reviewCase);
    await recordConversationQualityReview(db, {
      id: randomUUID(),
      decisionId: reviewCase.decisionId,
      reviewerProvider: reviewer.provider,
      reviewerModel: reviewer.model,
      ...assessment,
      rubricVersion: CONVERSATION_QUALITY_RUBRIC_VERSION,
      firstFailureLayer: assessment.firstFailureLayer ?? inferredFailureLayer(reviewCase),
      status: "pending",
      createdAt: new Date().toISOString(),
    });
    decisionIds.push(reviewCase.decisionId);
  }

  return { reviewed: decisionIds.length, decisionIds };
}

export async function enqueueConversationGradingJobs(
  db: AppDatabase,
  policy: Partial<ConversationGradingPolicy> = {},
  now = new Date(),
): Promise<{ enqueued: number; selected: Array<{ decisionId: string; reasons: ConversationGradingSelectionReason[]; riskTier: "ordinary" | "high" }> }> {
  const ordinarySampleBasisPoints = boundedInteger(policy.ordinarySampleBasisPoints ?? 500, 0, 10_000, "ordinary sample basis points");
  const scanLimit = boundedInteger(policy.scanLimit ?? 1_000, 1, 5_000, "grading scan limit");
  const candidates = await unreviewedConversationReviewCases(db, scanLimit);
  const selected = candidates.flatMap((reviewCase) => {
    const reasons = gradingSelectionReasons(reviewCase, ordinarySampleBasisPoints);
    return reasons.length === 0 ? [] : [{
      decisionId: reviewCase.decisionId,
      reasons,
      riskTier: reasons.includes("ordinary_sample") && reasons.length === 1 ? "ordinary" as const : "high" as const,
    }];
  });
  let enqueued = 0;
  const timestamp = now.toISOString();
  for (const item of selected) {
    const result = await db.execute(
      `INSERT INTO conversation_grading_jobs (
         id, decision_id, rubric_version, selection_reasons_json, risk_tier, status,
         attempt_count, provider_calls, estimated_cost_usd, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'queued', 0, 0, 0, $6, $7)
       ON CONFLICT(decision_id) DO NOTHING`,
      [randomUUID(), item.decisionId, CONVERSATION_QUALITY_RUBRIC_VERSION, JSON.stringify(item.reasons), item.riskTier, timestamp, timestamp],
    );
    enqueued += Number(result.changes);
  }
  return { enqueued, selected };
}

export async function gradeConversationDecisions(
  db: AppDatabase,
  reviewer: ConversationQualityReviewer,
  input: { policy?: Partial<ConversationGradingPolicy>; budget: ConversationGradingBudget; now?: Date },
): Promise<ConversationGradingRunResult> {
  const now = input.now ?? new Date();
  const budget = validatedGradingBudget(input.budget);
  const queued = await enqueueConversationGradingJobs(db, input.policy, now);
  const cases = new Map((await unreviewedConversationReviewCases(db, input.policy?.scanLimit ?? 1_000)).map((reviewCase) => [reviewCase.decisionId, reviewCase]));
  const jobs = await db.query<{
    id: string;
    decision_id: string;
    attempt_count: number;
  }>(
    `SELECT id, decision_id, attempt_count
     FROM conversation_grading_jobs
     WHERE status IN ('queued', 'failed') AND attempt_count < $1 AND decision_id = ANY($3::text[])
     ORDER BY CASE risk_tier WHEN 'high' THEN 0 ELSE 1 END, created_at ASC, id ASC
     LIMIT $2`,
    // A job that can no longer be graded, such as an old one for a withheld message, must not take a place in the batch.
    [budget.maximumAttemptsPerDecision, Math.max(1, Math.min(5_000, budget.maximumProviderCalls)), [...cases.keys()]],
  );
  const decisionIds: string[] = [];
  let providerCalls = 0;
  let estimatedCostUsd = 0;
  let failed = 0;
  let budgetExhausted = false;

  for (const job of jobs) {
    const reviewCase = cases.get(job.decision_id);
    if (!reviewCase) continue;
    if (providerCalls + 1 > budget.maximumProviderCalls
      || estimatedCostUsd + budget.estimatedCostUsdPerReview > budget.maximumEstimatedCostUsd + Number.EPSILON) {
      budgetExhausted = true;
      break;
    }
    const attemptedAt = new Date(now.getTime() + providerCalls + 1).toISOString();
    const claimed = await db.execute(
      `UPDATE conversation_grading_jobs
       SET status = 'reviewing', attempt_count = attempt_count + 1, provider_calls = provider_calls + 1,
           estimated_cost_usd = estimated_cost_usd + $1, last_error = NULL, updated_at = $2
       WHERE id = $3 AND status IN ('queued', 'failed')`,
      [budget.estimatedCostUsdPerReview, attemptedAt, job.id],
    );
    if (Number(claimed.changes) !== 1) continue;
    providerCalls += 1;
    estimatedCostUsd += budget.estimatedCostUsdPerReview;
    try {
      const assessment = await reviewer.review(reviewCase);
      await db.transaction(async (transaction) => {
        await recordConversationQualityReview(transaction, {
          id: randomUUID(),
          decisionId: reviewCase.decisionId,
          reviewerProvider: reviewer.provider,
          reviewerModel: reviewer.model,
          ...assessment,
          rubricVersion: CONVERSATION_QUALITY_RUBRIC_VERSION,
          firstFailureLayer: assessment.firstFailureLayer ?? inferredFailureLayer(reviewCase),
          status: "pending",
          createdAt: attemptedAt,
        });
        await transaction.execute(
          `UPDATE conversation_grading_jobs SET status = 'reviewed', reviewed_at = $1, updated_at = $2 WHERE id = $3`,
          [attemptedAt, attemptedAt, job.id],
        );
      });
      decisionIds.push(reviewCase.decisionId);
    } catch (error) {
      failed += 1;
      await db.execute(
        `UPDATE conversation_grading_jobs SET status = 'failed', last_error = $1, updated_at = $2 WHERE id = $3`,
        [safeReviewerError(error), attemptedAt, job.id],
      );
    }
  }

  return {
    enqueued: queued.enqueued,
    reviewed: decisionIds.length,
    failed,
    providerCalls,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(8)),
    budgetExhausted,
    decisionIds,
  };
}

export async function conversationFailureLayerClusters(db: AppDatabase): Promise<Array<{
  firstFailureLayer: NonNullable<ConversationQualityReview["firstFailureLayer"]>;
  count: number;
  approvedCount: number;
  regressionIntakeCount: number;
}>> {
  const rows = await db.query<{
    firstFailureLayer: NonNullable<ConversationQualityReview["firstFailureLayer"]>;
    count: number;
    approvedCount: number;
    regressionIntakeCount: number;
  }>(
    `SELECT reviews.first_failure_layer AS "firstFailureLayer",
            COUNT(*) AS count,
            SUM(CASE WHEN reviews.status = 'approved' THEN 1 ELSE 0 END) AS "approvedCount",
            COUNT(intake.id) AS "regressionIntakeCount"
     FROM conversation_quality_reviews reviews
     LEFT JOIN conversation_regression_intake intake ON intake.quality_review_id = reviews.id
     WHERE reviews.first_failure_layer IS NOT NULL
     GROUP BY reviews.first_failure_layer
     ORDER BY count DESC, reviews.first_failure_layer ASC`,
  );
  return rows.map((row) => ({
    firstFailureLayer: row.firstFailureLayer,
    count: Number(row.count),
    approvedCount: Number(row.approvedCount),
    regressionIntakeCount: Number(row.regressionIntakeCount),
  }));
}

export async function ingestApprovedConversationRegressions(
  db: AppDatabase,
  limit = 100,
  now = new Date(),
): Promise<{ ingested: number; reviewIds: string[] }> {
  const rows = await db.query<{
    id: string;
    decision_id: string;
    rubric_version: string | null;
    first_failure_layer: string | null;
    failure_labels_json: string;
    suggested_test_case_json: string;
    chat_session_id: string;
  }>(
    `SELECT reviews.id, reviews.decision_id, reviews.rubric_version, reviews.first_failure_layer,
            reviews.failure_labels_json, reviews.suggested_test_case_json, decisions.chat_session_id
     FROM conversation_quality_reviews reviews
     JOIN conversation_decisions decisions ON decisions.id = reviews.decision_id
     LEFT JOIN conversation_regression_intake intake ON intake.quality_review_id = reviews.id
     WHERE reviews.status = 'approved'
       AND reviews.suggested_test_case_json IS NOT NULL
       AND reviews.first_failure_layer IS NOT NULL
       AND intake.id IS NULL
     ORDER BY reviews.created_at ASC, reviews.id ASC
     LIMIT $1`,
    [boundedInteger(limit, 1, 500, "regression intake limit")],
  );
  const reviewIds: string[] = [];
  for (const row of rows) {
    const layer = failureLayer(row.first_failure_layer);
    if (!layer) continue;
    const productionTrace = await loadConversationReplayTrace(db, row.chat_session_id);
    const targetIndex = productionTrace.turns.findIndex((turn) => turn.decisionId === row.decision_id);
    if (targetIndex < 0) continue;
    const rubricVersion = row.rubric_version ?? CONVERSATION_QUALITY_RUBRIC_VERSION;
    const fixture: ConversationRegressionFixture = {
      schemaVersion: CONVERSATION_REGRESSION_FIXTURE_VERSION,
      id: `quality-review:${row.id}`,
      source: {
        qualityReviewId: row.id,
        decisionId: row.decision_id,
        rubricVersion,
        firstFailureLayer: layer,
        failureLabels: stringArray(JSON.parse(row.failure_labels_json) as unknown),
      },
      productionTrace: { ...productionTrace, turns: productionTrace.turns.slice(0, targetIndex + 1) },
      expected: parseSuggestedTestCase(row.suggested_test_case_json),
    };
    const result = await db.execute(
      `INSERT INTO conversation_regression_intake (
         id, quality_review_id, decision_id, rubric_version, first_failure_layer,
         failure_labels_json, suggested_test_case_json, fixture_schema_version, fixture_json, status, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'fixture_ready', $10)
       ON CONFLICT(quality_review_id) DO NOTHING`,
      [randomUUID(), row.id, row.decision_id, rubricVersion, layer, row.failure_labels_json,
        row.suggested_test_case_json, CONVERSATION_REGRESSION_FIXTURE_VERSION, JSON.stringify(fixture), now.toISOString()],
    );
    if (Number(result.changes) === 1) reviewIds.push(row.id);
  }
  return { ingested: reviewIds.length, reviewIds };
}

export async function approvedConversationRegressionFixtures(
  db: AppDatabase,
  limit = 500,
): Promise<ConversationRegressionFixtureBundle> {
  const rows = await db.query<{ fixture_json: string }>(
    `SELECT fixture_json FROM conversation_regression_intake
     WHERE status = 'fixture_ready'
     ORDER BY created_at ASC, id ASC LIMIT $1`,
    [boundedInteger(limit, 1, 5_000, "regression fixture limit")],
  );
  return {
    schemaVersion: CONVERSATION_REGRESSION_FIXTURE_BUNDLE_VERSION,
    fixtures: rows.map((row) => parseConversationRegressionFixture(row.fixture_json)),
  };
}

function parseConversationRegressionFixture(value: string): ConversationRegressionFixture {
  const fixture = JSON.parse(value) as ConversationRegressionFixture;
  if (fixture.schemaVersion !== CONVERSATION_REGRESSION_FIXTURE_VERSION
    || !fixture.id
    || !fixture.source?.qualityReviewId
    || !fixture.source.decisionId
    || !failureLayer(fixture.source.firstFailureLayer)) {
    throw new Error("Invalid conversation regression fixture.");
  }
  fixture.productionTrace = replayConversationTrace(fixture.productionTrace);
  if (fixture.productionTrace.turns.at(-1)?.decisionId !== fixture.source.decisionId) {
    throw new Error("Conversation regression fixture does not end at its reviewed decision.");
  }
  return fixture;
}

export function gradingSelectionReasons(
  reviewCase: ConversationReviewCase,
  ordinarySampleBasisPoints: number,
): ConversationGradingSelectionReason[] {
  const reasons: ConversationGradingSelectionReason[] = [];
  const failures = new Set(reviewCase.failureLabels);
  const tools = new Set(reviewCase.decision.requiredTools);
  if (failures.has("user_correction")) reasons.push("user_correction");
  if (failures.has("repetition") || failures.has("conversation_loop")) reasons.push("repeated_failure");
  const consequential = reviewCase.decision.requiresConfirmation
    || [...tools].some((tool) => ["create_order", "initiate_payment", "cancel_order", "request_refund", "create_review"].includes(tool));
  if (reviewCase.confidence < 0.55 && consequential) reasons.push("low_confidence_consequential");
  if ([...tools].some((tool) => ["initiate_payment", "cancel_order", "request_refund"].includes(tool))
    || /(?:payment|payout|refund|financial)/i.test(reviewCase.primaryIntent)) reasons.push("financial_workflow");
  if (failures.has("human_escalation")) reasons.push("support_escalation");
  if (reasons.length === 0 && deterministicSample(reviewCase.decisionId, ordinarySampleBasisPoints)) reasons.push("ordinary_sample");
  return reasons;
}

function parseSuggestedTestCase(value: string | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return { description: value };
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean) : [];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function failureLayer(value: unknown): NonNullable<ConversationQualityReview["firstFailureLayer"]> | undefined {
  return typeof value === "string" && ["context", "interpretation", "policy", "tool_plan", "tool", "composition", "delivery", "user_abandonment"].includes(value)
    ? value as NonNullable<ConversationQualityReview["firstFailureLayer"]>
    : undefined;
}

function inferredFailureLayer(reviewCase: ConversationReviewCase): NonNullable<ConversationQualityReview["firstFailureLayer"]> | undefined {
  const failures = new Set(reviewCase.failureLabels);
  if (failures.has("checkout_abandonment")) return "user_abandonment";
  if (failures.has("unsafe_action")) return "tool_plan";
  if (failures.has("tool_error")) return "tool";
  if (failures.has("state_loss")) return "policy";
  if (failures.has("hallucination") || failures.has("repetition") || failures.has("conversation_loop")) return "composition";
  if (failures.has("intent_error") || failures.has("model_error") || failures.has("low_confidence") || failures.has("user_correction")) return "interpretation";
  if (failures.has("human_escalation")) return "delivery";
  return undefined;
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}

function deterministicSample(decisionId: string, basisPoints: number): boolean {
  if (basisPoints <= 0) return false;
  if (basisPoints >= 10_000) return true;
  const bucket = createHash("sha256").update(decisionId).digest().readUInt32BE(0) % 10_000;
  return bucket < basisPoints;
}

function validatedGradingBudget(value: ConversationGradingBudget): ConversationGradingBudget {
  const maximumProviderCalls = boundedInteger(value.maximumProviderCalls, 1, 5_000, "maximum provider calls");
  const maximumAttemptsPerDecision = boundedInteger(value.maximumAttemptsPerDecision, 1, 10, "maximum attempts per decision");
  if (!Number.isFinite(value.maximumEstimatedCostUsd) || value.maximumEstimatedCostUsd < 0) {
    throw new Error("Maximum estimated grading cost must be a non-negative finite number.");
  }
  if (!Number.isFinite(value.estimatedCostUsdPerReview) || value.estimatedCostUsdPerReview <= 0) {
    throw new Error("Estimated grading cost per review must be a positive finite number.");
  }
  return {
    maximumProviderCalls,
    maximumAttemptsPerDecision,
    maximumEstimatedCostUsd: value.maximumEstimatedCostUsd,
    estimatedCostUsdPerReview: value.estimatedCostUsdPerReview,
  };
}

function boundedInteger(value: number, minimum: number, maximum: number, label: string): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

function safeReviewerError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replaceAll(/[\r\n\t]+/g, " ").replaceAll(/\s+/g, " ").trim().slice(0, 1_000) || "Conversation reviewer failed.";
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function responseJsonOrText(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function outputText(payload: unknown): string {
  const root = record(payload);
  if (typeof root?.output_text === "string") return root.output_text;
  for (const output of Array.isArray(root?.output) ? root.output : []) {
    const item = record(output);
    for (const content of Array.isArray(item?.content) ? item.content : []) {
      const part = record(content);
      if (typeof part?.text === "string") return part.text;
    }
  }
  throw new Error("OpenAI conversation reviewer response did not include output text.");
}

function errorMessage(payload: unknown): string {
  if (typeof payload === "string") return payload;
  const root = record(payload);
  const error = record(root?.error);
  return typeof error?.message === "string" ? error.message : JSON.stringify(payload);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
