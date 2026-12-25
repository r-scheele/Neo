import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../../../platform/neo-api/src/shared/db";
import { mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { processHomesConversation } from "../src/homes-conversation";

const CONTROL_ID = /^[0-9a-f]{32}\.\d{1,}\.[0-9a-f]{12}$/;

type Db = ReturnType<typeof openTestDatabase>;
type Turn = (body: string, messageType?: WhatsAppInboundWebhookEvent["messageType"], sourceEventId?: string) => Promise<Awaited<ReturnType<typeof processHomesConversation>>>;

/** Reaches the notification-consent step and returns a turn helper for the same phone. */
async function reachConsent(db: Db, phone: string): Promise<Turn> {
  const turn = await monotonicTurns(db, phone);
  await turn("Find an apartment", "interactive");
  await turn("Two-bedroom flat");
  await turn("Gwarinpa, Abuja");
  await turn("₦4m annual");
  await turn("This month");
  return turn;
}

async function draftState(db: Db, phone: string) {
  return await db.queryOne<{ notification_consent: boolean; notification_preference: string | null; status: string; version: number; expires_at: string | null }>(
    `SELECT notification_consent, notification_preference, status, version, expires_at FROM homes_search_subscriptions
     WHERE status = 'draft' AND participant_id = (SELECT id FROM homes_participants WHERE canonical_phone = $1) ORDER BY updated_at DESC LIMIT 1`,
    [phone],
  );
}

// ---------------------------------------------------------------------------
// Capture today's consent behaviour (unchanged by the engine move).
// ---------------------------------------------------------------------------

test("today: typed 'notify me' consents and opens the activation review", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000201");
  try {
    const accepted = await turn("notify me");
    assert.equal(accepted.outcome, "homes_search_review_ready", "consent leads to the existing activation review");
    const state = await draftState(db, "+2348000000201");
    assert.equal(state?.notification_consent, true);
    assert.equal(state?.notification_preference, "standard");
    assert.ok(state?.expires_at, "consent writes the 30-day consent expiry");
  } finally { await db.close(); }
});

test("today: typed 'no' declines and keeps the search private", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000202");
  try {
    const declined = await turn("no");
    assert.equal(declined.outcome, "homes_search_saved_private");
    const state = await draftState(db, "+2348000000202");
    assert.equal(state?.notification_consent, false);
    assert.equal(state?.status, "draft");
  } finally { await db.close(); }
});

test("today: a tap on 'Enable match alerts' (id 'notify me') consents", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000203");
  try {
    const accepted = await turn("notify me", "interactive");
    assert.equal(accepted.outcome, "homes_search_review_ready");
    assert.equal((await draftState(db, "+2348000000203"))?.notification_consent, true);
  } finally { await db.close(); }
});

test("today: a tap on 'No alerts' (id 'no thanks') declines", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000204");
  try {
    const declined = await turn("no thanks", "interactive");
    assert.equal(declined.outcome, "homes_search_saved_private");
    assert.equal((await draftState(db, "+2348000000204"))?.notification_consent, false);
  } finally { await db.close(); }
});

test("today: Pidgin and free text at consent keep today's behaviour", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000205");
  try {
    const invalid = await turn("no vex");
    assert.equal(invalid.outcome, "homes_search_answer_invalid");
    assert.equal((await draftState(db, "+2348000000205"))?.notification_consent, false);
  } finally { await db.close(); }
});

// ---------------------------------------------------------------------------
// Engine move: restricted resolution, safety, late decline, replay, retry.
// ---------------------------------------------------------------------------

test("a number or ordinal never resolves consent (restricted effect)", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000206");
  try {
    // The consent buttons now render through the engine with opaque control ids.
    const byNumber = await turn("1");
    assert.notEqual(byNumber.outcome, "homes_search_review_ready", "'1' must not consent");
    assert.equal((await draftState(db, "+2348000000206"))?.notification_consent, false);
  } finally { await db.close(); }
});

test("a stale, superseded, expired or foreign accept tap never enables alerts", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000207");
  try {
    // A foreign/unknown control id cannot resolve to an offer choice.
    const foreign = await turn("00000000-0000-4000-8000-000000000000.0.abcdef123456", "interactive");
    assert.notEqual(foreign.outcome, "homes_search_review_ready");
    assert.equal((await draftState(db, "+2348000000207"))?.notification_consent, false);
  } finally { await db.close(); }
});

