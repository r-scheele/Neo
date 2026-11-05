import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

test("WhatsApp composition root emits one redacted trace through the user-visible outcome", async () => {
  await withDatabase(async (db) => {
    const verifiedEvent = {
      eventId: "lifecycle-whatsapp-event-1",
      providerMessageId: "lifecycle-whatsapp-message-1",
      fromPhoneNumber: "+2348012345678",
      messageType: "text" as const,
      body: "Hello",
      rawPayload: { from: "+2348012345678", text: "Hello", accessToken: "must-not-survive" },
    };
    const input = {
      verifiedEvent,
      inboxEvent: {
        id: "lifecycle-inbox-1",
        tenantId: "neo",
        occurredAt: "2026-07-28T00:00:00.000Z",
        receiptOrder: 1,
      },
      scenarioId: "B01",
      identityHashSecret: "whatsapp-lifecycle-test-attestation-key",
    };

    const first = await ingestWhatsAppWebhook(db, input);
    const duplicate = await ingestWhatsAppWebhook(db, input);
    const events = await db.query<{
      trace_id: string;
      stage: string;
      outcome: string;
      code: string;
      metadata_json: string;
    }>(
      `SELECT trace_id, stage, outcome, code, metadata_json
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
    assert.ok(events.every((event) => event.trace_id === "inbox:lifecycle-inbox-1"));
    assert.ok(events.some((event) => event.stage === "response" && event.outcome === "completed"));
    assert.ok(events.every((event) => JSON.parse(event.metadata_json).scenarioId === "B01"));
    assert.doesNotMatch(JSON.stringify(events), /2348012345678|must-not-survive/);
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
