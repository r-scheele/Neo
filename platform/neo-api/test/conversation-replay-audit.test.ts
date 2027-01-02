import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { auditPendingConversationReplays } from "../src/shared/conversation-replay-audit";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type ConversationPlan, type ConversationPlanner } from "../src/shared/commerce-conversation-contracts";

const ACTION_KEY = "conversation-replay-audit-test-key-with-at-least-32-characters";

test("interval replay audits each latest conversation once per candidate release without providers or commerce writes", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const plan: ConversationPlan = {
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.98,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Search the explicit product request.",
      intents: [{ type: "search_products", confidence: 0.98 }],
      extractedEntities: { productQuery: "black loafers" },
      proposedStateChanges: [{ operation: "set", path: "buyer.productQuery", value: "black loafers" }],
      requiredTools: ["search_products"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report the current catalogue result.",
      semanticDelta: {
        schemaVersion: "neo-semantic-turn-delta-v2",
        dialogueActs: ["search"],
        goal: { operation: "start", type: "buyer_product_discovery" },
        constraints: [{ kind: "product", operation: "add", value: "black loafers" }],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
    };
    const planner: ConversationPlanner = {
      name: "replay-audit-test",
      model: "replay-audit-model-v1",
      promptVersion: "replay-audit-prompt-v1",
      schemaVersion: "replay-audit-schema-v1",
      plan: () => structuredClone(plan),
    };
    const rawBody = JSON.stringify({
      eventId: "replay-audit-event-1",
      providerMessageId: "replay-audit-message-1",
      fromPhoneNumber: "+2348012345678",
      messageType: "text",
      body: "Find black loafers",
    });
    await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: planner,
      applicationRelease: "production-replay-audit-v1",
      identityHashSecret: ACTION_KEY,
      assistantDialoguePolicyEnabled: true,
      assistantGroundedResponseEnabled: true,
      automatedCommerceWritesEnabled: false,
    });

    const first = await auditPendingConversationReplays(db, {
      candidateRelease: "candidate-replay-audit-v1",
      actionBindingVerificationKey: ACTION_KEY,
    });
    assert.equal(first.checked, 1);
    assert.equal(first.turns, 1);
    assert.deepEqual(first.counts, { passed: 1, diverged: 0, coverage_gap: 0, invalid_evidence: 0, failed: 0 });
    assert.deepEqual(first.findings, []);
    assert.equal(first.providerCalls, 0);
    assert.equal(first.commerceWrites, 0);

    const unchanged = await auditPendingConversationReplays(db, {
      candidateRelease: "candidate-replay-audit-v1",
      actionBindingVerificationKey: ACTION_KEY,
    });
    assert.equal(unchanged.checked, 0);

    const nextRelease = await auditPendingConversationReplays(db, {
      candidateRelease: "candidate-replay-audit-v2",
      actionBindingVerificationKey: ACTION_KEY,
    });
    assert.equal(nextRelease.checked, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_replay_audits"))?.count, 2);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  } finally {
    await db.close();
  }
});
