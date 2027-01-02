import "./support/block-network";
import { createPlatformLifecycleRecorder } from "../src/shared/platform/domain-observability";
import { readQueueTrace } from "../src/shared/queue-observability";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { once } from "node:events";
import { createAppServer, guardDurableWorkerPass } from "../src/entry/dev-server";
import { createOrResumeHomesListingDraft, reportHomesListing } from "../src/homes/homes-listings";
import { registerHomesDeviceToken } from "../src/homes/mobile-privacy-notifications/devices";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { activateHomesAccessCheckout, applyHomesAccessCheckoutWebhook, createSandboxHomesAccessCheckoutProvider, startHomesAccessCheckout } from "../src/homes/mobile-access-passes/access-pass-checkout";
import { upsertHomesAccessOffer } from "../src/homes/mobile-access-passes/access-pass-offers";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextInboxEvent, completeInboxEvent, enqueueOutboxCommand, failInboxEvent, getInboxEvent, getOutboxCommand, receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { RuntimeEnv } from "../src/shared/env";
import type { UploadStorage } from "../src/shared/uploads";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";
import { applyToInspect } from "../src/homes/mobile-inspection-trust/providers";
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

test("a confirmation for a checkout that had already failed, racing an erasure that leaves it alone, goes to refund review", async () => {
  // Erasure closes only open and paid checkouts. One that failed before it keeps its failure, so the
  // paid write is stopped by the erased owner alone when a late confirmation passes the owner check first.
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema });
  let peer: AppDatabase | undefined;
  try {
    await runMigrations(db);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const seeded = await seedCheckout(db, "+2348000074004", "failed-race");
    assert.equal((await seeded.webhook(db, "failed-first", "payment_failed")).checkout.failureCode, "provider_failed");
    const authority = await homesErasureAuthority(db, TENANT, seeded.participantId);
    let erasure = "not run";
    const wrapped = new Proxy(db, {
      get(target, property) {
        if (property === "transaction") return (callback: (transaction: AppDatabase) => Promise<unknown>) => target.transaction((transaction) => callback(new Proxy(transaction, {
          get(inner, name) {
            if (name === "execute") return async (sql: string, params?: unknown[]) => {
              if (/INSERT INTO homes_access_payment_evidence/.test(sql) && erasure === "not run") {
                erasure = "running";
                erasure = await deleteHomesParticipantData(peer!, { tenantId: TENANT, participantId: seeded.participantId, actorId: "privacy-fulfilment", sourceEventId: "erase-failed-race", traceId: "erase-failed-race", authority })
                  .then(() => "committed", (error: Error) => `failed: ${error.message}`);
              }
              return inner.execute(sql, params as never);
            };
            const value = Reflect.get(inner, name);
            return typeof value === "function" ? value.bind(inner) : value;
          },
        })));
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = await seeded.webhook(wrapped, "late-pay", "payment_confirmed");
    assert.equal(erasure, "committed");
    assert.deepEqual([result.checkout.status, result.checkout.failureCode], ["failed", "refund_review"]);
    const row = await checkoutRow(db, seeded.checkout.id);
    assert.deepEqual([row?.status, row?.failure_code, row?.grant_id, row?.paid_at], ["failed", "refund_review", null, null]);
    const reviews = await refundReviews(db, seeded.checkout.id);
    assert.deepEqual(reviews.map((review) => JSON.parse(review.after_snapshot).reason), ["paid_during_privacy_erasure"]);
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
    const original = await getInboxEvent(db, inboxId);
    const note = await enqueueOutboxCommand(db, { tenantId: TENANT, domain: "homes", provider: "mock",
      commandType: "domain_notification", aggregateType: "synthetic", aggregateId: "r2-erasure-notification",
      payload: { recipientParticipantId: draft.participant.id }, idempotencyKey: `notification:${draft.participant.id}`, orderingSequence: 0 });
    for (const [kind, row] of [["inbox_event", original], ["outbox_command", note.command]] as const) {
      await createPlatformLifecycleRecorder(db, {
        traceId: row.traceId, tenantId: TENANT, domain: "homes", sourceType: kind, sourceId: row.id,
      }).record({ eventKey: `old-r2:${row.id}`, stage: "queue", outcome: "started", occurredAt: new Date().toISOString() });
    }
    await assert.rejects(db.execute("DELETE FROM platform_lifecycle_events WHERE source_id = $1", [inboxId]), /immutable/);
    assert.ok(await readQueueTrace(db, TENANT, original.traceId));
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
    await createPlatformLifecycleRecorder(db, {
      traceId: original.traceId, tenantId: TENANT, domain: "homes", sourceType: "inbox_event", sourceId: inboxId,
    }).record({ eventKey: "synthetic-legacy-late-r2", stage: "queue", outcome: "completed", occurredAt: new Date().toISOString() });
    assert.deepEqual(await db.query(
      `SELECT lifecycle.id FROM platform_lifecycle_events lifecycle
       JOIN inbox_events inbox ON inbox.id = lifecycle.source_id AND inbox.provider_event_id = $1
       UNION ALL
       SELECT lifecycle.id FROM platform_lifecycle_events lifecycle
       JOIN outbox_commands outbox ON outbox.id = lifecycle.source_id AND outbox.idempotency_key = $2`,
      [original.providerEventId, note.command.idempotencyKey],
    ), []);
    assert.equal(await readQueueTrace(db, TENANT, original.traceId), undefined);
    assert.equal(await readQueueTrace(db, TENANT, note.command.traceId), undefined);
    assert.deepEqual(await db.query("SELECT trace_id FROM inbox_events WHERE id = $1 UNION ALL SELECT trace_id FROM outbox_commands WHERE id = $2",
      [inboxId, note.command.id]), [{ trace_id: "[erased]" }, { trace_id: "[erased]" }]);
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

function runtimeHandlers(db: AppDatabase, mode: "direct" | "outbox", sent: WhatsAppOutboundMessage[]) {
  const storage: UploadStorage = { async get() { throw new Error("none"); }, async put() {}, async remove() {} };
  const provider = { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) { sent.push(message); return { providerMessageId: `wamid.s${sent.length}`, rawPayload: {} }; } };
  return createRuntimeWorkerHandlers(db, { whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: mode, paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true, homesSupplyEnabled: true,
    homesDemandEnabled: true, homesMatchingEnabled: true, appUrl: "http://127.0.0.1:3290", uploadStorage: storage } as never);
}

// A route bound to the tenant provisions canonical identity; a bare route keeps the participant domain-only.
const homesInbound = (db: AppDatabase, phone: string, id: string, body: string, route: "canonical" | "domain-only" = "domain-only") => receiveInboxEvent(db, { tenantId: TENANT, domain: "homes",
  eventContractVersion: "neo-homes-provider-events-v1", provider: "mock", eventType: "whatsapp_message", providerEventId: id, conversationKey: `${ROUTE}:${phone}`, traceId: id,
  payload: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType: "text", body, rawPayload: {},
    channelRoute: route === "canonical" ? { routeId: ROUTE, domain: "homes", tenantId: TENANT } : { routeId: ROUTE, domain: "homes" } } } as never);

for (const [mode, route] of [["direct", "canonical"], ["outbox", "domain-only"]] as const) test(`a turn whose message is erased just after the runtime's check creates no participant and sends nothing [${mode}, ${route}]`, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = mode === "direct" ? "+2348000074041" : "+2348000074042";
    const sent: WhatsAppOutboundMessage[] = [];
    let participantId = "";
    let erasure = "not armed";
    // Erasure commits right after the runtime handler's own look at the inbox row, before the turn resolves identity.
    const racing = new Proxy(db, { get(target, property) {
      if (property === "queryOne") return async (sql: string, params?: unknown[]) => {
        const result = await target.queryOne(sql, params as never);
        if (erasure === "armed" && /SELECT privacy_erased_at FROM inbox_events/.test(sql)) {
          erasure = "running";
          erasure = await erase(db, db, participantId, `turn-${mode}`).then(() => "committed", (error: Error) => `failed: ${error.message}`);
        }
        return result;
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const handlers = runtimeHandlers(racing, mode, sent);
    const first = await homesInbound(db, phone, `wamid.turn-first-${mode}`, "Hi, I want to rent a flat", route);
    await handlers.inbox((await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }))!);
    await completeInboxEvent(db, first.event.id, {});
    participantId = (await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE canonical_phone = $1", [phone]))!.id;
    const sendsBefore = sent.length;
    await homesInbound(db, phone, `wamid.turn-second-${mode}`, `Hi, I want to rent a flat in Yaba, call me on ${phone}`, route);
    const claimed = (await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }))!;
    erasure = "armed";
    assert.deepEqual(await handlers.inbox(claimed), { outcome: "privacy_erased" });
    assert.equal(erasure, "committed");
    assert.equal(sent.length, sendsBefore, "the erased message was answered");
    assert.deepEqual(await db.query("SELECT id FROM homes_participants WHERE canonical_phone = $1", [phone]), [], "the erased message enrolled the number again");
    assert.deepEqual(await db.query("SELECT id FROM outbox_commands WHERE domain = 'homes' AND privacy_erased_at IS NULL AND aggregate_id = $1", [`${ROUTE}:${phone}`]), [], "a reply was queued");
    assert.equal((await completeInboxEvent(db, claimed.id, {})).status, "dead_letter");
  } finally { await db.close(); }
});

// The first two turns write to rows erasure holds; the last one only reads, so only the canonical
// participant lock around its reply makes it wait for erasure.
for (const [body, phone] of [["My budget is 2 million, call me on +2348000074043", "+2348000074043"], ["Hi, I want to rent a flat, call me on +2348000074044", "+2348000074044"],
  ["homes:search:keep", "+2348000074045"]] as const) test(`a turn running while erasure is in flight waits for it and then sends nothing [${body.split(",")[0]}]`, async () => {
  // Three sessions: the worker, an erasure held open by a gate after it marks the participant erased,
  // and the gate's holder. The turn starts while erasure holds its locks; the gate opens once both wait.
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema });
  let eraser: AppDatabase | undefined;
  let gate: AppDatabase | undefined;
  try {
    await runMigrations(db);
    eraser = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    gate = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const sent: WhatsAppOutboundMessage[] = [];
    const handlers = runtimeHandlers(db, "direct", sent);
    const first = await homesInbound(db, phone, "wamid.inflight-first", "Hi, I want to rent a flat");
    await handlers.inbox((await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }))!);
    await completeInboxEvent(db, first.event.id, {});
    const participantId = (await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE canonical_phone = $1", [phone]))!.id;
    const authority = await homesErasureAuthority(db, TENANT, participantId);
    await db.execute("CREATE FUNCTION erasure_gate() RETURNS TRIGGER AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('erasure-gate')); RETURN NEW; END; $$ LANGUAGE plpgsql");
    await db.execute("CREATE TRIGGER erasure_gate AFTER UPDATE ON homes_participants FOR EACH ROW WHEN (NEW.erased_at IS NOT NULL AND OLD.erased_at IS NULL) EXECUTE FUNCTION erasure_gate()");
    await homesInbound(db, phone, "wamid.inflight-second", body);
    const claimed = (await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }))!;
    const sendsBefore = sent.length;
    // Counts only this test's sessions: those waiting, directly or through another waiter, on the
    // gate holder. It runs inside withAdvisoryLock, so it runs on the holder's own connection.
    const waiting = async (count: number) => {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const row = await gate!.queryOne<{ count: number }>(
          `WITH RECURSIVE chain(pid) AS (SELECT pg_backend_pid() UNION SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid)))
           SELECT (COUNT(*) - 1)::int AS count FROM chain`);
        if (Number(row?.count) >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`fewer than ${count} sessions waited`);
    };
    let erasure: Promise<string> | undefined;
    let turn: Promise<unknown> | undefined;
    await gate.withAdvisoryLock("erasure-gate", async () => {
      erasure = deleteHomesParticipantData(eraser!, { tenantId: TENANT, participantId, actorId: "privacy-fulfilment", sourceEventId: "erase-inflight", traceId: "erase-inflight", authority })
        .then(() => "committed", (error: Error) => `failed: ${error.message}`);
      await waiting(1);
      turn = handlers.inbox(claimed).catch((error: Error) => `threw: ${error.message}`);
      await waiting(2);
    });
    assert.equal(await erasure, "committed");
    assert.deepEqual(await turn, { outcome: "privacy_erased" });
    assert.equal(sent.length, sendsBefore, "the erased number was answered after erasure committed");
    assert.deepEqual(await db.query("SELECT id FROM homes_participants WHERE canonical_phone = $1", [phone]), []);
  } finally {
    await gate?.close();
    await eraser?.close();
    await db.close();
  }
});

