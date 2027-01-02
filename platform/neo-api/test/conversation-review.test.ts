import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { approvedConversationRegressionFixtures, conversationFailureLayerClusters, createOpenAiConversationQualityReviewer, gradeConversationDecisions, gradingSelectionReasons, ingestApprovedConversationRegressions } from "../src/shared/conversation-review";
import { openDatabase, openTestDatabase, runMigrations } from "../src/shared/db";
import { emptyCommerceSessionState, type ConversationReviewCase } from "../src/shared/conversation-state";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type ConversationPlan, type ConversationPlanner } from "../src/shared/commerce-conversation-contracts";

test("OpenAI conversation reviewer uses strict structured output and returns pending review material", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_url, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      output_text: JSON.stringify({
        understoodUser: false,
        preservedState: true,
        usedCorrectTools: false,
        unsupportedClaims: false,
        advancedTransaction: false,
        requestedUnnecessaryInformation: false,
        confirmationHandled: true,
        firstFailurePoint: "Delivery tool was unavailable.",
        firstFailureLayer: "tool",
        failureLabels: ["tool_error"],
        suggestedTestCaseJson: JSON.stringify({ name: "delivery tool unavailable" }),
        proposedPromptChange: "Do not promise delivery before a quote.",
      }),
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const reviewer = createOpenAiConversationQualityReviewer({ apiKey: "openai-test-key", model: "gpt-test", baseUrl: "https://api.openai.test/v1" });
    const state = emptyCommerceSessionState("2026-07-14T00:00:00.000Z");
    const reviewCase: ConversationReviewCase = {
      decisionId: "decision-1",
      message: "Can it arrive tomorrow?",
      primaryIntent: "buyer_discovery",
      confidence: 0.9,
      decision: {
        intents: [{ type: "ask_delivery_question", confidence: 0.9 }],
        entities: { deliveryTiming: "tomorrow" },
        proposedStateChanges: [],
        requiredTools: ["get_delivery_options"],
        missingInformation: [],
        requiresConfirmation: false,
        confirmationProvided: false,
        responsePlan: "Check delivery.",
      },
      previousState: state,
      nextState: state,
      toolResults: { missing: ["get_delivery_options"] },
      failureLabels: ["tool_error"],
      createdAt: "2026-07-14T00:00:00.000Z",
    };
    const result = await reviewer.review(reviewCase);
    const text = requestBody?.text as { format?: { strict?: boolean; name?: string } } | undefined;
    const input = requestBody?.input as Array<{ content?: string }> | undefined;

    assert.equal(text?.format?.strict, true);
    assert.equal(text?.format?.name, "neo_conversation_quality_review");
    assert.match(input?.[0]?.content ?? "", /Never approve or deploy changes/i);
    assert.deepEqual(result.failureLabels, ["tool_error"]);
    assert.equal(result.firstFailureLayer, "tool");
    assert.deepEqual(result.suggestedTestCase, { name: "delivery tool unavailable" });
    assert.equal(result.proposedPromptChange, "Do not promise delivery before a quote.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("risk grading always selects corrections, repeated failures, consequential uncertainty, finance, and support", () => {
  const state = emptyCommerceSessionState("2026-07-16T00:00:00.000Z");
  const reviewCase: ConversationReviewCase = {
    decisionId: "risk-decision",
    message: "No, refund that payment and get support",
    primaryIntent: "payment_refund",
    confidence: 0.4,
    decision: {
      intents: [{ type: "cancel_order", confidence: 0.4 }],
      entities: {},
      proposedStateChanges: [],
      requiredTools: ["request_refund"],
      missingInformation: [],
      requiresConfirmation: true,
      confirmationProvided: false,
      responsePlan: "Pause and review.",
    },
    previousState: state,
    nextState: state,
    toolResults: {},
    failureLabels: ["user_correction", "conversation_loop", "human_escalation"],
    createdAt: "2026-07-16T00:00:00.000Z",
  };
  assert.deepEqual(gradingSelectionReasons(reviewCase, 0), [
    "user_correction",
    "repeated_failure",
    "low_confidence_consequential",
    "financial_workflow",
    "support_escalation",
  ]);
  assert.deepEqual(gradingSelectionReasons({ ...reviewCase, decisionId: "ordinary", primaryIntent: "buyer_discovery", confidence: 0.9, decision: { ...reviewCase.decision, requiredTools: [], requiresConfirmation: false }, failureLabels: [] }, 10_000), ["ordinary_sample"]);
});

