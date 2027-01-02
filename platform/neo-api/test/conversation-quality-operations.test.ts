import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { evaluateConversationQualityAlerts } from "../src/shared/conversation-quality-operations";
import { enqueueConversationGradingJobs } from "../src/shared/conversation-review";
import { openDatabase, openTestDatabase, runMigrations } from "../src/shared/db";
import { openSupportCase } from "../src/shared/support";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type ConversationPlan, type ConversationPlanner } from "../src/shared/commerce-conversation-contracts";

test("quality operations expose durable dashboard signals and deduplicated resolving alerts", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const plan: ConversationPlan = {
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.95,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "Search the public catalogue.",
      intents: [{ type: "search_products", confidence: 0.95 }],
      extractedEntities: { productQuery: "unavailable solar generator" },
      proposedStateChanges: [{ operation: "set", path: "buyer.productQuery", value: "unavailable solar generator" }],
      requiredTools: ["search_products"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Report the exact no-result outcome.",
    };
    const planner: ConversationPlanner = { name: "quality-ops-test", plan: () => structuredClone(plan) };
    const rawBody = JSON.stringify({
      eventId: "quality-ops-event",
      providerMessageId: "quality-ops-message",
      fromPhoneNumber: "+2348022222399",
      messageType: "text",
      body: "Find an unavailable solar generator",
    });
    const result = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: planner,
      assistantGroundedResponseEnabled: true,
    });
    const decision = await db.queryOne<{ id: string }>("SELECT id FROM conversation_decisions WHERE message_event_id = $1", [result.message.id]);
    assert.ok(decision && result.session.userId);
    const failureCategories = ["conversation_loop", "state_loss", "user_correction", "tool_error"];
    await db.execute("UPDATE conversation_decisions SET failure_flags_json = $1 WHERE id = $2", [JSON.stringify(failureCategories), decision.id]);
    for (const category of failureCategories) {
      await db.execute(
        `INSERT INTO conversation_failures (id, decision_id, category, status, details_json, created_at)
         VALUES ($1, $2, $3, 'pending_review', '{}', $4)`,
        [randomUUID(), decision.id, category, "2026-07-16T11:00:00.000Z"],
      );
    }
    await openSupportCase(db, {
      chatSessionId: result.session.id,
      requesterUserId: result.session.userId,
      reason: "Quality alert SLA test",
      now: "2026-07-15T00:00:00.000Z",
    });
    await enqueueConversationGradingJobs(db, { ordinarySampleBasisPoints: 0 }, new Date("2026-07-16T11:00:00.000Z"));

    const thresholds = {
      conversation_loops: 1,
      stale_constraints: 1,
      no_result_recovery_failures: 1,
      user_corrections: 1,
      tool_provider_errors: 1,
      handoff_sla_overdue: 1,
      support_escalation_eligible: 1,
    } as const;
    const dashboard = await evaluateConversationQualityAlerts(db, {
      now: new Date("2026-07-16T12:00:00.000Z"),
      windowHours: 24,
      thresholds,
    });
    assert.deepEqual(dashboard.signals, {
      conversation_loops: 1,
      stale_constraints: 1,
      no_result_recovery_failures: 1,
      user_corrections: 1,
      tool_provider_errors: 1,
      handoff_sla_overdue: 1,
      support_escalation_eligible: 1,
    });
    assert.equal(dashboard.alerts.filter((alert) => alert.status === "open").length, 7);
    assert.equal((await evaluateConversationQualityAlerts(db, { now: new Date("2026-07-16T12:01:00.000Z"), windowHours: 24, thresholds })).alerts.length, 7);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_quality_alerts"))?.count, 7);

    await db.execute("DELETE FROM conversation_failures WHERE decision_id = $1", [decision.id]);
    await db.execute("UPDATE conversation_decisions SET failure_flags_json = '[]' WHERE id = $1", [decision.id]);
    await db.execute("UPDATE support_cases SET status = 'closed', closed_at = $1 WHERE chat_session_id = $2", ["2026-07-16T12:02:00.000Z", result.session.id]);
    await db.execute("UPDATE conversation_grading_jobs SET status = 'reviewed' WHERE decision_id = $1", [decision.id]);
    const recovered = await evaluateConversationQualityAlerts(db, { now: new Date("2026-07-16T12:03:00.000Z"), windowHours: 24, thresholds });
    assert.equal(recovered.alerts.filter((alert) => alert.status === "resolved").length, 7);
    assert.ok(recovered.alerts.every((alert) => alert.resolvedAt));
  } finally {
    await db.close();
  }
});