test("the app's worker loop contains a pass that throws and keeps processing", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on("unhandledRejection", onRejection);
  let thrown = 0;
  // The first inbox claim the loop makes fails once, as a dropped connection would. The claim runs in
  // a transaction, so the failure is raised there, outside every per-event and per-sweep catch.
  const failOnce = (database: AppDatabase): AppDatabase => new Proxy(database, { get(target, property) {
    if (property === "query" || property === "queryOne" || property === "execute") return async (sql: string, params?: unknown[]) => {
      if (thrown === 0 && /FROM inbox_events event\b/.test(sql)) { thrown += 1; throw Object.assign(new Error("claim for +2348000074051 failed"), { code: "ECONNRESET" }); }
      return (target[property] as (sql: string, params?: unknown[]) => Promise<unknown>).call(target, sql, params);
    };
    if (property === "transaction") return async (action: (transaction: AppDatabase) => Promise<unknown>, options?: { requireTopLevel?: boolean }) =>
      await target.transaction(async (transaction) => await action(failOnce(transaction)), options);
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const failing = failOnce(db);
  const env: RuntimeEnv = { APP_ENV: "test", APP_URL: "http://127.0.0.1:3291", RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, AUTH_SESSION_SECRET: "worker-guard-secret" } as RuntimeEnv;
  const server = createAppServer({ db: failing, env });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const status = await receiveInboxEvent(db, { tenantId: TENANT, domain: "homes", eventContractVersion: "neo-homes-provider-events-v1", provider: "mock", eventType: "whatsapp_status",
      providerEventId: "wamid.status-guard", conversationKey: `${ROUTE}:+2348000074051`, traceId: "status-guard", payload: { providerMessageId: "wamid.status-guard", status: "delivered" } } as never);
    let row: { status: string } | undefined;
    for (let attempt = 0; attempt < 600 && row?.status !== "completed"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      row = await db.queryOne<{ status: string }>("SELECT status FROM inbox_events WHERE id = $1", [status.event.id]);
    }
    assert.equal(thrown, 1, "the failing pass ran");
    assert.equal(row?.status, "completed", "a later pass processed the queue");
    assert.deepEqual(rejections, [], "a failed pass escaped the worker loop");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.off("unhandledRejection", onRejection);
    await db.close();
  }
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
         AND (proname LIKE 'reject_homes_%' OR proname IN ('protect_homes_inspection_offer', 'homes_privacy_erasure_update_allowed', 'homes_privacy_redact_participant_history',
           'homes_privacy_connection_subject_owned', 'homes_privacy_subject_ids'))
         AND NOT (COALESCE(proconfig, '{}') @> ARRAY[format('search_path=%s, pg_temp', current_schema())])`,
    );
    assert.deepEqual(unpinned.map((row) => row.proname).filter((name) => /^reject_homes_(listing|search|connection|access|journey|inspection|staff_action)_event_mutation$|^protect_homes_inspection_offer$|^homes_privacy_/.test(name)), []);
  } finally {
    await db.execute(`DROP SCHEMA IF EXISTS ${evil} CASCADE`).catch(() => undefined);
    await db.close();
  }
});

// Security review 4 (S725D-7): an app inspection action whose actor was resolved before an erasure
// that is still in flight waits for it, then writes nothing.
test("an inspection action racing an erasure in flight waits for it and writes nothing for the erased participant", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema });
  let eraser: AppDatabase | undefined;
  let gate: AppDatabase | undefined;
  try {
    await runMigrations(db);
    eraser = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    gate = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const draft = await seedParticipant(db, "+2348000075141", "inspection-race");
    const actor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: draft.participant.id });
    const authority = await homesErasureAuthority(db, TENANT, draft.participant.id);
    await db.execute("CREATE FUNCTION erasure_gate() RETURNS TRIGGER AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('erasure-gate')); RETURN NEW; END; $$ LANGUAGE plpgsql");
    await db.execute("CREATE TRIGGER erasure_gate AFTER UPDATE ON homes_participants FOR EACH ROW WHEN (NEW.erased_at IS NOT NULL AND OLD.erased_at IS NULL) EXECUTE FUNCTION erasure_gate()");
    // Sessions waiting, directly or through another waiter, on the gate holder (this connection).
    const waiting = async (count: number) => {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const row = await gate!.queryOne<{ count: number }>(
          `WITH RECURSIVE chain(pid) AS (SELECT pg_backend_pid() UNION SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid)))
           SELECT (COUNT(*) - 1)::int AS count FROM chain`);
        if (Number(row?.count) >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`fewer than ${count} sessions waited`);
    };
    let erasure: Promise<string> | undefined;
    let apply: Promise<unknown> | undefined;
    await gate.withAdvisoryLock("erasure-gate", async () => {
      erasure = deleteHomesParticipantData(eraser!, { tenantId: TENANT, participantId: draft.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-inspection-race", traceId: "erase-inspection-race", authority })
        .then(() => "committed", (error: Error) => `failed: ${error.message}`);
      await waiting(1);
      apply = applyToInspect(db, actor, { displayName: "Racing Applicant", experience: "Five years", sourceEventId: "racing-apply" })
        .then(() => "applied", (error: { code?: string }) => `refused: ${error.code}`);
      await waiting(2);
    });
    assert.equal(await erasure, "committed");
    assert.equal(await apply, "refused: not_signed_in");
    assert.deepEqual(await db.query("SELECT id FROM homes_inspection_applications WHERE participant_id = $1", [draft.participant.id]), []);
  } finally {
    await gate?.close();
    await eraser?.close();
    await db.close();
  }
});

// Security review 5 (S725E-2): a listing report and a push registration whose session was resolved
// before an erasure that is still in flight wait for it, then write nothing.
test("a listing report and a push registration racing an erasure in flight wait for it and write nothing for the erased participant", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema });
  let eraser: AppDatabase | undefined;
  let gate: AppDatabase | undefined;
  try {
    await runMigrations(db);
    eraser = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    gate = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const draft = await seedParticipant(db, "+2348000075151", "write-race");
    const lister = await seedParticipant(db, "+2348000075152", "write-race-lister");
    const authority = await homesErasureAuthority(db, TENANT, draft.participant.id);
    await db.execute("CREATE FUNCTION erasure_gate() RETURNS TRIGGER AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtext('erasure-gate')); RETURN NEW; END; $$ LANGUAGE plpgsql");
    await db.execute("CREATE TRIGGER erasure_gate AFTER UPDATE ON homes_participants FOR EACH ROW WHEN (NEW.erased_at IS NOT NULL AND OLD.erased_at IS NULL) EXECUTE FUNCTION erasure_gate()");
    const waiting = async (count: number) => {
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const row = await gate!.queryOne<{ count: number }>(
          `WITH RECURSIVE chain(pid) AS (SELECT pg_backend_pid() UNION SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid)))
           SELECT (COUNT(*) - 1)::int AS count FROM chain`);
        if (Number(row?.count) >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`fewer than ${count} sessions waited`);
    };
    let erasure: Promise<string> | undefined;
    let report: Promise<string> | undefined;
    let device: Promise<string> | undefined;
    await gate.withAdvisoryLock("erasure-gate", async () => {
      erasure = deleteHomesParticipantData(eraser!, { tenantId: TENANT, participantId: draft.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-write-race", traceId: "erase-write-race", authority })
        .then(() => "committed", (error: Error) => `failed: ${error.message}`);
      await waiting(1);
      report = reportHomesListing(db, { tenantId: TENANT, listingId: lister.listing.id, reporterParticipantId: draft.participant.id, reason: "Scam", details: "Call 0800 007 5151", sourceEventId: "racing-report" })
        .then(() => "written", (error: Error) => `refused: ${error.message}`);
      await waiting(2);
      device = registerHomesDeviceToken(db, { tenantId: TENANT, participantId: draft.participant.id, platform: "ios", pushToken: "ExponentPushToken[racing-device]" })
        .then(() => "written", (error: Error) => `refused: ${error.message}`);
      await waiting(3);
    });
    assert.equal(await erasure, "committed");
    assert.equal(await report, "refused: Sign in with your WhatsApp number to continue.");
    assert.equal(await device, "refused: Sign in with your WhatsApp number to continue.");
    assert.deepEqual(await db.query("SELECT id FROM homes_listing_reports WHERE reporter_participant_id = $1", [draft.participant.id]), []);
    assert.deepEqual(await db.query("SELECT id FROM homes_mobile_device_tokens WHERE participant_id = $1", [draft.participant.id]), []);
  } finally {
    await gate?.close();
    await eraser?.close();
    await db.close();
  }
});