test("automated grading enforces provider cost ceilings and bounded cross-run retries", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const plan: ConversationPlan = {
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.9,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: "What product would you like?",
      language: "en-NG",
      reason: "Ask for a product.",
      intents: [{ type: "search_products", confidence: 0.9 }],
      extractedEntities: {},
      proposedStateChanges: [],
      requiredTools: [],
      missingInformation: ["product"],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Ask one question.",
    };
    const planner: ConversationPlanner = { name: "grading-test", plan: () => structuredClone(plan) };
    for (let index = 0; index < 3; index += 1) {
      const rawBody = JSON.stringify({
        eventId: `grading-event-${index}`,
        providerMessageId: `grading-message-${index}`,
        fromPhoneNumber: `+23480222223${String(index).padStart(2, "0")}`,
        messageType: "text",
        body: "I want to shop",
      });
      await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner: planner });
    }
    const assessment = {
      understoodUser: true,
      preservedState: true,
      usedCorrectTools: true,
      unsupportedClaims: false,
      advancedTransaction: false,
      requestedUnnecessaryInformation: false,
      confirmationHandled: true,
      failureLabels: [],
    };
    let successfulCalls = 0;
    const first = await gradeConversationDecisions(db, {
      provider: "test",
      model: "grade-v1",
      async review() { successfulCalls += 1; return assessment; },
    }, {
      policy: { ordinarySampleBasisPoints: 10_000 },
      budget: { maximumProviderCalls: 3, maximumEstimatedCostUsd: 0.015, estimatedCostUsdPerReview: 0.01, maximumAttemptsPerDecision: 2 },
    });
    assert.equal(first.enqueued, 3);
    assert.equal(first.reviewed, 1);
    assert.equal(first.providerCalls, 1);
    assert.equal(first.estimatedCostUsd, 0.01);
    assert.equal(first.budgetExhausted, true);
    assert.equal(successfulCalls, 1);

    let failedCalls = 0;
    const failed = await gradeConversationDecisions(db, {
      provider: "test",
      model: "grade-v1",
      async review() { failedCalls += 1; throw new Error("temporary reviewer outage with secret details"); },
    }, {
      policy: { ordinarySampleBasisPoints: 10_000 },
      budget: { maximumProviderCalls: 3, maximumEstimatedCostUsd: 0.03, estimatedCostUsdPerReview: 0.01, maximumAttemptsPerDecision: 2 },
    });
    assert.equal(failed.reviewed, 0);
    assert.equal(failed.failed, 2);
    assert.equal(failedCalls, 2);

    const retried = await gradeConversationDecisions(db, {
      provider: "test",
      model: "grade-v1",
      async review() { return assessment; },
    }, {
      policy: { ordinarySampleBasisPoints: 10_000 },
      budget: { maximumProviderCalls: 3, maximumEstimatedCostUsd: 0.03, estimatedCostUsdPerReview: 0.01, maximumAttemptsPerDecision: 2 },
    });
    assert.equal(retried.reviewed, 2);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_quality_reviews"))?.count, 3);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_grading_jobs WHERE attempt_count > 2"))?.count, 0);

    const approved = await db.queryOne<{ id: string }>("SELECT id FROM conversation_quality_reviews ORDER BY created_at ASC LIMIT 1");
    assert.ok(approved);
    await db.execute(
      `UPDATE conversation_quality_reviews
       SET status = 'approved', first_failure_layer = 'tool', suggested_test_case_json = $1
       WHERE id = $2`,
      [JSON.stringify({ name: "approved tool regression" }), approved.id],
    );
    const intake = await ingestApprovedConversationRegressions(db);
    assert.equal(intake.ingested, 1);
    assert.equal((await ingestApprovedConversationRegressions(db)).ingested, 0);
    assert.deepEqual(await conversationFailureLayerClusters(db), [{ firstFailureLayer: "tool", count: 1, approvedCount: 1, regressionIntakeCount: 1 }]);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM conversation_regression_intake"))?.status, "fixture_ready");
    const fixtures = await approvedConversationRegressionFixtures(db);
    assert.equal(fixtures.schemaVersion, "neo-conversation-regression-fixture-bundle-v1");
    assert.equal(fixtures.fixtures.length, 1);
    assert.equal(fixtures.fixtures[0]?.source.qualityReviewId, approved.id);
    assert.equal(fixtures.fixtures[0]?.productionTrace.turns.at(-1)?.decisionId, fixtures.fixtures[0]?.source.decisionId);
    assert.deepEqual(fixtures.fixtures[0]?.expected, { name: "approved tool regression" });
  } finally {
    await db.close();
  }
});
