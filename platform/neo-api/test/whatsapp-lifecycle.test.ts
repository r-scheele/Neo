import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { receiveInboxEvent } from "../src/shared/durable-queue";
import { withExecutionTrace } from "../src/shared/request-correlation";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

test("WhatsApp composition root emits one redacted trace through the user-visible outcome", async () => {
  await withDatabase(async (db) => {
    const verifiedEvent = {
      eventId: "private-provider-event@example.com",
      providerMessageId: "lifecycle-whatsapp-message-1",
      fromPhoneNumber: "+2348012345678",
      messageType: "text" as const,
      body: "Hello",
      rawPayload: { from: "+2348012345678", text: "Hello", accessToken: "must-not-survive" },
    };
    const { event } = await receiveInboxEvent(db, {
      provider: "mock", eventType: "whatsapp_message", providerEventId: verifiedEvent.eventId,
      conversationKey: verifiedEvent.fromPhoneNumber, payload: verifiedEvent,
    });
    const input = {
      verifiedEvent,
      inboxEvent: {
        id: event.id,
        traceId: event.traceId,
        tenantId: "neo",
        occurredAt: "2026-07-28T00:00:00.000Z",
        receiptOrder: 1,
      },
      scenarioId: "B01",
      identityHashSecret: "whatsapp-lifecycle-test-attestation-key",
    };

    const first = await withExecutionTrace("inbox", event, () => ingestWhatsAppWebhook(db, input));
    const duplicate = await withExecutionTrace("inbox", event, () => ingestWhatsAppWebhook(db, input));
    const events = await db.query<{
      event_key: string;
      trace_id: string;
      stage: string;
      outcome: string;
      code: string;
      metadata_json: string;
    }>(
      `SELECT event_key, trace_id, stage, outcome, code, metadata_json
       FROM platform_lifecycle_events
       WHERE source_type = 'inbox_event' AND source_id = $1
       ORDER BY occurred_at, code`,
      [input.inboxEvent.id],
    );

    assert.equal(first.duplicate, false);
    assert.equal(duplicate.duplicate, true);
    assert.deepEqual(
      events.map((event) => event.code).sort(),
      ["conversation.executed", "conversation.requested", "conversation.user_visible", "conversation.validated"],
    );
    assert.ok(events.every((event) => event.trace_id === input.inboxEvent.traceId));
    assert.ok(events.some((event) => event.stage === "response" && event.outcome === "completed"));
    assert.ok(events.every((event) => JSON.parse(event.metadata_json).scenarioId === "B01"));
    assert.doesNotMatch(JSON.stringify(events), /2348012345678|must-not-survive|private-provider-event/);
  });
});

async function withDatabase(action: (db: AppDatabase) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await action(db);
  } finally {
    await db.close();
  }
}
