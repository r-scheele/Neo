import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { guardDurableWorkerPass } from "../src/entry/dev-server";
import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { activateHomesAccessCheckout, applyHomesAccessCheckoutWebhook, createSandboxHomesAccessCheckoutProvider, startHomesAccessCheckout } from "../src/homes/mobile-access-passes/access-pass-checkout";
import { upsertHomesAccessOffer } from "../src/homes/mobile-access-passes/access-pass-offers";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextInboxEvent, completeInboxEvent, enqueueOutboxCommand, failInboxEvent, getInboxEvent, getOutboxCommand, receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { UploadStorage } from "../src/shared/uploads";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { homesErasureAuthority } from "./homes-erasure-fixture";

const TENANT = "neo-homes";
const ROUTE = "homes-primary";

async function seedParticipant(db: AppDatabase, phone: string, suffix: string) {
  return await createOrResumeHomesListingDraft(db, { tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `${ROUTE}:${phone}`, sourceRouteId: ROUTE, sourceEventId: `wamid.listing-${suffix}`, traceId: `trace-${suffix}` });
}

async function erase(db: AppDatabase, authorityDb: AppDatabase, participantId: string, suffix: string) {
  return await deleteHomesParticipantData(db, { tenantId: TENANT, participantId, actorId: "privacy-fulfilment", sourceEventId: `erase-${suffix}`, traceId: `erase-${suffix}`,
    authority: await homesErasureAuthority(authorityDb, TENANT, participantId) });
}

async function seedCheckout(db: AppDatabase, phone: string, suffix: string) {
  const draft = await seedParticipant(db, phone, suffix);
  const now = new Date().toISOString();
  const offer = await upsertHomesAccessOffer(db, { tenantId: TENANT, code: `urgency-${suffix}`, version: 1, durationHours: 24, benefits: ["instant_alerts"] as never, amountMinorUnits: 500_000,
    currency: "NGN", title: "24-hour urgency pass", summary: "Alerts arrive without the standard wait.", sortOrder: 1, status: "active", now });
  const provider = createSandboxHomesAccessCheckoutProvider({ secret: `guard-secret-${suffix}` });
  const checkout = await startHomesAccessCheckout(db, { enabled: true, tenantId: TENANT, participantId: draft.participant.id, offerId: offer.id, provider: provider.provider, traceId: `checkout-${suffix}`, now });
  const signed = (eventId: string, type: "payment_confirmed" | "payment_failed") => provider.signEvent({ eventId, type, checkoutReference: checkout.id,
    providerReference: provider.providerReferenceFor(checkout.id), amountMinorUnits: checkout.amountMinorUnits, currency: checkout.currency, occurredAt: new Date().toISOString() });
  const webhook = (on: AppDatabase, eventId: string, type: "payment_confirmed" | "payment_failed") =>
    applyHomesAccessCheckoutWebhook(on, { enabled: true, tenantId: TENANT, verifier: provider.verifier, ...signed(eventId, type) });
  return { participantId: draft.participant.id, checkout, webhook };
}

const checkoutRow = (db: AppDatabase, id: string) => db.queryOne<{ status: string; failure_code: string | null; grant_id: string | null; paid_at: string | null; payment_evidence_id: string | null }>(
  "SELECT status, failure_code, grant_id, paid_at, payment_evidence_id FROM homes_access_checkouts WHERE id = $1", [id]);
const refundReviews = (db: AppDatabase, id: string) => db.query<{ actor_id: string; after_snapshot: string }>(
  "SELECT actor_id, after_snapshot FROM audit_logs WHERE action = 'homes_access.checkout_refund_review' AND entity_id = $1 ORDER BY created_at", [id]);

test("a refund review survives a later signed payment failure and a replayed confirmation", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const seeded = await seedCheckout(db, "+2348000074001", "sticky");
    await erase(db, db, seeded.participantId, "sticky");
    assert.equal((await seeded.webhook(db, "late-pay", "payment_confirmed")).checkout.failureCode, "refund_review");
    // The provider later reports a failure for the same checkout: the money that arrived still needs review.
    assert.equal((await seeded.webhook(db, "late-fail", "payment_failed")).checkout.failureCode, "refund_review");
    assert.deepEqual(await checkoutRow(db, seeded.checkout.id), { status: "failed", failure_code: "refund_review", grant_id: null, paid_at: null, payment_evidence_id: null });
    assert.equal((await seeded.webhook(db, "late-pay", "payment_confirmed")).duplicate, true);
    assert.equal((await refundReviews(db, seeded.checkout.id)).length, 1);
  } finally { await db.close(); }
});

