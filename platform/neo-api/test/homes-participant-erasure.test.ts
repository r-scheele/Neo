import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { applyHomesAccessCheckoutWebhook, createSandboxHomesAccessCheckoutProvider, startHomesAccessCheckout } from "../src/homes/mobile-access-passes/access-pass-checkout";
import { upsertHomesAccessOffer } from "../src/homes/mobile-access-passes/access-pass-offers";
import { hashChallengeCode, updateHomesLinkedProfile, verifyHomesMobileChallengeAndCreateSession } from "../src/homes/homes-mobile-auth";
import { createHomesMobileRouter } from "../src/homes/homes-mobile-router";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { registerHomesDeviceToken } from "../src/homes/mobile-privacy-notifications/devices";
import { HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER } from "../src/homes/mobile-privacy-notifications/routes";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextInboxEvent, claimNextOutboxCommand, completeOutboxCommand, enqueueOutboxCommand, getOutboxCommand, receiveInboxEvent, replayInboxEvent, replayOutboxCommand, resolveOutboxReconciliation } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant, withCanonicalParticipantLock } from "../src/shared/identity";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import type { UploadStorage } from "../src/shared/uploads";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { grantHomesStaffProof, homesErasureAuthority } from "./homes-erasure-fixture";

const TENANT = "neo-homes";
const ROUTE = "homes-primary";
const OTHER_TENANT = "other-homes-tenant";

async function startRuntime() {
  const db = openTestDatabase();
  await runMigrations(db);
  const env = readEnv({ APP_ENV: "test", PROVIDER_MODE: "mock", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL });
  const whatsappProvider = { name: "mock", sendMessage: async () => { throw new Error("External sends are disabled in erasure tests."); } } as unknown as WhatsAppProvider;
  const router = createHomesMobileRouter({ db, env, whatsappProvider, featureHandlers: [HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER] });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await router.handle({ req, res, url, method: req.method || "GET", pathname: url.pathname, db, env });
      if (!handled) { res.writeHead(404); res.end(); }
    } catch { if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("HTTP server did not bind.");
  const base = `http://127.0.0.1:${address.port}`;
  const request = async (path: string, token?: string, body?: unknown) => {
    const response = await fetch(`${base}/api/homes/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}), "x-roam-platform": "native" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const signIn = async (phone: string) => {
    const challenge = await request("auth/challenge", undefined, { phone });
    assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
    const verified = await request("auth/verify", undefined, { challengeId: challenge.body.challengeId, code: challenge.body.verificationCodePreview });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    return { token: verified.body.token as string, session: verified.body.session as { participantId: string; userId?: string | null; sessionId: string; routeId: string; tenantId: string } };
  };
  const eraseOverHttp = async (token: string, suffix: string) => {
    const opened = await request("privacy/requests", token, { requestType: "homes_information_deletion", sourceEventId: `erase-${suffix}` });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const confirmed = await request(`privacy/requests/${opened.body.request.id}/confirm`, token, { confirmationEventId: `erase-${suffix}-confirm` });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    return confirmed.body.request as { id: string; status: string };
  };
  const patch = async (path: string, token: string, body: unknown) => {
    const response = await fetch(`${base}/api/homes/${path}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "x-roam-platform": "native" }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const close = async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); await db.close(); };
  return { db, request, patch, signIn, eraseOverHttp, close };
}

/** Homes WhatsApp history for a number: participant, listing and search drafts with their immutable events. */
async function seedWhatsAppHistory(db: AppDatabase, phone: string, tenantId = TENANT, suffix = "a") {
  const conversationIdentity = `${ROUTE}:${phone}`;
  const listing = await createOrResumeHomesListingDraft(db, { tenantId, actorId: phone, phoneNumber: phone, conversationIdentity, sourceRouteId: ROUTE, sourceEventId: `listing-${suffix}`, traceId: `trace-listing-${suffix}` });
  await createOrResumeHomesSearchDraft(db, { tenantId, actorId: phone, phoneNumber: phone, conversationIdentity, sourceRouteId: ROUTE, sourceEventId: `search-${suffix}`, traceId: `trace-search-${suffix}` });
  return listing;
}

/** Signed Homes inbox events and a queued reply bound to the number's conversation. */
async function seedQueue(db: AppDatabase, phone: string, suffix: string) {
  const conversationKey = `${ROUTE}:${phone}`;
  const inbound = (id: string) => ({
    tenantId: TENANT, domain: "homes", provider: "mock", eventType: "whatsapp_message" as const, providerEventId: id, conversationKey,
    payload: { providerMessageId: id, fromPhoneNumber: phone, text: `call me on ${phone}`, channelRoute: { tenantId: TENANT, domain: "homes", routeId: ROUTE } },
  });
  const pending = await receiveInboxEvent(db, inbound(`wamid.pending-${suffix}`));
  const dead = await receiveInboxEvent(db, inbound(`wamid.dead-${suffix}`));
  await db.execute("UPDATE inbox_events SET status = 'dead_letter' WHERE id = $1", [dead.event.id]);
  const reply = await enqueueOutboxCommand(db, {
    tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: conversationKey,
    payload: { to: phone, body: `We will call ${phone}` }, idempotencyKey: `reply-${suffix}`, orderingSequence: 1, provider: "mock",
  });
  const deadReply = await enqueueOutboxCommand(db, {
    tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: conversationKey,
    payload: { to: phone, body: "Second" }, idempotencyKey: `reply-dead-${suffix}`, orderingSequence: 2, provider: "mock",
  });
  await db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE id = $1", [deadReply.command.id]);
  return { pending: pending.event.id, dead: dead.event.id, reply: reply.command.id, deadReply: deadReply.command.id };
}

/** The ways people write a Nigerian number: separators, (0), no prefix. Each must be erased. */
function phoneSpellings(phone: string): string[] {
  const d = phone.slice(-10);
  const [a, b, c] = [d.slice(0, 3), d.slice(3, 6), d.slice(6)];
  return [`0${a} ${b} ${c}`, `+234 ${a} ${b} ${c}`, `${a}-${b}-${c}`, `0${a}.${b}.${c}`, `(0${a}) ${b}-${c}`, `+234 (0) ${a} ${b} ${c}`, d];
}

