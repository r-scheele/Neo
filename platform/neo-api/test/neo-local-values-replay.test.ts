import assert from "node:assert/strict";
import test from "node:test";
import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

test("delayed Homes turns keep their source-local date and leave ambiguous dates unset", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const occurredAt = "2026-12-31T22:30:00Z";
    const fixtures = [
      { body: "I need a studio in Wuse, annual rent under ₦2m, by Friday", now: occurredAt, date: "2027-01-01", question: undefined },
      // Synthetic transcript text at the normalization seam, after the source-local day changes.
      { body: "I need a studio in Wuse, annual rent under 2 million, by Friday", now: "2027-01-02T06:00:00Z", date: "2027-01-01", question: undefined },
      { body: "I need a studio in Wuse, annual rent under ₦2m, by 02/01/27", now: "2027-01-02T06:00:00Z", date: null, question: /what future date/i },
      { body: "I need a studio in Wuse, annual rent under ₦2m, by next Friday", now: "2027-01-02T06:00:00Z", date: null, question: /2027-01-01 or 2027-01-08/ },
    ];
    for (const [index, fixture] of fixtures.entries()) {
      const fromPhoneNumber = `+23480155501${10 + index}`;
      const eventId = `synthetic-local-replay-${index}`;
      const result = await processHomesConversation(db, {
        tenantId: "neo-homes", routeId: "homes-primary", conversationIdentity: `homes-primary:${fromPhoneNumber}`,
        sourceEventId: eventId, traceId: eventId, now: fixture.now, provider: mockWhatsAppProvider,
        event: { eventId, providerMessageId: eventId, fromPhoneNumber, messageType: "text", body: fixture.body, rawPayload: {}, occurredAt },
      });
      const stored = await db.queryOne<{ move_in_start: string | null; max_rent_minor_units: number }>(
        "SELECT move_in_start, max_rent_minor_units FROM homes_search_subscriptions WHERE id = $1",
        [result.listingId],
      );
      assert.equal(stored?.move_in_start, fixture.date);
      assert.equal(Number(stored?.max_rent_minor_units), 200_000_000);
      if (fixture.question) assert.match(result.message.body ?? "", fixture.question);
    }
  } finally {
    await db.close();
  }
});
