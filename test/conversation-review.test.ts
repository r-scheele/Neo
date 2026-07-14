import assert from "node:assert/strict";
import test from "node:test";

import { createOpenAiConversationQualityReviewer } from "../src/conversation-review";
import { emptyCommerceSessionState, type ConversationReviewCase } from "../src/conversation-state";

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
    assert.deepEqual(result.suggestedTestCase, { name: "delivery tool unavailable" });
    assert.equal(result.proposedPromptChange, "Do not promise delivery before a quote.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
