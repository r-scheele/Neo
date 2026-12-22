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
    async function turn(body: string, phone: string, key: string) {
      return processHomesConversation(db, {
        tenantId: "neo-homes", routeId: "homes-primary", conversationIdentity: `homes-primary:${phone}`,
        sourceEventId: key, traceId: key, now: "2027-01-02T06:00:00Z", provider: mockWhatsAppProvider,
        event: { eventId: key, providerMessageId: key, fromPhoneNumber: phone, messageType: "text", body, rawPayload: {}, occurredAt },
      });
    }
    const listingDates = [["Friday", "2027-01-01"], ["tomorrow", "2027-01-01"], ["next Friday", null], ["next Friday", null]] as const;
    for (const [index, [phrase, expected]] of listingDates.entries()) {
      const listing = await turn(`Studio flat in Wuse, rent ₦2m annual, available from ${phrase}`, `+234801555012${index}`, `listing-replay-${index}`);
      assert.deepEqual(await db.queryOne("SELECT availability_date FROM homes_listings WHERE id = $1", [listing.listingId]), { availability_date: expected });
      if (!expected) {
        assert.match(listing.message.body ?? "", /2027-01-01 or 2027-01-08/);
        await turn(index === 2 ? "08/01/2027" : "8th January", `+234801555012${index}`, `listing-clarification-${index}`);
        assert.deepEqual(await db.queryOne("SELECT availability_date FROM homes_listings WHERE id = $1", [listing.listingId]), { availability_date: "2027-01-08" });
      }
    }
    const budgetAnswers = [
      "it is 2m yearly", "my rent is 2m a year", "I can pay 2m yearly", "rent 2m yearly",
      "2m annual rent", "2m yearly please", "2m max yearly", "2m/year",
    ];
    for (const [index, answer] of budgetAnswers.entries()) {
      const phone = `+234801555013${index}`;
      const started = await turn("I need a studio in Wuse", phone, `search-start-${index}`);
      await turn(answer, phone, `search-budget-${index}`);
      assert.deepEqual(await db.queryOne(
        "SELECT max_rent_minor_units, max_rent_period FROM homes_search_subscriptions WHERE id = $1", [started.listingId],
      ), { max_rent_minor_units: 200000000, max_rent_period: "annual" }, answer);
    }
    const phone = "+2348015550190";
    const started = await turn("I need a studio in Wuse", phone, "approx-start");
    const approximate = await turn("around 2.5m yearly", phone, "approx-budget");
    assert.match(approximate.message.body ?? "", /exact limit with its period.*2.5m yearly/i);
    const yes = await turn("yes", phone, "approx-yes");
    assert.match(yes.message.body ?? "", /what is your budget/i);
    assert.deepEqual(await db.queryOne("SELECT max_rent_minor_units FROM homes_search_subscriptions WHERE id = $1", [started.listingId]), { max_rent_minor_units: null });
    await turn("2.5m yearly", phone, "exact-budget");
    assert.deepEqual(await db.queryOne("SELECT max_rent_minor_units, max_rent_period FROM homes_search_subscriptions WHERE id = $1", [started.listingId]),
      { max_rent_minor_units: 250000000, max_rent_period: "annual" });
  } finally {
    await db.close();
  }
});