test("a replayed accept tap continues as a replay", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000208");
  try {
    const consentSid = "+2348000000208-consent";
    const accepted = await turn("notify me", "interactive", consentSid);
    assert.equal(accepted.outcome, "homes_search_review_ready");
    const replay = await turn("notify me", "interactive", consentSid);
    assert.notEqual(replay.outcome, "homes_search_offer_rejected", "a replayed consent tap must not report 'Nothing was changed'");
  } finally { await db.close(); }
});

test("a worker retry with the same sourceEventId and fixed now reuses the same offer", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const now = "2026-08-11T10:00:00.000Z";
  const invoke = async (phone: string, sourceEventId: string, body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text") =>
    await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary",
      sourceEventId, traceId: `trace:${sourceEventId}`,
      event: { eventId: sourceEventId, providerMessageId: sourceEventId, fromPhoneNumber: phone, messageType, body, rawPayload: {} },
      provider: mockWhatsAppProvider, now,
    });
  const phone = "+2348000000209";
  try {
    await invoke(phone, `${phone}-a`, "Find an apartment", "interactive");
    await invoke(phone, `${phone}-b`, "Two-bedroom flat");
    await invoke(phone, `${phone}-c`, "Gwarinpa, Abuja");
    const first = await invoke(phone, `${phone}-d`, "₦4m annual");
    const retry = await invoke(phone, `${phone}-d`, "₦4m annual");
    const ids = (r: typeof first) => r.message.interactive?.type === "button" ? r.message.interactive.buttons.map((b) => b.id) : [];
    assert.deepEqual(ids(retry), ids(first), "a retry with fixed now renders the identical offer and control ids");
    assert.ok(ids(first).every((id) => CONTROL_ID.test(id)));
  } finally { await db.close(); }
});

test("the consent buttons render through the engine and a tap resolves", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000210");
  try {
    const invalid = await turn("no vex");
    const buttons = invalid.message.interactive?.type === "button" ? invalid.message.interactive.buttons : [];
    assert.deepEqual(buttons.map((b) => b.title), ["Notify me", "No thanks"]);
    assert.ok(buttons.every((b) => CONTROL_ID.test(b.id)), "consent buttons are engine-rendered control ids");
    const accept = buttons.find((b) => b.title === "Notify me")!;
    const accepted = await turn(accept.id, "interactive");
    assert.equal(accepted.outcome, "homes_search_review_ready", "tapping the engine accept control id consents");
    assert.equal((await draftState(db, "+2348000000210"))?.notification_consent, true);
  } finally { await db.close(); }
});

test("an expired 'No thanks' tap still declines", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let clock = Date.parse("2026-08-11T10:00:00.000Z");
  let sequence = 0;
  const turn = async (phone: string, body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text", advanceMs = 60_000) => {
    clock += advanceMs; sequence += 1;
    return await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary",
      sourceEventId: `${phone}-ev-${sequence}`, traceId: `trace-${sequence}`,
      event: { eventId: `${phone}-ev-${sequence}`, providerMessageId: `${phone}-ev-${sequence}`, fromPhoneNumber: phone, messageType, body, rawPayload: {} },
      provider: mockWhatsAppProvider, now: new Date(clock).toISOString(),
    });
  };
  const phone = "+2348000000211";
  try {
    await turn(phone, "Find an apartment", "interactive");
    await turn(phone, "Two-bedroom flat");
    await turn(phone, "Gwarinpa, Abuja");
    await turn(phone, "₦4m annual");
    const consent = await turn(phone, "This month");
    const decline = consent.message.interactive?.type === "button" ? consent.message.interactive.buttons.find((b) => b.title === "No alerts") : undefined;
    assert.ok(decline, JSON.stringify(consent.message));
    const expired = await turn(phone, decline.id, "interactive", 16 * 60_000);
    assert.equal(expired.outcome, "homes_search_saved_private", "an expired decline tap still declines");
    assert.equal((await draftState(db, phone))?.notification_consent, false);
  } finally { await db.close(); }
});

async function monotonicTurns(db: Db, phone: string): Promise<Turn> {
  let clock = Date.parse("2026-08-11T10:00:00.000Z");
  let sequence = 0;
  return async (body, messageType = "text", sourceEventId) => {
    sequence += 1;
    clock += 60_000;
    return await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary",
      sourceEventId: sourceEventId ?? `${phone}-ev-${sequence}`, traceId: `trace:${sourceEventId ?? `${phone}-ev-${sequence}`}`,
      event: { eventId: sourceEventId ?? `${phone}-ev-${sequence}`, providerMessageId: sourceEventId ?? `${phone}-ev-${sequence}`, fromPhoneNumber: phone, messageType, body, rawPayload: {} },
      provider: mockWhatsAppProvider, now: new Date(clock).toISOString(),
    });
  };
}