/** Every table row whose text still contains the national digits, outside the named control tenant. */
async function rowsContaining(db: AppDatabase, digits: string, exclude: string): Promise<Record<string, number>> {
  const tables = await db.query<{ name: string }>(
    "SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r', 'p') ORDER BY relname",
  );
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    const row = await db.queryOne<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM "${name}" x WHERE x::text LIKE $1 AND x::text NOT LIKE $2`,
      [`%${digits}%`, `%${exclude}%`],
    );
    if (Number(row?.count ?? 0) > 0) found[name] = Number(row?.count);
  }
  return found;
}

async function insertPendingChallenge(db: AppDatabase, phone: string, code = "123456"): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.execute(
    "INSERT INTO homes_mobile_auth_challenges (id, tenant_id, route_id, canonical_phone, mode, code_hash, attempts, expires_at, consumed_at, created_at) VALUES ($1,$2,$3,$4,'whatsapp_code',$5,0,$6,NULL,$7)",
    [id, TENANT, ROUTE, phone, hashChallengeCode(TENANT, id, code), new Date(Date.now() + 10 * 60 * 1000).toISOString(), now],
  );
  return id;
}

function memoryStorage(): UploadStorage {
  const objects = new Map<string, Buffer>();
  return {
    async get(key) { const value = objects.get(key); if (!value) throw new Error(`Missing object ${key}`); return value; },
    async put(key, file) { objects.set(key, file.data); },
    async remove(key) { objects.delete(key); },
  };
}

/**
 * Everything else erasure must reach for one participant: reviewed WhatsApp confirmations, queued
 * and delivered Homes notifications, an identity check, a bank destination, both inspection sides
 * (the participant as requester with a free-text note, and as an agent with an application and a
 * free-text offer), and a row in each protected event table that has no other seed here.
 */
async function seedErasureSubjects(db: AppDatabase, input: { participantId: string; phone: string; listingId: string; reviewerUserId: string }) {
  const { participantId, phone, listingId } = input;
  const now = new Date().toISOString();
  const written = `call ${phoneSpellings(phone).join(", or ")}, or ${phone}`;
  const later = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  const search = await db.queryOne<{ id: string; version: number }>("SELECT id, version FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2", [TENANT, participantId]);
  const confirmation = (id: string, actionType: string, status: string, idempotencyKey: string) => db.execute(
    `INSERT INTO platform_pending_confirmations (id, tenant_id, domain, action_type, action_contract_version, payload_schema_version, actor_id, subject_type, subject_id,
       session_id, canonical_payload_json, payload_digest, displayed_summary, status, expires_at, idempotency_key, result_json, created_at, updated_at)
     VALUES ($1, $2, 'homes', $3, 'v1', 'v1', $4, 'listing', $5, $6, $7, 'digest', $8, $9, $10, $11, $12, $13, $13)`,
    [id, TENANT, actionType, phone, listingId, `${ROUTE}:${phone}`, JSON.stringify({ phoneNumber: phone }), `Share ${phone} with the lister`, status, later, idempotencyKey,
      status === "completed" ? JSON.stringify({ contact: phone }) : null, now],
  );
  await confirmation("confirm-publish", "publish_listing", "completed", `publish:${listingId}`);
  await confirmation("confirm-consent", "consent_introduction", "awaiting_confirmation", `consent:${ROUTE}:${phone}`);
  const alert = await enqueueOutboxCommand(db, {
    tenantId: TENANT, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
    aggregateType: "homes_subscription", aggregateId: search!.id, payload: { kind: "match_alert", alertId: "alert-x", matchId: "match-x", routeId: ROUTE,
      channelAddress: { businessAccountId: "waba", phoneNumberId: "phone", routeId: ROUTE }, toPhoneNumber: phone },
    idempotencyKey: "erasure-alert", orderingSequence: 0, provider: "meta",
  });
  const delivered = await enqueueOutboxCommand(db, {
    tenantId: TENANT, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
    aggregateType: "homes_listing", aggregateId: listingId, payload: { kind: "rental_cost_change", listingId, listingVersion: 1, recipientParticipantId: participantId, routeId: ROUTE,
      channelAddress: { businessAccountId: "waba", phoneNumberId: "phone", routeId: ROUTE }, toPhoneNumber: phone },
    idempotencyKey: "erasure-cost-change", orderingSequence: 0, provider: "meta",
  });
  await db.execute("UPDATE outbox_commands SET status = 'completed', provider_reference = 'wamid.cost', response_json = $1 WHERE id = $2",
    [JSON.stringify({ contacts: [{ wa_id: phone.slice(1) }] }), delivered.command.id]);
  await db.execute(
    `INSERT INTO homes_identity_checks (id, tenant_id, participant_id, level, status, method, evidence_reference, review_note, created_at, updated_at)
     VALUES ('identity-x', $1, $2, 'document_reviewed', 'verified', 'staff_review', $3, $4, $5, $5)`,
    [TENANT, participantId, `nin-scan:${phone}`, `Called ${phone} to confirm`, now],
  );
  await db.execute(
    `INSERT INTO homes_inspection_payment_destinations (id, tenant_id, participant_id, bank_code, bank_name, account_number_encrypted, account_last4, account_name, status, created_at, updated_at)
     VALUES ('bank-x', $1, $2, '058', 'GTBank', 'enc:v1:0123456789', '6789', 'Erasure Agent', 'sandbox_confirmed', $3, $3)`,
    [TENANT, participantId, now],
  );
  await db.execute(
    "INSERT INTO homes_inspection_applications (id, tenant_id, participant_id, display_name, experience, status, created_at, updated_at) VALUES ('application-x', $1, $2, 'Erasure Agent', $3, 'approved', $4, $4)",
    [TENANT, participantId, `Five years; reach me on ${phone}`, now],
  );
  await db.execute(
    `INSERT INTO homes_inspection_agents (id, tenant_id, participant_id, display_name, status, city, service_area, services, inspection_fee_minor_units, currency, fee_cadence,
       cancellation_window_hours, scope_summary, approval_reference, approved_at, approval_expires_at, created_at, updated_at)
     VALUES ('agent-x', $1, $2, 'Erasure Agent', 'active', 'Abuja', 'Gwarinpa', '["walkthrough"]', 500000, 'NGN', 'per_inspection', 24, $5, 'approval-x', $3, $4, $3, $3)`,
    [TENANT, participantId, now, later, `Walkthroughs; ${written}`],
  );
  await db.execute(
    "INSERT INTO homes_inspection_agent_slots (id, tenant_id, agent_id, starts_at, ends_at, status, created_at, updated_at) VALUES ('slot-x', $1, 'agent-x', $2, $3, 'open', $4, $4)",
    [TENANT, later, new Date(Date.parse(later) + 3600000).toISOString(), now],
  );
  await db.execute(
    `INSERT INTO homes_inspection_requests (id, tenant_id, listing_id, listing_version, requester_participant_id, status, scope, note, source_event_id, created_at, updated_at)
     VALUES ('inspection-x', $1, $2, 1, $3, 'pending_assignment', 'Full walkthrough', $4, 'inspection-x', $5, $5)`,
    [TENANT, listingId, participantId, `Gate code with security; ${written}`, now],
  );
  await db.execute(
    `INSERT INTO homes_inspection_bookings (id, tenant_id, request_id, agent_id, slot_id, listing_id, requester_participant_id, status, starts_at, ends_at, fee_minor_units, currency,
       cancellation_window_hours, scope, confirmed_at, listing_version, cancellation_reason, created_at, updated_at)
     VALUES ('booking-x', $1, 'inspection-x', 'agent-x', 'slot-x', $2, $3, 'cancelled', $4, $5, 500000, 'NGN', 24, 'Full walkthrough', $6, 1, $7, $6, $6)`,
    [TENANT, listingId, participantId, later, new Date(Date.parse(later) + 3600000).toISOString(), now, `Agent rescheduled; ${written}`],
  );
  // A booking someone else requested, with the participant as its agent, carries the same text.
  const requester = await seedWhatsAppHistory(db, "+2348000073097", TENANT, "requester");
  await db.execute(
    `INSERT INTO homes_inspection_requests (id, tenant_id, listing_id, listing_version, requester_participant_id, status, scope, note, source_event_id, created_at, updated_at)
     VALUES ('inspection-y', $1, $2, 1, $3, 'pending_assignment', 'Full walkthrough', NULL, 'inspection-y', $4, $4)`,
    [TENANT, listingId, requester.participant.id, now],
  );
  await db.execute(
    "INSERT INTO homes_inspection_agent_slots (id, tenant_id, agent_id, starts_at, ends_at, status, created_at, updated_at) VALUES ('slot-y', $1, 'agent-x', $2, $3, 'open', $4, $4)",
    [TENANT, new Date(Date.parse(later) + 7200000).toISOString(), new Date(Date.parse(later) + 10800000).toISOString(), now],
  );
  await db.execute(
    `INSERT INTO homes_inspection_bookings (id, tenant_id, request_id, agent_id, slot_id, listing_id, requester_participant_id, status, starts_at, ends_at, fee_minor_units, currency,
       cancellation_window_hours, scope, confirmed_at, listing_version, cancellation_reason, created_at, updated_at)
     VALUES ('booking-y', $1, 'inspection-y', 'agent-x', 'slot-y', $2, $3, 'cancelled', $4, $5, 500000, 'NGN', 24, 'Full walkthrough', $6, 1, $7, $6, $6)`,
    [TENANT, listingId, requester.participant.id, new Date(Date.parse(later) + 7200000).toISOString(), new Date(Date.parse(later) + 10800000).toISOString(), now, `Agent unavailable; ${written}`],
  );
  await db.execute(
    `INSERT INTO homes_inspection_evidence (id, tenant_id, request_id, booking_id, listing_id, kind, notes, visibility, created_by_participant_id, source_event_id, created_at)
     VALUES ('evidence-x', $1, 'inspection-x', 'booking-x', $2, 'note', $3, 'requester', $4, 'evidence-x', $5)`,
    [TENANT, listingId, `Gate locked; ${written}`, participantId, now],
  );
  await db.execute(
    `INSERT INTO homes_inspection_reports (id, tenant_id, request_id, booking_id, listing_id, agent_participant_id, status, summary, findings, checklist_json, submitted_at, created_at, updated_at)
     VALUES ('report-x', $1, 'inspection-x', 'booking-x', $2, $3, 'submitted', $4, 'Roof fine', '{}', $5, $5, $5)`,
    [TENANT, listingId, participantId, `Questions; ${written}`, now],
  );
  const offer = await upsertHomesAccessOffer(db, { tenantId: TENANT, code: "urgency-24h", version: 1, durationHours: 24, benefits: ["instant_alerts", "priority_processing"] as never,
    amountMinorUnits: 500_000, currency: "NGN", title: "24-hour urgency pass", summary: "Alerts arrive without the standard wait.", sortOrder: 1, status: "active", now });
  const checkoutProvider = createSandboxHomesAccessCheckoutProvider({ secret: "erasure-checkout-secret" });
  const checkout = await startHomesAccessCheckout(db, { enabled: true, tenantId: TENANT, participantId, offerId: offer.id, provider: checkoutProvider.provider, traceId: "erasure-checkout", now });
  await db.execute(
    `INSERT INTO homes_inspection_offers (id, tenant_id, request_id, agent_id, version, status, fee_minor_units, includes, slot_id, report_due_at, expense_minor_units,
       expense_description, cancellation_window_hours, cancellation_fee_minor_units, refund_terms, expires_at, created_at)
     VALUES ('offer-x', $1, 'inspection-x', 'agent-x', 1, 'submitted', 500000, $2, 'slot-x', $3, 0, $4, 24, 0, $5, $3, $6)`,
    [TENANT, `Walkthrough and photos; WhatsApp ${phone}`, later, `Transport, receipts to ${phone}`, `Refund on request via ${phone}`, now],
  );
  await db.execute(
    "INSERT INTO homes_access_products (id, tenant_id, code, version, duration_hours, benefits_json, status, created_at, updated_at) VALUES ('product-x', $1, 'urgency', 1, 24, '{}', 'active', $2, $2)",
    [TENANT, now],
  );
  await db.execute(
    `INSERT INTO homes_access_grants (id, tenant_id, participant_id, product_id, product_version, benefits_json, source, status, review_digest, created_at, updated_at)
     VALUES ('grant-x', $1, $2, 'product-x', 1, '{}', 'operations', 'active', 'digest', $3, $3)`,
    [TENANT, participantId, now],
  );
  await db.execute(
    `INSERT INTO homes_access_events (id, tenant_id, grant_id, participant_id, actor_id, event_type, grant_version, source_event_id, trace_id, metadata_json, created_at)
     VALUES ('access-event-x', $1, 'grant-x', $2, $3, 'grant_activated', 1, 'access-x', $4, $5, $6)`,
    [TENANT, participantId, phone, `trace:${phone}`, JSON.stringify({ contact: phone }), now],
  );
  await db.execute(
    "INSERT INTO homes_journey_events (id, tenant_id, participant_id, subject_id, actor_id, event_type, source_event_id, metadata_json, created_at) VALUES ('journey-event-x', $1, $2, $3, $4, 'journey_started', 'journey-x', $5, $6)",
    [TENANT, participantId, listingId, phone, JSON.stringify({ contact: phone }), now],
  );
  await db.execute(
    `INSERT INTO homes_matches (id, tenant_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, lister_participant_id, status,
       eligibility_digest, reason_json, annual_total_minor_units, created_at, updated_at)
     VALUES ('match-x', $1, $2, 1, $3, $4, $5, $5, 'eligible', 'digest', '[]', 0, $6, $6)`,
    [TENANT, listingId, search!.id, search!.version, participantId, now],
  );
  await db.execute(
    `INSERT INTO homes_connection_events (id, tenant_id, subject_type, subject_id, actor_id, event_type, source_event_id, trace_id, metadata_json, created_at)
     VALUES ('connection-event-x', $1, 'match', 'match-x', $2, 'interest_expressed', 'connection-x', $3, $4, $5)`,
    [TENANT, phone, `trace:${phone}`, JSON.stringify({ contact: phone }), now],
  );
  return { alert: alert.command.id, delivered: delivered.command.id, checkout, checkoutProvider };
}

/** Ordinary writes to one seeded row of every protected Homes history table still fail. */
async function assertProtectedTablesRefuseWrites(db: AppDatabase, participantId: string, listingId: string) {
  const rows: [string, string, string][] = [
    ["homes_listing_events", "actor_id", (await db.queryOne<{ id: string }>("SELECT id FROM homes_listing_events WHERE listing_id = $1 LIMIT 1", [listingId]))!.id],
    ["homes_search_events", "actor_id", (await db.queryOne<{ id: string }>("SELECT id FROM homes_search_events WHERE participant_id = $1 LIMIT 1", [participantId]))!.id],
    ["homes_connection_events", "actor_id", "connection-event-x"],
    ["homes_access_events", "actor_id", "access-event-x"],
    ["homes_journey_events", "actor_id", "journey-event-x"],
    ["homes_inspection_offers", "includes", "offer-x"],
  ];
  for (const [table, column, id] of rows) {
    await assert.rejects(() => db.execute(`UPDATE ${table} SET ${column} = 'tampered' WHERE id = $1`, [id]), /immutable|cannot be deleted/, `${table} UPDATE`);
    await assert.rejects(() => db.execute(`DELETE FROM ${table} WHERE id = $1`, [id]), /immutable|cannot be deleted/, `${table} DELETE`);
  }
}

test("mobile erasure removes every credential and queued effect, redacts immutable history and the old token gets 401", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073001";
    const digits = "8000073001";
    const before = await seedWhatsAppHistory(db, phone);
    // The same number in another tenant is a separate control participant.
    await seedWhatsAppHistory(db, phone, OTHER_TENANT, "control");
    const control = await db.query(`SELECT * FROM homes_participants WHERE tenant_id = $1 ORDER BY id`, [OTHER_TENANT]);
    const controlEvents = await db.query(`SELECT * FROM homes_listing_events WHERE tenant_id = $1 ORDER BY id`, [OTHER_TENANT]);
    const controlUser = await createUser(db, { phoneNumber: "+2348000073099", name: "Commerce control", roles: ["buyer"] });
    await db.execute(
      `INSERT INTO homes_approved_testers (id, tenant_id, phone_number, note, status, version, added_by_user_id, created_at, updated_at)
       VALUES ('tester-a', $1, $2, $3, 'active', 1, $4, $5, $5)`,
      [TENANT, phone, `Invited ${phone} from the beta list`, controlUser.id, new Date().toISOString()],
    );

    const { token, session } = await runtime.signIn(phone);
    assert.equal(session.participantId, before.participant.id, "sign-in resumes the WhatsApp participant");
    assert.ok(session.userId);
    assert.equal(
      (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute({ routeId: "commerce-primary", tenantId: "neo", domain: "commerce" }, phone)!))?.userId,
      session.userId, "Commerce resolves the same canonical user as Homes",
    );
    for (const table of ["carts", "orders", "merchants"]) {
      assert.equal(Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`))?.count), 0, table);
    }
    assert.equal((await runtime.request("me", token)).status, 200);
    await registerHomesDeviceToken(db, { tenantId: TENANT, participantId: session.participantId, sessionId: session.sessionId, platform: "ios", pushToken: "ExponentPushToken[erasure-0001]" });
    const queue = await seedQueue(db, phone, "a");
    const outstanding = await insertPendingChallenge(db, phone);
    const sessionEvents = await db.query("SELECT id FROM homes_mobile_session_events WHERE participant_id = $1", [session.participantId]);
    assert.ok(sessionEvents.length > 0);
    const subjects = await seedErasureSubjects(db, { participantId: session.participantId, phone, listingId: before.listing.id, reviewerUserId: controlUser.id });
    await assertProtectedTablesRefuseWrites(db, session.participantId, before.listing.id);

    const exposed = await rowsContaining(db, digits, OTHER_TENANT);
    for (const table of ["homes_participants", "homes_listings", "homes_search_subscriptions", "homes_listing_events", "homes_search_events", "homes_mobile_sessions", "homes_mobile_auth_challenges", "inbox_events", "outbox_commands", "homes_approved_testers", "users",
      "platform_pending_confirmations", "homes_identity_checks", "homes_inspection_applications", "homes_inspection_requests", "homes_inspection_offers",
      "homes_access_events", "homes_journey_events", "homes_connection_events", "homes_inspection_bookings", "homes_inspection_evidence", "homes_inspection_reports"]) {
      assert.ok(exposed[table], `${table} should hold the number before erasure`);
    }
    const completed = await runtime.eraseOverHttp(token, "a");
    assert.match(completed.status, /^completed/);

    assert.equal((await runtime.request("me", token)).status, 401, "the old token no longer authenticates");
    await assert.rejects(
      () => verifyHomesMobileChallengeAndCreateSession(db, { tenantId: TENANT, challengeId: outstanding, code: "123456", platform: "native" }),
      /not available/, "an outstanding code cannot restart a session",
    );
    const participant = await db.queryOne<{ canonical_phone: string; user_id: string | null; erased_at: string | null }>(
      "SELECT canonical_phone, user_id, erased_at FROM homes_participants WHERE id = $1", [session.participantId],
    );
    assert.deepEqual([participant?.canonical_phone, participant?.user_id], [`deleted:participant:${session.participantId}`, null]);
    assert.ok(participant?.erased_at);
    for (const [table, column] of [["homes_mobile_sessions", "participant_id"], ["homes_mobile_device_tokens", "participant_id"], ["homes_mobile_session_events", "participant_id"], ["homes_staff_authorizations", "participant_id"]]) {
      assert.equal(Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = $1`, [session.participantId]))?.count), 0, table);
    }
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_mobile_auth_challenges WHERE tenant_id = $1", [TENANT]))?.count), 0);

    const inbox = await db.query<{ id: string; status: string; payload_json: string; privacy_erased_at: string | null; conversation_key: string }>(
      "SELECT id, status, payload_json, privacy_erased_at, conversation_key FROM inbox_events WHERE id = ANY($1::text[]) ORDER BY id", [[queue.pending, queue.dead]],
    );
    assert.ok(inbox.every((row) => row.privacy_erased_at && row.payload_json === "{}" && row.status === "dead_letter" && row.conversation_key === `erased:${row.id}`));
    const outbox = await db.query<{ id: string; status: string; canonical_payload_json: string; privacy_erased_at: string | null }>(
      "SELECT id, status, canonical_payload_json, privacy_erased_at FROM outbox_commands WHERE id = ANY($1::text[]) ORDER BY id", [[queue.reply, queue.deadReply]],
    );
    assert.deepEqual(outbox.map((row) => [row.id === queue.reply ? "cancelled" : "dead_letter", row.canonical_payload_json, Boolean(row.privacy_erased_at)]).sort(),
      outbox.map((row) => [row.status, "{}", true]).sort());
    await assert.rejects(() => replayInboxEvent(db, queue.dead, { actorType: "admin", actorId: "ops" }), /no longer available/);
    await assert.rejects(() => replayOutboxCommand(db, queue.deadReply, { actorType: "admin", actorId: "ops" }), /no longer available/);

    // Notifications filed under the search or listing, not the conversation, are cancelled or scrubbed too.
    assert.deepEqual(await db.query("SELECT id, status, canonical_payload_json, response_json, provider_reference, privacy_erased_at IS NOT NULL AS erased FROM outbox_commands WHERE id = ANY($1::text[]) ORDER BY status", [[subjects.alert, subjects.delivered]]), [
      { id: subjects.alert, status: "cancelled", canonical_payload_json: "{}", response_json: null, provider_reference: null, erased: true },
      { id: subjects.delivered, status: "completed", canonical_payload_json: "{}", response_json: null, provider_reference: null, erased: true },
    ]);
    // Reviewed actions keep their outcome but no longer name the participant; an open one cannot run.
    assert.deepEqual(await db.query("SELECT id, actor_id, session_id, idempotency_key, status, canonical_payload_json, result_json FROM platform_pending_confirmations WHERE id IN ('confirm-publish', 'confirm-consent') ORDER BY id"), [
      { id: "confirm-consent", actor_id: "deleted:confirm-consent", session_id: "deleted:confirm-consent", idempotency_key: "deleted:confirm-consent", status: "invalidated", canonical_payload_json: "{}", result_json: null },
      { id: "confirm-publish", actor_id: "deleted:confirm-publish", session_id: "deleted:confirm-publish", idempotency_key: `publish:${before.listing.id}`, status: "completed", canonical_payload_json: "{}", result_json: null },
    ]);
    // Identity evidence is gone and no unredacted bank destination remains.
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_identity_checks WHERE participant_id = $1", [session.participantId]))?.count), 0);
    assert.deepEqual(await db.queryOne("SELECT bank_code, bank_name, account_number_encrypted, account_last4, account_name, status FROM homes_inspection_payment_destinations WHERE id = 'bank-x'"),
      { bank_code: "", bank_name: "", account_number_encrypted: "", account_last4: "0000", account_name: "", status: "removed" });
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_inspection_payment_destinations WHERE participant_id = $1 AND (account_number_encrypted <> '' OR account_name <> '' OR bank_code <> '')", [session.participantId]))?.count), 0);
    assert.deepEqual(await db.queryOne("SELECT display_name, experience FROM homes_inspection_applications WHERE id = 'application-x'"), { display_name: "[erased]", experience: "[erased]" });
    // Every spelling of the number in the participant's inspection text is erased, as agent and as requester.
    const erasedText = `call ${phoneSpellings(phone).map(() => "[erased]").join(", or ")}, or [erased]`;
    assert.deepEqual(await db.queryOne(`SELECT r.note, a.scope_summary, b.cancellation_reason, e.notes, rep.summary FROM homes_inspection_requests r
      JOIN homes_inspection_agents a ON a.id = 'agent-x' JOIN homes_inspection_bookings b ON b.id = 'booking-x'
      JOIN homes_inspection_evidence e ON e.id = 'evidence-x' JOIN homes_inspection_reports rep ON rep.id = 'report-x' WHERE r.id = 'inspection-x'`), {
      note: `Gate code with security; ${erasedText}`, scope_summary: `Walkthroughs; ${erasedText}`, cancellation_reason: `Agent rescheduled; ${erasedText}`,
      notes: `Gate locked; ${erasedText}`, summary: `Questions; ${erasedText}`,
    });
    assert.equal((await db.queryOne<{ reason: string }>("SELECT cancellation_reason AS reason FROM homes_inspection_bookings WHERE id = 'booking-y'"))?.reason, `Agent unavailable; ${erasedText}`);
    for (const spelling of phoneSpellings(phone).slice(0, -1)) assert.deepEqual(await rowsContaining(db, spelling, OTHER_TENANT), {}, spelling);
    // The open checkout can no longer be paid; a late signed payment goes to refund review, not to a pass.
    assert.deepEqual(await db.queryOne("SELECT status, failure_code, provider_checkout_url FROM homes_access_checkouts WHERE id = $1", [subjects.checkout.id]),
      { status: "failed", failure_code: "privacy_erased", provider_checkout_url: null });
    const late = subjects.checkoutProvider.signEvent({ eventId: "late-pay", type: "payment_confirmed", checkoutReference: subjects.checkout.id,
      providerReference: subjects.checkoutProvider.providerReferenceFor(subjects.checkout.id), amountMinorUnits: subjects.checkout.amountMinorUnits, currency: subjects.checkout.currency, occurredAt: new Date().toISOString() });
    const lateResult = await applyHomesAccessCheckoutWebhook(db, { enabled: true, tenantId: TENANT, verifier: subjects.checkoutProvider.verifier, ...late });
    assert.deepEqual([lateResult.checkout.status, lateResult.checkout.failureCode], ["failed", "refund_review"]);
    assert.deepEqual(await db.queryOne("SELECT status, payment_evidence_id, grant_id, paid_at FROM homes_access_checkouts WHERE id = $1", [subjects.checkout.id]),
      { status: "failed", payment_evidence_id: null, grant_id: null, paid_at: null });
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'homes_access.checkout_refund_review' AND entity_id = $1", [subjects.checkout.id]))?.count), 1);
    assert.deepEqual(await db.queryOne("SELECT includes, expense_description, refund_terms FROM homes_inspection_offers WHERE id = 'offer-x'"),
      { includes: "Walkthrough and photos; WhatsApp [erased]", expense_description: "Transport, receipts to [erased]", refund_terms: "Refund on request via [erased]" });
    const marker = `deleted:participant:${session.participantId}`;
    for (const table of ["homes_access_events", "homes_journey_events", "homes_connection_events"]) {
      const row = await db.queryOne<{ actor_id: string; metadata_json: string }>(`SELECT actor_id, metadata_json FROM ${table} WHERE id LIKE '%-event-x'`);
      assert.deepEqual([row?.actor_id, row?.metadata_json], [marker, JSON.stringify({ contact: "[erased]" })], table);
    }
    await assertProtectedTablesRefuseWrites(db, session.participantId, before.listing.id);

    // Nothing that belongs to the erased participant still carries the number. The canonical
    // Neo account is preserved by Homes-only erasure; the other tenant is the control.
    assert.deepEqual(await rowsContaining(db, digits, OTHER_TENANT), { users: 1 });
    assert.deepEqual(await db.queryOne("SELECT phone_number, note, status, added_by_user_id FROM homes_approved_testers WHERE id = 'tester-a'"),
      { phone_number: "deleted:tester:tester-a", note: "Invited [erased] from the beta list", status: "revoked", added_by_user_id: controlUser.id });
    assert.deepEqual(await db.query(`SELECT * FROM homes_participants WHERE tenant_id = $1 ORDER BY id`, [OTHER_TENANT]), control);
    assert.deepEqual(await db.query(`SELECT * FROM homes_listing_events WHERE tenant_id = $1 ORDER BY id`, [OTHER_TENANT]), controlEvents);
    assert.equal((await db.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE phone_number = '+2348000073099'"))?.phone_number, "+2348000073099");
    const audit = await db.queryOne<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE action = 'homes.privacy_deleted' AND entity_id = $1", [session.participantId]);
    assert.doesNotMatch(audit!.after_snapshot, new RegExp(digits));
    assert.equal(JSON.parse(audit!.after_snapshot).canonicalParticipantId, session.userId);

    // The immutable history stays immutable outside the restricted erasure routine.
    const event = await db.queryOne<{ id: string }>("SELECT id FROM homes_listing_events WHERE tenant_id = $1 AND listing_id = $2 LIMIT 1", [TENANT, before.listing.id]);
    await assert.rejects(() => db.execute("UPDATE homes_listing_events SET actor_id = 'tampered' WHERE id = $1", [event!.id]));
    await assert.rejects(() => db.execute("DELETE FROM homes_listing_events WHERE id = $1", [event!.id]));
    await assert.rejects(() => db.execute("UPDATE homes_search_events SET actor_id = 'tampered' WHERE participant_id = $1", [session.participantId]));

    // Repeating the erasure is a no-op.
    const authority = await homesErasureAuthority(db, TENANT, session.participantId);
    assert.deepEqual(await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: session.participantId, actorId: "privacy-fulfilment", sourceEventId: "again", traceId: "again", authority }),
      { searchesDeleted: 0, listingsWithdrawn: 0, alertsSuppressed: 0, alreadyErased: true });
  } finally { await runtime.close(); }
});

test("a send settling after erasure leaves no provider data on the erased rows and the inbox never hands them out", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073071";
    const seeded = await seedWhatsAppHistory(db, phone);
    const conversationKey = `${ROUTE}:${phone}`;
    const inbound = await receiveInboxEvent(db, { tenantId: TENANT, domain: "homes", provider: "mock", eventType: "whatsapp_message", providerEventId: "wamid.inflight", conversationKey,
      payload: { providerMessageId: "wamid.inflight", fromPhoneNumber: phone, channelRoute: { tenantId: TENANT, domain: "homes", routeId: ROUTE } } });
    const inFlight = await enqueueOutboxCommand(db, { tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: conversationKey,
      payload: { to: phone, body: "hi" }, idempotencyKey: "inflight-1", orderingSequence: 1, provider: "mock" });
    const ambiguous = await enqueueOutboxCommand(db, { tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: conversationKey,
      payload: { to: phone, body: "hi again" }, idempotencyKey: "inflight-2", orderingSequence: 2, provider: "mock" });
    assert.equal((await claimNextOutboxCommand(db, "worker"))?.id, inFlight.command.id);
    await db.execute("UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending' WHERE id = $1", [ambiguous.command.id]);

    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: seeded.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-inflight", traceId: "erase-inflight",
      authority: await homesErasureAuthority(db, TENANT, seeded.participant.id) });

    const response = { contacts: [{ wa_id: phone.slice(1) }] };
    // The send in flight at erasure records that it happened and nothing else.
    assert.equal((await completeOutboxCommand(db, inFlight.command.id, { providerReference: "wamid.out", response })).status, "completed");
    const settled = await completeOutboxCommand(db, ambiguous.command.id, { providerReference: "wamid.out2", response });
    assert.equal(settled.status, "completed");
    assert.deepEqual(await db.query("SELECT status, error_type, response_json, provider_reference, privacy_erased_at IS NOT NULL AS erased FROM outbox_commands WHERE id = ANY($1::text[]) ORDER BY ordering_sequence", [[inFlight.command.id, ambiguous.command.id]]), [
      { status: "completed", error_type: "privacy_erased_in_flight", response_json: null, provider_reference: null, erased: true },
      { status: "completed", error_type: null, response_json: null, provider_reference: null, erased: true },
    ]);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands x WHERE x::text LIKE '%8000073071%'"))?.count), 0);

    // An erased inbox row that is somehow claimable again (here: back to pending) is never handed out.
    await db.execute("UPDATE inbox_events SET status = 'pending', next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = $1", [inbound.event.id]);
    assert.equal((await db.queryOne<{ erased: boolean }>("SELECT privacy_erased_at IS NOT NULL AS erased FROM inbox_events WHERE id = $1", [inbound.event.id]))?.erased, true);
    assert.equal(await claimNextInboxEvent(db, "worker"), undefined);
  } finally { await runtime.close(); }
});

test("a forged erasure scope cannot rewrite a live participant's immutable history", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073011";
    const seeded = await seedWhatsAppHistory(db, phone);
    const authority = await homesErasureAuthority(db, TENANT, seeded.participant.id);
    const events = await db.query("SELECT * FROM homes_listing_events WHERE listing_id = $1 ORDER BY id", [seeded.listing.id]);
    await assert.rejects(() => db.transaction(async (transaction) => {
      await transaction.execute("SELECT set_config('neo.homes_erasure_scope', $1, true)", [`${TENANT}|${seeded.participant.id}|8000073011|homes:${authority.requestId}`]);
      await transaction.execute("UPDATE homes_listing_events SET actor_id = $1 WHERE listing_id = $2", [`deleted:participant:${seeded.participant.id}`, seeded.listing.id]);
    }));
    await assert.rejects(() => db.transaction(async (transaction) => {
      await transaction.execute("SELECT homes_privacy_redact_participant_history($1, $2, $3, $4)", [TENANT, seeded.participant.id, phone, `homes:${authority.requestId}`]);
    }));
    // A session temp table named like the participant table, showing the live participant as erased,
    // must not satisfy the trigger: its routines resolve tables in the migration schema, pg_temp last.
    await assert.rejects(() => db.transaction(async (transaction) => {
      await transaction.execute(`CREATE TEMP TABLE homes_participants ON COMMIT DROP AS SELECT * FROM homes_participants WHERE id = '${seeded.participant.id}'`);
      await transaction.execute("UPDATE pg_temp.homes_participants SET user_id = NULL, erased_at = $1", [new Date().toISOString()]);
      await transaction.execute("SELECT set_config('neo.homes_erasure_scope', $1, true)", [`${TENANT}|${seeded.participant.id}|8000073011|homes:${authority.requestId}`]);
      await transaction.execute("UPDATE homes_listing_events SET actor_id = $1 WHERE listing_id = $2", [`deleted:participant:${seeded.participant.id}`, seeded.listing.id]);
    }), /immutable/);
    assert.deepEqual(await db.query("SELECT * FROM homes_listing_events WHERE listing_id = $1 ORDER BY id", [seeded.listing.id]), events);
  } finally { await runtime.close(); }
});

test("the erasure scope binds to the erased participant's own number and deletion request", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073081";
    const otherPhone = "+2348000073082";
    const seeded = await seedWhatsAppHistory(db, phone);
    const other = await seedWhatsAppHistory(db, otherPhone, TENANT, "b");
    const participantId = seeded.participant.id;
    const now = new Date().toISOString();
    const otherSearch = await db.queryOne<{ id: string; version: number }>("SELECT id, version FROM homes_search_subscriptions WHERE participant_id = $1", [other.participant.id]);
    // A match both sides share, with connection history written by the live counterpart.
    await db.execute(
      `INSERT INTO homes_matches (id, tenant_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, lister_participant_id, status,
         eligibility_digest, reason_json, annual_total_minor_units, created_at, updated_at)
       VALUES ('match-shared', $1, $2, 1, $3, $4, $5, $6, 'interested', 'digest', '[]', 0, $7, $7)`,
      [TENANT, seeded.listing.id, otherSearch!.id, otherSearch!.version, other.participant.id, participantId, now],
    );
    const connection = (id: string, actor: string) => db.execute(
      `INSERT INTO homes_connection_events (id, tenant_id, subject_type, subject_id, actor_id, event_type, source_event_id, trace_id, metadata_json, created_at)
       VALUES ($1, $2, 'match', 'match-shared', $3, 'interest_expressed', $1, $1, $4, $5)`,
      [id, TENANT, actor, JSON.stringify({ contact: actor }), now],
    );
    await connection("connection-counterpart", otherPhone);
    const owner = await createUser(db, { phoneNumber: phone, name: "Erased owner", roles: ["buyer"] });
    const stranger = await createUser(db, { phoneNumber: "+2348000073089", name: "Stranger", roles: ["buyer"] });
    const request = (id: string, userId: string, phoneNumber: string) => db.execute(
      "INSERT INTO privacy_requests (id, user_id, phone_number, request_type, status, confirmation_code, requested_at) VALUES ($1, $2, $3, 'deletion', 'pending', $1, $4)",
      [id, userId, phoneNumber, now],
    );
    await request("own-request", owner.id, phone);
    await request("stranger-request", stranger.id, "+2348000073089");
    const authority = await homesErasureAuthority(db, TENANT, participantId);
    const marker = `deleted:participant:${participantId}`;
    // Reproduces the state inside an erasure transaction (erased and unlinked, number not yet
    // replaced), tries one write under a scope, then rolls everything back.
    const attempt = (scope: string, sql: string, params: unknown[]) => db.transaction(async (transaction) => {
      await transaction.execute("UPDATE homes_participants SET user_id = NULL, erased_at = $1 WHERE id = $2", [now, participantId]);
      await transaction.execute("SELECT set_config('neo.homes_erasure_scope', $1, true)", [scope]);
      await transaction.execute(sql, params);
      throw new Error("rolled back");
    });
    const redactOwn = ["UPDATE homes_listing_events SET actor_id = $1 WHERE listing_id = $2 AND actor_id = $3", [marker, seeded.listing.id, phone]] as const;
    await assert.rejects(() => attempt(`${TENANT}|${participantId}|8000073081|canonical:own-request`, redactOwn[0], [...redactOwn[1]]), /rolled back/, "own number and own request pass");
    await assert.rejects(() => attempt(`${TENANT}|${participantId}|8000073081|canonical:stranger-request`, redactOwn[0], [...redactOwn[1]]), /immutable/, "another person's request");
    await assert.rejects(() => attempt(`${TENANT}|${participantId}|8000073082|homes:${authority.requestId}`,
      "UPDATE homes_connection_events SET actor_id = $1, metadata_json = $2 WHERE id = 'connection-counterpart'", [marker, JSON.stringify({ contact: "[erased]" })]), /immutable/, "the live counterpart's number");

    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId, actorId: "privacy-fulfilment", sourceEventId: "scope", traceId: "scope", authority });
    assert.equal((await db.queryOne<{ actor_id: string }>("SELECT actor_id FROM homes_connection_events WHERE id = 'connection-counterpart'"))?.actor_id, otherPhone);
    // Once the marker replaces the number, no scope can name it again, not even through the routine.
    await connection("connection-late", phone);
    await assert.rejects(() => db.transaction(async (transaction) => {
      await transaction.execute("SELECT set_config('neo.homes_erasure_scope', $1, true)", [`${TENANT}|${participantId}|8000073081|homes:${authority.requestId}`]);
      await transaction.execute("UPDATE homes_connection_events SET actor_id = $1 WHERE id = 'connection-late'", [marker]);
    }), /immutable/);
    await assert.rejects(() => db.execute("SELECT homes_privacy_redact_participant_history($1, $2, $3, $4)", [TENANT, participantId, phone, `homes:${authority.requestId}`]), /immutable/);
    assert.equal((await db.queryOne<{ actor_id: string }>("SELECT actor_id FROM homes_connection_events WHERE id = 'connection-late'"))?.actor_id, phone);
  } finally { await runtime.close(); }
});

test("profile writes go only through the current canonical link, and an unlinked session gets 409 without creating a user", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073091";
    const { token, session } = await runtime.signIn(phone);
    const userId = session.userId!;
    const now = () => new Date().toISOString();
    const profile = async (id: string) => db.queryOne<{ name: string | null; default_location: string | null }>("SELECT name, default_location FROM users WHERE id = $1", [id]);
    assert.equal(await updateHomesLinkedProfile(db, session, { name: "Linked Name", location: "Wuse", now: now() }), true);
    assert.deepEqual(await profile(userId), { name: "Linked Name", default_location: "Wuse" });
    // A session resolved before the participant was relinked writes nothing to either user.
    const other = await createUser(db, { phoneNumber: "+2348000073098", name: "Other", roles: ["buyer"] });
    await db.execute("UPDATE homes_participants SET user_id = $1 WHERE id = $2", [other.id, session.participantId]);
    assert.equal(await updateHomesLinkedProfile(db, session, { name: "Stale", location: null, now: now() }), false);
    assert.deepEqual([await profile(userId), (await profile(other.id))?.name], [{ name: "Linked Name", default_location: "Wuse" }, "Other"]);
    await db.execute("UPDATE homes_participants SET user_id = $1 WHERE id = $2", [userId, session.participantId]);
    // A session resolved before erasure committed cannot write to the preserved canonical account.
    await runtime.eraseOverHttp(token, "profile");
    assert.equal(await updateHomesLinkedProfile(db, session, { name: "After erasure", location: null, now: now() }), false);
    assert.deepEqual(await profile(userId), { name: "Linked Name", default_location: "Wuse" });

    // A legacy unlinked participant stays domain-only: 409, and no Commerce user is created.
    const legacyPhone = "+2348000073092";
    await seedWhatsAppHistory(db, legacyPhone, TENANT, "legacy");
    const challengeId = await insertPendingChallenge(db, legacyPhone, "777777");
    const unlinked = await verifyHomesMobileChallengeAndCreateSession(db, { tenantId: TENANT, challengeId, code: "777777", platform: "native" });
    await db.execute("UPDATE homes_participants SET user_id = NULL WHERE id = $1", [unlinked.session.participantId]);
    const users = Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count);
    const response = await runtime.patch("me/profile", unlinked.token, { firstName: "Nobody" });
    assert.deepEqual([response.status, response.body.error], [409, "profile_link_required"]);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count), users);
  } finally { await runtime.close(); }
});

test("a failed erasure rolls back every revocation and keeps the session usable", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073021";
    await seedWhatsAppHistory(db, phone);
    const { token, session } = await runtime.signIn(phone);
    await registerHomesDeviceToken(db, { tenantId: TENANT, participantId: session.participantId, sessionId: session.sessionId, platform: "ios", pushToken: "ExponentPushToken[erasure-0021]" });
    const queue = await seedQueue(db, phone, "rollback");
    const snapshot = async () => ({
      participant: await db.query("SELECT * FROM homes_participants WHERE id = $1", [session.participantId]),
      sessions: await db.query("SELECT * FROM homes_mobile_sessions WHERE participant_id = $1", [session.participantId]),
      devices: await db.query("SELECT * FROM homes_mobile_device_tokens WHERE participant_id = $1", [session.participantId]),
      inbox: await db.query("SELECT id, status, payload_json, privacy_erased_at FROM inbox_events WHERE id = $1", [queue.pending]),
      outbox: await db.query("SELECT id, status, canonical_payload_json, privacy_erased_at FROM outbox_commands WHERE id = $1", [queue.reply]),
      listings: await db.query("SELECT * FROM homes_listings WHERE owner_participant_id = $1", [session.participantId]),
      events: await db.query("SELECT * FROM homes_listing_events WHERE tenant_id = $1 ORDER BY id", [TENANT]),
    });
    const before = await snapshot();
    // No stored request backs this authority, so the redaction trigger refuses and the whole erasure rolls back.
    await assert.rejects(() => deleteHomesParticipantData(db, {
      tenantId: TENANT, participantId: session.participantId, actorId: "privacy-fulfilment", sourceEventId: "bogus", traceId: "bogus",
      authority: { kind: "homes_privacy_request", requestId: randomUUID() },
    }), /immutable|cannot be changed|append-only|not allowed/i);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await runtime.request("me", token)).status, 200);
  } finally { await runtime.close(); }
});

test("issuance racing erasure never leaves a usable session", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073031";
    const { token } = await runtime.signIn(phone);
    const challengeId = await insertPendingChallenge(db, phone, "654321");
    const opened = await runtime.request("privacy/requests", token, { requestType: "homes_information_deletion", sourceEventId: "race" });
    const [issued, erased] = await Promise.allSettled([
      verifyHomesMobileChallengeAndCreateSession(db, { tenantId: TENANT, challengeId, code: "654321", platform: "native" }),
      runtime.request(`privacy/requests/${opened.body.request.id}/confirm`, token, { confirmationEventId: "race-confirm" }),
    ]);
    assert.equal(erased.status, "fulfilled");
    assert.equal((erased as PromiseFulfilledResult<{ status: number }>).value.status, 200);
    if (issued.status === "fulfilled") assert.equal((await runtime.request("me", issued.value.token)).status, 401);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_mobile_sessions s JOIN homes_participants p ON p.id = s.participant_id WHERE p.erased_at IS NOT NULL"))?.count), 0);
    assert.equal((await runtime.request("me", token)).status, 401);
  } finally { await runtime.close(); }
});

test("erase, re-enrol the same verified number, and erase again", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073041";
    const legacy = randomUUID();
    await db.execute(
      "INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) VALUES ($1, $2, $3, 'whatsapp', $4, $4)",
      [legacy, TENANT, `deleted:${"b".repeat(64)}`, "2026-01-01T00:00:00.000Z"],
    );
    const legacyRow = await db.query("SELECT * FROM homes_participants WHERE id = $1", [legacy]);

    const first = await runtime.signIn(phone);
    await runtime.eraseOverHttp(first.token, "first");
    assert.equal((await runtime.request("me", first.token)).status, 401);

    const second = await runtime.signIn(phone);
    assert.notEqual(second.session.participantId, first.session.participantId);
    assert.equal(second.session.userId, first.session.userId, "the preserved canonical account links the new participant");
    assert.equal((await runtime.request("me", second.token)).status, 200);
    assert.equal((await runtime.request("me", first.token)).status, 401);
    await runtime.eraseOverHttp(second.token, "second");
    assert.equal((await runtime.request("me", second.token)).status, 401);
    assert.equal((await runtime.request("me", first.token)).status, 401);

    const markers = await db.query<{ id: string; canonical_phone: string; user_id: string | null }>(
      "SELECT id, canonical_phone, user_id FROM homes_participants WHERE id = ANY($1::text[]) ORDER BY canonical_phone", [[first.session.participantId, second.session.participantId]],
    );
    assert.deepEqual(markers.map((row) => [row.canonical_phone, row.user_id]).sort(), [
      [`deleted:participant:${first.session.participantId}`, null], [`deleted:participant:${second.session.participantId}`, null],
    ].sort());
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_mobile_sessions WHERE participant_id = ANY($1::text[])", [[first.session.participantId, second.session.participantId]]))?.count), 0);

    assert.deepEqual(await db.query("SELECT * FROM homes_participants WHERE id = $1", [legacy]), legacyRow);
    const authority = await homesErasureAuthority(db, TENANT, legacy);
    assert.equal((await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: legacy, actorId: "privacy-fulfilment", sourceEventId: "legacy", traceId: "legacy", authority })).alreadyErased, true);
    assert.deepEqual(await db.query("SELECT * FROM homes_participants WHERE id = $1", [legacy]), legacyRow);
  } finally { await runtime.close(); }
});

test("canonical account erasure reaches the linked Homes participant, its proofs and staff access", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073051";
    await createUser(db, { phoneNumber: phone, name: "Canonical staff", roles: ["buyer", "ops_admin"] });
    const { token, session } = await runtime.signIn(phone);
    assert.ok(session.userId);
    const proof = await grantHomesStaffProof(db, session);
    assert.ok(proof.credential);
    await db.execute(
      `INSERT INTO web_checkout_identity_proofs (id, tenant_id, route_id, canonical_phone, intent_type, subject_id, intent_digest, browser_verifier_hash, token_hash, expires_at)
       VALUES ('canonical-proof', 'neo', 'commerce-primary', '2348000073051', 'checkout', 'cart', 'd', 'v', 'canonical-proof', $1)`,
      [new Date(Date.now() + 3600000).toISOString()],
    );
    const admin = await createUser(db, { phoneNumber: "+2348099900051", name: "Privacy admin", roles: ["ops_admin"] });
    const opened = await createPrivacyDeletionRequest(db, { userId: session.userId!, phoneNumber: phone });
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id, status: "completed", notes: "Execute canonical erasure.",
      executionEnabled: true, uploadStorage: memoryStorage(),
    });
    assert.equal(completed.status, "completed");
    assert.equal((await db.queryOne<{ identity_state: string }>("SELECT identity_state FROM users WHERE id = $1", [session.userId]))?.identity_state, "erased");
    const participant = await db.queryOne<{ canonical_phone: string; user_id: string | null; erased_at: string | null }>(
      "SELECT canonical_phone, user_id, erased_at FROM homes_participants WHERE id = $1", [session.participantId],
    );
    assert.deepEqual([participant?.canonical_phone, participant?.user_id, Boolean(participant?.erased_at)], [`deleted:participant:${session.participantId}`, null, true]);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_staff_authorizations WHERE user_id = $1", [session.userId]))?.count), 0);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM web_checkout_identity_proofs WHERE id = 'canonical-proof'"))?.count), 0);
    assert.equal((await runtime.request("me", token)).status, 401);
    const audit = await db.queryOne<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE action = 'homes.privacy_deleted' AND entity_id = $1", [session.participantId]);
    assert.equal(JSON.parse(audit!.after_snapshot).authority, "canonical_privacy_request");
    // Erasure is not a ban: the number can enrol again, but only as a new identity with no restored link.
    const reenrolled = await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute({ routeId: ROUTE, tenantId: TENANT, domain: "homes" }, phone)!);
    assert.ok(reenrolled?.userId && reenrolled.participantId);
    assert.notEqual(reenrolled.userId, session.userId);
    assert.notEqual(reenrolled.participantId, session.participantId);
    assert.equal((await db.queryOne<{ user_id: string | null }>("SELECT user_id FROM homes_participants WHERE id = $1", [session.participantId]))?.user_id, null);
  } finally { await runtime.close(); }
});

test("canonical account erasure leaves no Homes queue row that can be claimed, replayed or keyed by the number", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073061";
    const digits = phone.slice(-10);
    await createUser(db, { phoneNumber: phone, name: "Canonical queue owner", roles: ["buyer"] });
    const { session } = await runtime.signIn(phone);
    const queue = await seedQueue(db, phone, "canonical");
    const admin = await createUser(db, { phoneNumber: "+2348099900061", name: "Privacy admin", roles: ["ops_admin"] });
    const opened = await createPrivacyDeletionRequest(db, { userId: session.userId!, phoneNumber: phone });
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id, status: "completed", notes: "Execute canonical erasure.",
      executionEnabled: true, uploadStorage: memoryStorage(),
    });
    assert.equal(completed.status, "completed");

    const inbox = await db.query<{ status: string; erased: boolean; conversation_key: string }>(
      "SELECT status, privacy_erased_at IS NOT NULL AS erased, conversation_key FROM inbox_events WHERE id = ANY($1::text[]) ORDER BY id", [[queue.pending, queue.dead]]);
    const outbox = await db.query<{ status: string; erased: boolean; aggregate_id: string }>(
      "SELECT status, privacy_erased_at IS NOT NULL AS erased, aggregate_id FROM outbox_commands WHERE id = ANY($1::text[]) ORDER BY id", [[queue.reply, queue.deadReply]]);
    assert.equal(inbox.length + outbox.length, 4);
    for (const row of [...inbox, ...outbox]) {
      assert.equal(row.erased, true, "every Homes queue row of the number is privacy-erased");
      assert.ok(["cancelled", "dead_letter"].includes(row.status), `${row.status} is not a claimable state`);
    }
    for (const row of inbox) assert.doesNotMatch(row.conversation_key, new RegExp(digits));
    for (const row of outbox) assert.match(row.aggregate_id, /^erased:/);
    for (const [table, column] of [["inbox_events", "conversation_key"], ["outbox_commands", "aggregate_id"], ["outbox_aggregate_sequences", "aggregate_id"]]) {
      assert.equal(Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE strpos(${column}, $1) > 0`, [digits]))?.count), 0, `${table}.${column}`);
    }
    await assert.rejects(() => replayInboxEvent(db, queue.dead, { actorType: "admin", actorId: "ops" }), /no longer available/);
    await assert.rejects(() => replayOutboxCommand(db, queue.deadReply, { actorType: "admin", actorId: "ops" }), /no longer available/);
    await assert.rejects(() => replayOutboxCommand(db, queue.reply, { actorType: "admin", actorId: "ops" }), /no longer available|can be replayed/);
    // Far in the future every lease and backoff has expired; no worker is ever handed these rows.
    const ours = new Set([queue.pending, queue.dead, queue.reply, queue.deadReply]);
    for (let claimed = await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }); claimed; claimed = await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" })) {
      assert.ok(!ours.has(claimed.id), "an erased inbox row was claimed");
    }
    for (let claimed = await claimNextOutboxCommand(db, "worker", { now: "2099-01-01T00:00:00.000Z" }); claimed; claimed = await claimNextOutboxCommand(db, "worker", { now: "2099-01-01T00:00:00.000Z" })) {
      assert.ok(!ours.has(claimed.id), "an erased outbox row was claimed");
    }
  } finally { await runtime.close(); }
});

