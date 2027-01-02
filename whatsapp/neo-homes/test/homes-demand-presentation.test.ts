import "../../../platform/neo-api/test/support/block-network";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../../../platform/neo-api/src/shared/db";
import { mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { listActivityHistory } from "../../../platform/neo-api/src/homes/mobile-staff-operations/activity";
import type { StaffActor } from "../../../platform/neo-api/src/homes/mobile-staff-operations/types";
import { processHomesConversation } from "../src/homes-conversation";

const CONTROL_ID = /^[0-9a-f]{32}\.\d{1,}\.[0-9a-f]{12}$/;
const FAKE_TAP = "00000000-0000-4000-8000-000000000000.1.abcdef123456";

test("Homes draft-search move-in step renders through the engine with a deterministic offer id", async () => {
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
    // The offer id is derived from the inbound sourceEventId so a worker retry reuses the same offer.
    const expectedOfferId = createHash("sha256").update(`homes-search-offer:${"+2348000000060"}-ev-4`).digest("hex").slice(0, 32);
    assert.ok(ids.every((id) => id.startsWith(`${expectedOfferId}.`)), `offer id must derive from sourceEventId: ${ids[0]}`);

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

test("a control-id tap is consumed before routing, with or without a draft, and never becomes free text", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const invoke = await homesTurn(db);
  try {
    // No participant, no draft: the tap replies recovery and writes nothing.
    const noDraft = await invoke("+2348000000070", "stale-no-draft", FAKE_TAP, "interactive");
    assert.equal(noDraft.outcome, "homes_search_offer_rejected");
    assert.match(noDraft.message.body ?? "", /not recognised|no longer available|expired|not belong/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM homes_participants"))?.count, 0, "no participant is created by a stale tap");

    // An open listing draft: the tap is consumed before the supply/listing handler reads it.
    await invoke("+2348000000071", "listing-start", "I'm moving out of my apartment", "text");
    const listingTap = await invoke("+2348000000071", "listing-tap", FAKE_TAP, "interactive");
    assert.equal(listingTap.outcome, "homes_search_offer_rejected");
    const listing = await db.queryOne<{ area_label: string | null }>("SELECT area_label FROM homes_listings WHERE conversation_identity = $1", ["homes-primary:+2348000000071"]);
    assert.equal(listing?.area_label ?? null, null, "the control id must never be saved as a listing field");
  } finally {
    await db.close();
  }
});

test("ordinals do not resolve on the move-in step", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await demandTurns(db, "+2348000000064");
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    await turn("₦4m annual");
    const byOrdinal = await turn("the 2nd");
    assert.notEqual(byOrdinal.outcome, "homes_search_results", "an ordinal must not resolve to a choice (This month)");
    const draft = await db.queryOne<{ move_in_start: string | null; move_in_end: string | null }>(
      "SELECT move_in_start, move_in_end FROM homes_search_subscriptions WHERE status = 'draft'");
    assert.equal(draft?.move_in_start ?? null, null, "an ordinal reply must not save a move-in date via the offer");
  } finally {
    await db.close();
  }
});

test("the offer is retired as soon as a later reply asks anything else", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await demandTurns(db, "+2348000000065");
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    await turn("₦4m annual");
    await turn("next friday or saturday");
    // After asking something else, a bare number or ordinal must not pick "Immediately" (today).
    const byNumber = await turn("1");
    const draft = await db.queryOne<{ move_in_start: string | null }>("SELECT move_in_start FROM homes_search_subscriptions WHERE status = 'draft'");
    assert.equal(draft?.move_in_start ?? null, null, "a later '1' must not save today once the offer is retired");
    assert.notEqual(byNumber.outcome, "homes_search_results");
  } finally {
    await db.close();
  }
});

test("an interruption re-renders a fresh offer that still resolves", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await demandTurns(db, "+2348000000068");
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    await turn("₦4m annual");
    await turn("help"); // re-renders a fresh offer in the same turn
    const byNumber = await turn("2");
    assert.equal(byNumber.outcome, "homes_search_results", "the fresh offer after an interruption still resolves");
    const draft = await db.queryOne<{ move_in_end: string | null }>("SELECT move_in_end FROM homes_search_subscriptions WHERE status = 'draft'");
    assert.ok(draft?.move_in_end, "typed '2' after an interruption resolves to This month");
  } finally {
    await db.close();
  }
});

test("a replayed tap event continues as a replay instead of reporting a change", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const invoke = await homesTurn(db);
  const phone = "+2348000000066";
  try {
    await invoke(phone, `${phone}-a`, "Find an apartment", "interactive");
    await invoke(phone, `${phone}-b`, "Two-bedroom flat", "text");
    await invoke(phone, `${phone}-c`, "Gwarinpa, Abuja", "text");
    const moveIn = await invoke(phone, `${phone}-d`, "₦4m annual", "text");
    const thisMonth = (moveIn.message.interactive as { type: "button"; buttons: { id: string; title: string }[] }).buttons.find((button) => button.title === "This month")!;
    await invoke(phone, `${phone}-tap`, thisMonth.id, "interactive");
    const replayed = await invoke(phone, `${phone}-tap`, thisMonth.id, "interactive");
    assert.notEqual(replayed.outcome, "homes_search_offer_rejected", "a replayed tap must not report 'Nothing was changed'");
    assert.equal(replayed.outcome, "homes_search_results", "a replayed tap continues as a replay (same next prompt)");
  } finally {
    await db.close();
  }
});

test("the offer event stays out of staff activity history", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await demandTurns(db, "+2348000000067");
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    await turn("₦4m annual"); // stores a search_offer_rendered event
    const actor: StaffActor = { userId: "staff-1", role: "ops_admin", tenantId: "neo-homes", phoneNumber: "+2348000000001", sessionId: "staff-session" };
    const entries = await listActivityHistory(db, actor, { limit: 200 });
    assert.ok(entries.some((entry) => entry.category === "search"), "recorded search events still appear in activity history");
    assert.ok(!entries.some((entry) => entry.eventType === "search_offer_rendered" || entry.eventType === "search_offer_retired"), "the offer event is excluded from staff activity history");
  } finally {
    await db.close();
  }
});

/** Drives the Homes demand conversation with a monotonic clock and a fixed phone. */
async function demandTurns(db: ReturnType<typeof openTestDatabase>, phone: string) {
  const invoke = await homesTurn(db);
  let sequence = 0;
  return async (body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text") => {
    sequence += 1;
    return await invoke(phone, `${phone}-ev-${sequence}`, body, messageType);
  };
}

/** A monotonic-clock turn helper that lets the caller choose the exact source event id. */
async function homesTurn(db: ReturnType<typeof openTestDatabase>) {
  let clock = Date.parse("2026-08-11T10:00:00.000Z");
  return async (phone: string, sourceEventId: string, body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text") => {
    clock += 60_000;
    return await processHomesConversation(db, {
      tenantId: "neo-homes",
      conversationIdentity: `homes-primary:${phone}`,
      routeId: "homes-primary",
      sourceEventId,
      traceId: `trace:${sourceEventId}`,
      event: { eventId: sourceEventId, providerMessageId: sourceEventId, fromPhoneNumber: phone, messageType, body, rawPayload: {} },
      provider: mockWhatsAppProvider,
      now: new Date(clock).toISOString(),
    });
  };
}
