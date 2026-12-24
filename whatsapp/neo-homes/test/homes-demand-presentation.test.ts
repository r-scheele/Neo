import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../../../platform/neo-api/src/shared/db";
import { mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { processHomesConversation } from "../src/homes-conversation";

const CONTROL_ID = /^[0-9a-f-]{36}\.\d{1,}\.[0-9a-f]{12}$/;

test("Homes draft-search move-in step renders through the presentation engine and stores the offer", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await demandTurns(db, "+2348000000060");
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    const moveIn = await turn("₦4m annual");

    assert.equal(moveIn.message.messageType, "interactive");
    assert.equal(moveIn.message.interactive?.type, "button");
    assert.deepEqual(moveIn.message.interactive?.type === "button" ? moveIn.message.interactive.buttons.map((button) => button.title) : [], ["Immediately", "This month", "Just looking"]);
    const ids = moveIn.message.interactive?.type === "button" ? moveIn.message.interactive.buttons.map((button) => button.id) : [];
    assert.ok(ids.every((id) => CONTROL_ID.test(id)), `engine control ids must be opaque offer ids: ${ids.join(",")}`);

    const stored = await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM homes_search_events WHERE event_type = 'search_offer_rendered'");
    assert.equal(stored?.count, 1, "the offer must be stored in the draft's existing event journal");
  } finally {
    await db.close();
  }
});

test("Homes draft-search resolves a tapped choice and typed equivalents before any other handling", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const tapped = await demandTurns(db, "+2348000000061");
    await tapped("Find an apartment", "interactive");
    await tapped("Two-bedroom flat");
    await tapped("Gwarinpa, Abuja");
    const moveIn = await tapped("₦4m annual");
    const thisMonth = (moveIn.message.interactive as { type: "button"; buttons: { id: string; title: string }[] }).buttons.find((button) => button.title === "This month")!;
    const applied = await tapped(thisMonth.id, "interactive");
    assert.equal(applied.outcome, "homes_search_results", "a matched tap resolves without any model and hands to the existing flow");
    const tappedDraft = await db.queryOne<{ move_in_start: string | null; move_in_end: string | null }>(
      "SELECT move_in_start, move_in_end FROM homes_search_subscriptions WHERE status = 'draft' AND participant_id = (SELECT id FROM homes_participants WHERE canonical_phone = $1)", ["+2348000000061"]);
    assert.ok(tappedDraft?.move_in_start, "This month must write a move-in start date");
    assert.ok(tappedDraft?.move_in_end, "This month must write the end-of-month move-in window");

    const typed = await demandTurns(db, "+2348000000062");
    await typed("Find an apartment", "interactive");
    await typed("Two-bedroom flat");
    await typed("Gwarinpa, Abuja");
    await typed("₦4m annual");
    const byNumber = await typed("2");
    assert.equal(byNumber.outcome, "homes_search_results", "typed '2' resolves to This month before any other handling");
    const typedDraft = await db.queryOne<{ move_in_end: string | null }>(
      "SELECT move_in_end FROM homes_search_subscriptions WHERE status = 'draft' AND participant_id = (SELECT id FROM homes_participants WHERE canonical_phone = $1)", ["+2348000000062"]);
    assert.ok(typedDraft?.move_in_end, "typed '2' resolves to This month (a dated window)");
  } finally {
    await db.close();
  }
});

test("Homes draft-search recovers a stale tap without writing, and free text falls through", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await demandTurns(db, "+2348000000063");
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    const moveIn = await turn("₦4m annual");
    const immediately = (moveIn.message.interactive as { type: "button"; buttons: { id: string; title: string }[] }).buttons.find((button) => button.title === "Immediately")!;
    await turn(immediately.id, "interactive");

    const versionAfter = (await db.queryOne<{ version: number }>("SELECT version FROM homes_search_subscriptions WHERE status = 'draft'"))!.version;
    const stale = await turn(immediately.id, "interactive");
    assert.equal(stale.outcome, "homes_search_offer_rejected", "a replayed tap is answered accurately");
    assert.match(stale.message.body ?? "", /no longer available|expired|not recognised|not belong/i);
    assert.equal((await db.queryOne<{ version: number }>("SELECT version FROM homes_search_subscriptions WHERE status = 'draft'"))!.version, versionAfter, "a stale tap performs nothing");

    const freeText = await turn("forget that");
    assert.notEqual(freeText.outcome, "homes_search_offer_rejected", "unmatched free text falls through to today's behaviour");
  } finally {
    await db.close();
  }
});

/** Drives the Homes demand conversation with a monotonic clock and a fixed phone. */
async function demandTurns(db: ReturnType<typeof openTestDatabase>, phone: string) {
  let clock = Date.parse("2026-08-11T10:00:00.000Z");
  let sequence = 0;
  return async (body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text") => {
    clock += 60_000;
    sequence += 1;
    return await processHomesConversation(db, {
      tenantId: "neo-homes",
      conversationIdentity: `homes-primary:${phone}`,
      routeId: "homes-primary",
      sourceEventId: `${phone}-ev-${sequence}`,
      traceId: `${phone}-trace-${sequence}`,
      event: { eventId: `${phone}-ev-${sequence}`, providerMessageId: `${phone}-wamid-${sequence}`, fromPhoneNumber: phone, messageType, body, rawPayload: {} },
      provider: mockWhatsAppProvider,
      now: new Date(clock).toISOString(),
    });
  };
}