test("redaction erases every written spelling of the number and leaves longer numbers alone", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const redact = async (value: string) => (await db.queryOne<{ value: string }>("SELECT homes_privacy_redact_text($1, '8031400001') AS value", [value]))!.value;
    for (const spelling of ["+2348031400001", "2348031400001", "08031400001", "8031400001", "0803 140 0001", "+234 803 140 0001", "803-140-0001", "0803.140.0001",
      "(0803) 140 0001", "+234 (0) 803 140 0001", "+234-803-140-0001", "+23408031400001", ...phoneSpellings("+2348031400001")]) {
      assert.equal(await redact(spelling), "[erased]", spelling);
    }
    assert.equal(await redact("call 0803 140 0001 now, or id:2348031400001:x"), "call [erased] now, or id:[erased]:x");
    for (const longer of ["+23480314000012", "98031400001", "002348031400001", "80314000012", "18031400001", "0803 140 00012", "08031400002"]) {
      assert.equal(await redact(longer), longer, `${longer} is a different number`);
    }
  } finally { await db.close(); }
});

test("a reconciliation resolved after erasure stores no provider reference", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073062";
    const seeded = await seedWhatsAppHistory(db, phone);
    const reconciling = await enqueueOutboxCommand(db, { tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: `${ROUTE}:${phone}`,
      payload: { to: phone, body: "hi" }, idempotencyKey: "reconcile-1", orderingSequence: 1, provider: "mock" });
    await db.execute("UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending' WHERE id = $1", [reconciling.command.id]);
    const before = await getOutboxCommand(db, reconciling.command.id);
    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: seeded.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-reconcile", traceId: "erase-reconcile",
      authority: await homesErasureAuthority(db, TENANT, seeded.participant.id) });
    const resolved = await resolveOutboxReconciliation(db, reconciling.command.id, {
      outcome: "succeeded", providerReference: "wamid.reconciled", evidence: { verified: true, contractVersion: before.commandContractVersion, providerReference: "wamid.reconciled" },
      actor: { actorType: "admin", actorId: "ops" }, note: "Provider confirmed delivery.",
    });
    assert.equal(resolved.status, "completed");
    assert.deepEqual(await db.queryOne("SELECT provider_reference, response_json, privacy_erased_at IS NOT NULL AS erased FROM outbox_commands WHERE id = $1", [reconciling.command.id]),
      { provider_reference: null, response_json: null, erased: true });
  } finally { await runtime.close(); }
});