test("a payment whose paid write lands after erasure committed goes to refund review, not to a pass", async () => {
  // Two sessions on one schema: the webhook's transaction, and an erasure that commits in its own
  // session after the webhook's owner check, before the webhook records evidence and writes paid.
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema });
  let peer: AppDatabase | undefined;
  try {
    await runMigrations(db);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const seeded = await seedCheckout(db, "+2348000074002", "race");
    // The deletion request exists before the race, as it would when staff or the app confirmed it.
    const authority = await homesErasureAuthority(db, TENANT, seeded.participantId);
    let erasure = "not run";
    const withEraseBeforeEvidence = (transaction: AppDatabase): AppDatabase => new Proxy(transaction, {
      get(target, property) {
        if (property === "execute") {
          return async (sql: string, params?: unknown[]) => {
            if (/INSERT INTO homes_access_payment_evidence/.test(sql) && erasure === "not run") {
              erasure = "running";
              erasure = await deleteHomesParticipantData(peer!, { tenantId: TENANT, participantId: seeded.participantId, actorId: "privacy-fulfilment", sourceEventId: "erase-race", traceId: "erase-race", authority })
                .then(() => "committed", (error: Error) => `failed: ${error.message}`);
            }
            return target.execute(sql, params as never);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const wrapped = new Proxy(db, {
      get(target, property) {
        if (property === "transaction") return (callback: (transaction: AppDatabase) => Promise<unknown>) => target.transaction((transaction) => callback(withEraseBeforeEvidence(transaction)));
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = await seeded.webhook(wrapped, "race-pay", "payment_confirmed");
    assert.equal(erasure, "committed");
    assert.deepEqual([result.checkout.status, result.checkout.failureCode], ["failed", "refund_review"]);
    const row = await checkoutRow(db, seeded.checkout.id);
    assert.deepEqual([row?.status, row?.failure_code, row?.grant_id, row?.paid_at], ["failed", "refund_review", null, null]);
    // Erasure could not see evidence recorded after it committed; the webhook clears it itself.
    assert.equal(Number((await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM homes_access_payment_evidence WHERE participant_id = $1 AND (evidence_json <> '{}' OR amount_minor_units IS NOT NULL OR currency IS NOT NULL)", [seeded.participantId]))?.count), 0);
    const reviews = await refundReviews(db, seeded.checkout.id);
    assert.equal(reviews.length, 1);
    assert.equal(JSON.parse(reviews[0]!.after_snapshot).reason, "paid_during_privacy_erasure");
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'homes_access.checkout_paid' AND entity_id = $1", [seeded.checkout.id]))?.count), 0);
  } finally {
    await peer?.close();
    await db.close();
  }
});

test("erasure moves a paid checkout that never became a pass to refund review, with an audit row", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const seeded = await seedCheckout(db, "+2348000074003", "paid");
    assert.equal((await seeded.webhook(db, "paid", "payment_confirmed")).checkout.status, "paid");
    await erase(db, db, seeded.participantId, "paid");
    const row = await checkoutRow(db, seeded.checkout.id);
    assert.deepEqual([row?.status, row?.failure_code, row?.grant_id], ["failed", "refund_review", null]);
    const reviews = await refundReviews(db, seeded.checkout.id);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.actor_id, "homes-privacy");
    assert.deepEqual(JSON.parse(reviews[0]!.after_snapshot), { status: "failed", failureCode: "refund_review", reason: "paid_before_privacy_erasure", amountMinorUnits: 500_000, currency: "NGN" });
    // The pass cannot be activated afterwards, and a later failure callback leaves the review in place.
    await assert.rejects(() => activateHomesAccessCheckout(db, { enabled: true, tenantId: TENANT, checkoutId: seeded.checkout.id, participantId: seeded.participantId, traceId: "activate" }));
    await seeded.webhook(db, "paid-fail", "payment_failed");
    assert.equal((await checkoutRow(db, seeded.checkout.id))?.failure_code, "refund_review");
  } finally { await db.close(); }
});

/** A Homes message from the number, and an unrelated reply queued behind it in the same worker pass. */
async function seedInbound(db: AppDatabase, phone: string, suffix: string) {
  const inbound = await receiveInboxEvent(db, { tenantId: TENANT, domain: "homes", provider: "mock", eventType: "whatsapp_message", providerEventId: `wamid.${suffix}`, conversationKey: `${ROUTE}:${phone}`,
    payload: { providerMessageId: `wamid.${suffix}`, fromPhoneNumber: phone, text: `call me on ${phone}`, channelRoute: { tenantId: TENANT, domain: "homes", routeId: ROUTE } } });
  const unrelated = await enqueueOutboxCommand(db, { tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: `${ROUTE}:+2348000074999`,
    payload: { to: "+2348000074999", body: "Unrelated" }, idempotencyKey: `unrelated-${suffix}`, orderingSequence: 1, provider: "mock" });
  return { inboxId: inbound.event.id, unrelatedId: unrelated.command.id };
}

test("a Homes message erased after its claim is settled under the conversation lock without running its handler", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000074011";
    const draft = await seedParticipant(db, phone, "claimed");
    const { inboxId, unrelatedId } = await seedInbound(db, phone, "claimed");
    // Erasure commits after the worker claimed the message, before it enters the conversation lock.
    let erased = false;
    const wrapped = new Proxy(db, {
      get(target, property) {
        if (property === "withAdvisoryLock") {
          return async (key: string, callback: () => Promise<unknown>) => {
            if (key === `conversation:${ROUTE}:${phone}` && !erased) { erased = true; await erase(db, db, draft.participant.id, "claimed"); }
            return target.withAdvisoryLock(key, callback as never);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let handled = 0;
    const result = await runDurableWorkerOnce(wrapped, { inbox: async () => { handled += 1; return { outcome: "replied" }; }, outbox: async () => ({ providerReference: "wamid.unrelated" }) }, { workerId: "worker-claimed" });
    assert.equal(erased, true);
    assert.equal(handled, 0, "the erased message reached its handler");
    assert.equal(result.inbox?.id, inboxId);
    assert.deepEqual(await db.queryOne("SELECT status, error_type, payload_json, privacy_erased_at IS NOT NULL AS erased FROM inbox_events WHERE id = $1", [inboxId]),
      { status: "dead_letter", error_type: "privacy_erased", payload_json: "{}", erased: true });
    // The same pass still delivers the next unrelated reply.
    assert.equal(result.outbox?.id, unrelatedId);
    assert.equal((await getOutboxCommand(db, unrelatedId)).status, "completed");
  } finally { await db.close(); }
});

test("an erasure committed while a Homes message is being handled leaves the worker pass whole", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000074012";
    const draft = await seedParticipant(db, phone, "handling");
    const { inboxId, unrelatedId } = await seedInbound(db, phone, "handling");
    const result = await runDurableWorkerOnce(db, {
      inbox: async () => { await erase(db, db, draft.participant.id, "handling"); return { outcome: "replied" }; },
      outbox: async () => ({ providerReference: "wamid.unrelated" }),
    }, { workerId: "worker-handling" });
    assert.equal(result.inbox?.id, inboxId);
    assert.deepEqual(await db.queryOne("SELECT status, result_json, privacy_erased_at IS NOT NULL AS erased FROM inbox_events WHERE id = $1", [inboxId]),
      { status: "dead_letter", result_json: null, erased: true });
    assert.equal(result.outbox?.id, unrelatedId);
    assert.equal((await getOutboxCommand(db, unrelatedId)).status, "completed");
    // A late completion or failure from that worker records nothing on the erased row.
    const erasedRow = await getInboxEvent(db, inboxId);
    assert.equal((await completeInboxEvent(db, inboxId, { echoed: phone })).status, "dead_letter");
    assert.equal((await failInboxEvent(db, erasedRow, new Error(`send to ${phone} failed`))).status, "dead_letter");
    assert.deepEqual(await db.queryOne("SELECT result_json, error_message FROM inbox_events WHERE id = $1", [inboxId]), { result_json: null, error_message: null });
    // A row that was never claimed still refuses settlement.
    const other = await receiveInboxEvent(db, { tenantId: TENANT, domain: "homes", provider: "mock", eventType: "whatsapp_message", providerEventId: "wamid.unclaimed", conversationKey: `${ROUTE}:+2348000074998`,
      payload: { providerMessageId: "wamid.unclaimed", fromPhoneNumber: "+2348000074998", channelRoute: { tenantId: TENANT, domain: "homes", routeId: ROUTE } } });
    await assert.rejects(() => completeInboxEvent(db, other.event.id, {}), /not claimed for completion/);
  } finally { await db.close(); }
});

test("the runtime inbox handler never dispatches a claimed message that erasure emptied", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000074013";
    const sent: WhatsAppOutboundMessage[] = [];
    const storage: UploadStorage = { async get() { throw new Error("none"); }, async put() {}, async remove() {} };
    const provider = { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) { sent.push(message); return { providerMessageId: `wamid.s${sent.length}`, rawPayload: {} }; } };
    const handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true, homesSupplyEnabled: true,
      homesDemandEnabled: true, homesMatchingEnabled: true, appUrl: "http://127.0.0.1:3290", uploadStorage: storage } as never);
    const inbound = (id: string, body: string) => receiveInboxEvent(db, { tenantId: TENANT, domain: "homes", eventContractVersion: "neo-homes-provider-events-v1", provider: "mock", eventType: "whatsapp_message",
      providerEventId: id, conversationKey: `${ROUTE}:${phone}`, traceId: id,
      payload: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType: "text", body, rawPayload: {}, channelRoute: { routeId: ROUTE, domain: "homes" } } } as never);
    const first = await inbound("wamid.first", "Hi, I want to rent a flat");
    await handlers.inbox((await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }))!);
    await completeInboxEvent(db, first.event.id, {});
    const participant = await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE canonical_phone = $1", [phone]);
    assert.ok(participant, "the first message enrols the participant");
    await inbound("wamid.second", "My budget is 2 million, call me on 0800 007 4013");
    const claimed = (await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }))!;
    const sendsBefore = sent.length;
    await erase(db, db, participant.id, "runtime");
    assert.deepEqual(await handlers.inbox(claimed), { outcome: "privacy_erased" });
    assert.equal(sent.length, sendsBefore, "a reply was sent to the erased number");
    assert.equal((await completeInboxEvent(db, claimed.id, {})).status, "dead_letter");
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_participants WHERE canonical_phone = $1", [phone]))?.count), 0, "the erased message enrolled the number again");
  } finally { await db.close(); }
});

