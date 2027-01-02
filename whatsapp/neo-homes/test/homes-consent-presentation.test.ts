import "../../../platform/neo-api/test/support/block-network";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { UploadStorage } from "../../../platform/neo-api/src/shared/uploads";
import { confirmFixtureRentalCosts } from "../../../platform/neo-api/test/homes-rental-cost-fixture";
import {
  addHomesListingMedia, createOrResumeHomesListingDraft, publishHomesListing, setHomesListingLocation,
  stageHomesListingPublication, updateHomesListingDetails, type HomesListing, type HomesListingFee,
} from "../../../platform/neo-api/src/homes/homes-listings";
import { processHomesConversation } from "../src/homes-conversation";

const CONTROL_ID = /^[0-9a-f]{32}\.\d{1,}\.[0-9a-f]{12}$/;
const jpeg = readFileSync(new URL("../../../platform/neo-api/assets/lab/sample-room.jpg", import.meta.url));
const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };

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

test("a foreign control id cannot resolve to an offer choice", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const turn = await reachConsent(db, "+2348000000207");
  try {
    const foreign = await turn("00000000-0000-4000-8000-000000000000.0.abcdef123456", "interactive");
    assert.notEqual(foreign.outcome, "homes_search_review_ready");
    assert.equal((await draftState(db, "+2348000000207"))?.notification_consent, false);
  } finally { await db.close(); }
});

test("an expired accept tap never enables alerts", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const phone = "+2348000000212";
  const turn = await consentWithClock(db, phone);
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    await turn("₦4m annual");
    const consent = await turn("This month");
    const accept = consent.message.interactive?.type === "button" ? consent.message.interactive.buttons.find((b) => b.title === "Enable match alerts") : undefined;
    assert.ok(accept, JSON.stringify(consent.message));
    // Advance past the 15-minute offer expiry, then tap accept.
    const expired = await turn(accept.id, "interactive", 16 * 60_000);
    assert.equal(expired.outcome, "homes_search_offer_rejected");
    assert.match(expired.message.body ?? "", /expired/i);
    assert.equal((await draftState(db, phone))?.notification_consent, false);
  } finally { await db.close(); }
});

test("a superseded accept tap never enables alerts", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const phone = "+2348000000213";
  const turn = await consentWithClock(db, phone);
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    await turn("₦4m annual");
    const consent = await turn("This month");
    const oldAccept = consent.message.interactive?.type === "button" ? consent.message.interactive.buttons.find((b) => b.title === "Enable match alerts") : undefined;
    assert.ok(oldAccept, JSON.stringify(consent.message));
    // Re-render a fresh consent offer so the original offer is superseded.
    await turn("no vex");
    const superseded = await turn(oldAccept.id, "interactive");
    assert.equal(superseded.outcome, "homes_search_offer_rejected", "a superseded accept tap must not consent");
    assert.equal((await draftState(db, phone))?.notification_consent, false);
  } finally { await db.close(); }
});

test("a retried decline tap still declines and does not retire the offer", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const phone = "+2348000000214";
  const turn = await consentWithClock(db, phone);
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    await turn("₦4m annual");
    const consent = await turn("This month");
    const decline = consent.message.interactive?.type === "button" ? consent.message.interactive.buttons.find((b) => b.title === "No alerts") : undefined;
    assert.ok(decline, JSON.stringify(consent.message));
    const first = await turn(decline.id, "interactive");
    assert.equal(first.outcome, "homes_search_saved_private");
    const retried = await turn(decline.id, "interactive");
    assert.equal(retried.outcome, "homes_search_saved_private", "a retried decline tap still declines, never 'not recognised'");
    assert.equal((await draftState(db, phone))?.notification_consent, false);
  } finally { await db.close(); }
});

test("with demand off, a tap must not record consent but a decline is honoured", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const phone = "+2348000000215";
  const turn = await consentWithClock(db, phone);
  try {
    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa, Abuja");
    await turn("₦4m annual");
    const consent = await turn("This month");
    const accept = consent.message.interactive?.type === "button" ? consent.message.interactive.buttons.find((b) => b.title === "Enable match alerts") : undefined;
    const decline = consent.message.interactive?.type === "button" ? consent.message.interactive.buttons.find((b) => b.title === "No alerts") : undefined;
    assert.ok(accept && decline, JSON.stringify(consent.message));

    const accepted = await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary",
      sourceEventId: `${phone}-demand-off-accept`, traceId: `trace-demand-off`,
      event: { eventId: `${phone}-demand-off-accept`, providerMessageId: `${phone}-demand-off-accept`, fromPhoneNumber: phone, messageType: "interactive", body: accept.id, rawPayload: {} },
      provider: mockWhatsAppProvider, now: "2026-08-11T10:06:00.000Z", features: { supply: true, demand: false, matching: true },
    });
    assert.notEqual(accepted.outcome, "homes_search_review_ready", "with demand off, an accept tap must not record consent");
    assert.match(accepted.message.body ?? "", /not available right now/i, "demand off says unavailable, not 'not recognised'");
    assert.equal((await draftState(db, phone))?.notification_consent, false);

    const declined = await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary",
      sourceEventId: `${phone}-demand-off-decline`, traceId: `trace-demand-off-decline`,
      event: { eventId: `${phone}-demand-off-decline`, providerMessageId: `${phone}-demand-off-decline`, fromPhoneNumber: phone, messageType: "interactive", body: decline.id, rawPayload: {} },
      provider: mockWhatsAppProvider, now: "2026-08-11T10:07:00.000Z", features: { supply: true, demand: false, matching: true },
    });
    assert.equal(declined.outcome, "homes_search_saved_private", "with demand off, a decline is still honoured");
  } finally { await db.close(); }
});