test("erasure queues on the canonical participant lock that credential issuance takes", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const primary = openDatabase(testPostgresDatabaseUrl(), { schema });
  let peer: ReturnType<typeof openDatabase> | undefined;
  let observer: ReturnType<typeof openDatabase> | undefined;
  try {
    await runMigrations(primary);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    observer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    await Promise.all([primary.query("SELECT 1"), peer.query("SELECT 1"), observer.query("SELECT 1")]);
    const phone = "+2348000073061";
    const seeded = await seedWhatsAppHistory(primary, phone);
    const authority = await homesErasureAuthority(primary, TENANT, seeded.participant.id);
    let erased = false;
    let attempt: Promise<unknown> | undefined;
    let waiting = 0;
    // Hold the lock as a concurrent sign-in would, using another spelling of the number.
    await withCanonicalParticipantLock(primary, "0800 007 3061", async () => {
      attempt = deleteHomesParticipantData(peer!, { tenantId: TENANT, participantId: seeded.participant.id, actorId: "privacy-fulfilment", sourceEventId: "lock", traceId: "lock", authority })
        .then(() => { erased = true; });
      for (let tries = 0; tries < 250 && !erased && waiting === 0; tries += 1) {
        waiting = Number((await observer!.queryOne<{ waiting: number }>(
          `SELECT count(*) AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND objid = ((hashtext($1)::bigint & 4294967295)::text)::oid`,
          [`canonical-participant:${phone}`],
        ))?.waiting ?? 0);
        if (waiting === 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
      }
      assert.equal(erased, false, "erasure ran while the canonical participant lock was held");
      assert.equal(waiting, 1, "erasure never queued on the canonical participant lock");
    });
    await attempt;
    assert.equal(erased, true);
  } finally {
    await observer?.close();
    await peer?.close();
    await primary.close();
  }
});