test("a failed worker pass is contained and logs only the error name and a stable code", async () => {
  const lines: Array<[string, { error: string; code: string }]> = [];
  const log = (message: string, fields: { error: string; code: string }) => { lines.push([message, fields]); };
  await guardDurableWorkerPass(async () => { throw Object.assign(new Error("send to +2348000074021 failed"), { code: "ECONNRESET" }); }, log);
  await guardDurableWorkerPass(async () => { throw Object.assign(new TypeError("row for 08000074021"), { code: "call 0800 007 4021" }); }, log);
  await guardDurableWorkerPass(async () => { throw "+2348000074021"; }, log);
  await guardDurableWorkerPass(async () => undefined, log);
  await guardDurableWorkerPass(async () => { throw new Error("silent"); });
  assert.deepEqual(lines, [
    ["Durable worker pass failed", { error: "Error", code: "ECONNRESET" }],
    ["Durable worker pass failed", { error: "TypeError", code: "unclassified" }],
    ["Durable worker pass failed", { error: "UnknownError", code: "unclassified" }],
  ]);
  assert.doesNotMatch(JSON.stringify(lines), /8000074021/);
});

test("trigger functions ignore an allowance planted earlier on the search path", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const evil = `probe_evil_${Math.random().toString(36).slice(2, 10)}`;
  try {
    const phone = "+2348000074031";
    const seeded = await seedParticipant(db, phone, "evil");
    await createOrResumeHomesSearchDraft(db, { tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `${ROUTE}:${phone}`, sourceRouteId: ROUTE, sourceEventId: "wamid.search-evil", traceId: "trace-search-evil" });
    const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
    const authority = await homesErasureAuthority(db, TENANT, seeded.participant.id);
    await db.execute(`CREATE SCHEMA ${evil}`);
    await db.execute(`CREATE FUNCTION ${evil}.homes_privacy_erasure_update_allowed(text, jsonb, jsonb) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$`);
    const events = await db.query("SELECT * FROM homes_listing_events WHERE listing_id = $1 ORDER BY id", [seeded.listing.id]);
    for (const table of ["homes_listing_events", "homes_search_events"]) {
      await assert.rejects(() => db.transaction(async (transaction) => {
        await transaction.execute(`SET LOCAL search_path = ${evil}, ${schema}`);
        await transaction.execute("SELECT set_config('neo.homes_erasure_scope', $1, true)", [`${TENANT}|${seeded.participant.id}|${phone.slice(-10)}|homes:${authority.requestId}`]);
        await transaction.execute(`UPDATE ${schema}.${table} SET actor_id = 'tampered' WHERE tenant_id = $1`, [TENANT]);
      }), /immutable/, table);
    }
    assert.deepEqual(await db.query("SELECT * FROM homes_listing_events WHERE listing_id = $1 ORDER BY id", [seeded.listing.id]), events);
    // Every Homes trigger and privacy routine resolves names in the migration schema only.
    const unpinned = await db.query<{ proname: string }>(
      `SELECT proname FROM pg_proc WHERE pronamespace = current_schema()::regnamespace
         AND (proname LIKE 'reject_homes_%' OR proname IN ('protect_homes_inspection_offer', 'homes_privacy_erasure_update_allowed', 'homes_privacy_redact_participant_history', 'homes_privacy_connection_subject_owned'))
         AND NOT (COALESCE(proconfig, '{}') @> ARRAY[format('search_path=%s, pg_temp', current_schema())])`,
    );
    assert.deepEqual(unpinned.map((row) => row.proname).filter((name) => /^reject_homes_(listing|search|connection|access|journey|inspection)_event_mutation$|^protect_homes_inspection_offer$|^homes_privacy_/.test(name)), []);
  } finally {
    await db.execute(`DROP SCHEMA IF EXISTS ${evil} CASCADE`).catch(() => undefined);
    await db.close();
  }
});