test("a long results body is sent as plain text with the question and privacy line intact", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const phone = "+2348000000216";
  const turn = await consentWithClock(db, phone);
  try {
    // Seed three matching published listings whose long fields push the results body over 1024.
    await seedLongListing(db, "+2348000000216-supplier", `Gwarinpa, ${"y".repeat(145)}`);
    await seedLongListing(db, "+2348000000217-supplier", `Gwarinpa, ${"z".repeat(145)}`);
    await seedLongListing(db, "+2348000000218-supplier", `Gwarinpa, ${"w".repeat(145)}`);

    await turn("Find an apartment", "interactive");
    await turn("Two-bedroom flat");
    await turn("Gwarinpa"); // single-part area so the "Gwarinpa, xxx" listings match
    await turn("₦4m annual");
    const consent = await turn("This month");

    assert.equal(consent.outcome, "homes_search_results");
    assert.equal(consent.message.messageType, "text", "a long results body is plain text, no offer");
    assert.ok((consent.message.body ?? "").includes("Would you like to save this request and let Neo notify you"), "the consent question is intact");
    assert.ok((consent.message.body ?? "").includes("Exact addresses, contacts and restricted media stay private."), "the privacy line is intact");
    assert.equal(consent.message.interactive, undefined, "no buttons for a long results body");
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

/** A clock-adjustable turn helper whose last argument advances the clock (default 60s). */
async function consentWithClock(db: Db, phone: string) {
  let clock = Date.parse("2026-08-11T10:00:00.000Z");
  let sequence = 0;
  return async (body: string, messageType: WhatsAppInboundWebhookEvent["messageType"] = "text", advanceMs = 60_000) => {
    sequence += 1;
    clock += advanceMs;
    return await processHomesConversation(db, {
      tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary",
      sourceEventId: `${phone}-ev-${sequence}`, traceId: `trace-${sequence}`,
      event: { eventId: `${phone}-ev-${sequence}`, providerMessageId: `${phone}-ev-${sequence}`, fromPhoneNumber: phone, messageType, body, rawPayload: {} },
      provider: mockWhatsAppProvider, now: new Date(clock).toISOString(),
    });
  };
}

/** Publishes one matching listing with a caller-chosen (possibly long) area label. */
async function seedLongListing(db: AppDatabase, supplierPhone: string, area: string): Promise<HomesListing> {
  const tenantId = "neo-homes";
  const created = await createOrResumeHomesListingDraft(db, { tenantId, actorId: supplierPhone, phoneNumber: supplierPhone, conversationIdentity: `homes-primary:${supplierPhone}`, sourceRouteId: "homes-primary", sourceEventId: `listing:${supplierPhone}`, traceId: `trace:listing:${supplierPhone}`, now: "2026-08-03T10:00:00.000Z" });
  const scope = { tenantId, actorId: supplierPhone, ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: `homes-primary:${supplierPhone}` };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude: 9.0765, longitude: 7.3986, source: "whatsapp_shared_location", sourceEventId: `location:${supplierPhone}`, traceId: `trace:location:${supplierPhone}`, now: "2026-08-03T10:01:00.000Z" });
  listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: `Two-bedroom flat ${"x".repeat(95)}`, rentMinorUnits: 3_500_000_00, rentPeriod: "annual", rentPeriodsDueUpfront: 1, feesConfirmed: true, availabilityDate: "2026-08-05", areaLabel: area, sourceEventId: `details:${supplierPhone}`, traceId: `trace:details:${supplierPhone}`, now: "2026-08-03T10:02:00.000Z" });
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "interior", provider: "meta", providerMediaId: `inside:${supplierPhone}`, providerMessageId: `inside:${supplierPhone}`, sourceEventId: `inside:${supplierPhone}`, traceId: `trace:inside:${supplierPhone}`, file: { contentType: "image/jpeg", fileName: "inside.jpg", data: jpeg }, now: "2026-08-03T10:03:00.000Z" })).listing;
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "exterior", provider: "meta", providerMediaId: `outside:${supplierPhone}`, providerMessageId: `outside:${supplierPhone}`, sourceEventId: `outside:${supplierPhone}`, traceId: `trace:outside:${supplierPhone}`, file: { contentType: "image/jpeg", fileName: "outside.jpg", data: jpeg }, now: "2026-08-03T10:04:00.000Z" })).listing;
  listing = await confirmFixtureRentalCosts(db, scope, "2026-08-03T10:04:30.000Z");
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: listing.version, sourceEventId: `review:${supplierPhone}`, traceId: `trace:review:${supplierPhone}`, expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
  const published = await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: `publish:${supplierPhone}`, traceId: `trace:publish:${supplierPhone}`, now: "2026-08-03T10:06:00.000Z" });
  // The mobile published-listing read checks expiry against the real wall clock, so keep the
  // fixture listing unexpired for the duration of the test run.
  await db.execute("UPDATE homes_listings SET expires_at = '2030-01-01T00:00:00.000Z' WHERE id = $1", [published.id]);
  return published;
}
