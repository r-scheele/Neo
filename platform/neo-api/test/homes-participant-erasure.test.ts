import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createOrResumeHomesListingDraft, getOrCreateHomesParticipant, reportHomesListing } from "../src/homes/homes-listings";
import { applyHomesAccessCheckoutWebhook, createSandboxHomesAccessCheckoutProvider, startHomesAccessCheckout } from "../src/homes/mobile-access-passes/access-pass-checkout";
import { upsertHomesAccessOffer } from "../src/homes/mobile-access-passes/access-pass-offers";
import { createHomesMobileAuthChallenge, hashChallengeCode, updateHomesLinkedProfile, verifyHomesMobileChallengeAndCreateSession } from "../src/homes/homes-mobile-auth";
import { createHomesMobileRouter } from "../src/homes/homes-mobile-router";
import { cutHeldNumbersFromStaffText, deleteHomesParticipantData, HOMES_ERASURE_HOLD_RETAINED_RECORD, releaseExpiredHomesErasureHolds, releaseHomesErasureHold } from "../src/homes/homes-privacy";
import { HOMES_PARTICIPANT_ERASURE_CLASSIFICATION, PARTICIPANT_ERASURE_JSON_STUB, PARTICIPANT_ERASURE_TEXT_PLACEHOLDER } from "../src/neo-core/data-classification";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { RentalCostError, validateRentalCostDraft } from "../src/homes/homes-rental-costs";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";
import { applyToInspect, reviewInspectionApplication } from "../src/homes/mobile-inspection-trust/providers";
import { recordIdentityCheck, reviewListingRiskSignal, reviewListingVerification } from "../src/homes/mobile-inspection-trust/trust";
import { submitInspectionEvidence, submitInspectionReport } from "../src/homes/mobile-inspection-trust/evidence";
import { cancelInspectionBooking, confirmInspectionBooking, getInspectionBookingForRequest, requestInspection } from "../src/homes/mobile-inspection-trust/requests";
import { confirmStaffOperation, stageStaffOperation } from "../src/homes/mobile-staff-operations/service";
import { recordStaffActionEvent } from "../src/homes/mobile-staff-operations/audit";
import { listInspectionRequests } from "../src/homes/mobile-inspection-trust/requests";
import { readHomesListingReport } from "../src/homes/mobile-privacy-notifications/reports";
import { listAbuseReports, resolveAbuseReport } from "../src/homes/mobile-staff-operations/abuse";
import type { StaffActionType, StaffActor } from "../src/homes/mobile-staff-operations/types";
import { registerHomesDeviceToken } from "../src/homes/mobile-privacy-notifications/devices";
import { HOMES_PRIVACY_NOTIFICATIONS_FEATURE_HANDLER } from "../src/homes/mobile-privacy-notifications/routes";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextInboxEvent, claimNextOutboxCommand, completeOutboxCommand, enqueueOutboxCommand, getOutboxCommand, receiveInboxEvent, replayInboxEvent, replayOutboxCommand, resolveOutboxReconciliation } from "../src/shared/durable-queue";
import { insertAuditLogAsync } from "../src/shared/audit";
import { readEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant, withCanonicalParticipantLock } from "../src/shared/identity";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import type { UploadStorage } from "../src/shared/uploads";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { grantHomesStaffProof, homesErasureAuthority, seedActiveErasureHolds } from "./homes-erasure-fixture";
import { NOW as TRUST_NOW, seedListing as seedTrustListing, storage as trustStorage } from "./homes-mobile-inspection-trust-fixture";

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
  return { alert: alert.command.id, delivered: delivered.command.id, checkout, checkoutProvider, requester };
}

/**
 * The free-text and JSON columns the participant can write, or that copy what they wrote, named
 * here and not read from the registry: a column the registry stops redacting stays seeded with the
 * number and fails the scan. Every column the registry redacts must also be listed here.
 */
const PARTICIPANT_TEXT_COLUMNS: Record<string, { text: string[]; json: string[] }> = {
  homes_inspection_agent_ratings: { text: ["comment"], json: [] },
  homes_inspection_agents: { text: ["city", "service_area", "scope_summary", "approval_reference"], json: ["services", "languages"] },
  homes_inspection_bookings: { text: ["scope", "cancellation_reason"], json: [] },
  homes_inspection_evidence: { text: ["notes"], json: ["checklist_json"] },
  homes_inspection_reports: { text: ["summary", "findings"], json: ["checklist_json"] },
  homes_inspection_requests: { text: ["scope", "note", "quote_scope"], json: [] },
  homes_listing_fees: { text: ["label"], json: [] },
  homes_listing_media: { text: ["original_name", "room_label"], json: [] },
  homes_listing_report_evidence: { text: ["note"], json: [] },
  homes_listing_reports: { text: ["reason", "details", "outcome_reason", "escalation_reason"], json: [] },
  homes_listing_risk_signals: { text: ["summary", "review_note"], json: ["evidence_json"] },
  homes_listings: { text: ["apartment_type", "area_label"], json: ["rental_costs_json"] },
  homes_mobile_listing_profiles: { text: ["agency_name"], json: [] },
  homes_operations_tasks: { text: ["question", "reply"], json: ["context_json"] },
  homes_rental_cost_reviews: { text: [], json: ["input_json", "breakdown_json", "previous_breakdown_json", "previous_legacy_json"] },
  homes_self_visits: { text: ["access_evidence", "outcome", "charges_text", "meeting_details", "preferred_slots"], json: [] },
  homes_shortlist: { text: ["note"], json: [] },
  homes_verification_reviews: { text: ["review_note"], json: [] },
};

/** Staff and system text: keeps its wording, only the number is cut out. Named here, not read from the registry. */
const STAFF_TEXT_COLUMNS: Record<string, string[]> = {
  homes_listing_reports: ["outcome_reason", "escalation_reason"],
  homes_listing_risk_signals: ["summary", "review_note"],
  homes_verification_reviews: ["review_note"],
};

/** Columns under a UNIQUE constraint: replaced by the placeholder and the row id. Named here, not read from the registry. */
const DISTINCT_TEXT_COLUMNS: Record<string, string[]> = { homes_listing_fees: ["label"], homes_listing_report_evidence: ["note"] };

/** Every column the participant-erasure registry redacts, by table. */
function registryRedactedColumns(): Map<string, { text: string[]; json: string[] }> {
  const map = new Map<string, { text: string[]; json: string[] }>();
  for (const { table, participantErasure: columns } of HOMES_PARTICIPANT_ERASURE_CLASSIFICATION) {
    const text = [...(columns.redact ?? []), ...(columns.redactDistinct ?? [])];
    const json = [...(columns.redactJson ?? [])];
    if (text.length + json.length > 0) map.set(table, { text, json });
  }
  return map;
}

/**
 * One row the participant owns, wrote or is a party to in every table the registry redacts, then
 * every redacted column of those rows set to text holding the number in every spelling. The rows
 * are named here, not found through the registry's owner conditions, so a narrowed condition
 * leaves a seeded row unredacted and fails the scan. A live counterpart's fee and inspection cache
 * row carry the number too and must be kept.
 */
async function seedClassifiedText(db: AppDatabase, input: { participantId: string; phone: string; listingId: string; requesterParticipantId: string; requesterListingId: string }) {
  const { participantId, phone, listingId, requesterParticipantId, requesterListingId } = input;
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  const d = phone.slice(-10);
  const spellings = [...phoneSpellings(phone), phone, `00234 ${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`, `0${d.slice(0, 3)}\u00a0${d.slice(3, 6)}\u2013${d.slice(6)}`,
    `0${d.slice(0, 3)}/${d.slice(3, 6)}/${d.slice(6)}`, [..."0" + d].map((digit) => String.fromCharCode(0xff10 + Number(digit))).join("")];
  const written = `call ${spellings.join(", or ")}`;
  await db.execute("UPDATE homes_inspection_requests SET agent_id = 'agent-x' WHERE id = 'inspection-y'");
  const insert = async (sql: string, params: unknown[]) => { await db.execute(sql, params); };
  await insert("INSERT INTO homes_inspection_agent_ratings (id, tenant_id, booking_id, agent_id, requester_participant_id, rating, comment, source_event_id, created_at) VALUES ('rating-x', $1, 'booking-x', 'agent-x', $2, 4, 'ok', 'rating-x', $3)", [TENANT, participantId, now]);
  await insert("INSERT INTO homes_inspection_agent_ratings (id, tenant_id, booking_id, agent_id, requester_participant_id, rating, comment, source_event_id, created_at) VALUES ('rating-y', $1, 'booking-y', 'agent-x', $2, 2, 'ok', 'rating-y', $3)", [TENANT, requesterParticipantId, now]);
  for (const [id, listing, owner] of [["fee-x", listingId, participantId], ["fee-x2", listingId, participantId], ["fee-control", requesterListingId, requesterParticipantId]]) {
    await insert("INSERT INTO homes_listing_fees (id, tenant_id, listing_id, owner_participant_id, label, amount_minor_units, currency, cadence, source_event_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $1, 1000, 'NGN', 'one_time', $1, $5, $5)", [id, TENANT, listing, owner, now]);
  }
  await insert(`INSERT INTO homes_listing_media (id, tenant_id, listing_id, owner_participant_id, classification, media_type, status, provider, provider_media_id, provider_message_id, source_event_id,
      original_name, content_type, byte_size, content_sha256, storage_key, created_at) VALUES ('media-x', $1, $2, $3, 'interior', 'photo', 'private_draft', 'meta', 'pm-x', 'pmsg-x', 'media-x', 'x.jpg', 'image/jpeg', 100, 'sha', 'storage/media-x', $4)`, [TENANT, listingId, participantId, now]);
  // Closed reports: an open one would be held for staff (see the erasure hold tests), and this
  // fixture proves the erasure itself.
  await insert(`INSERT INTO homes_listing_reports (id, tenant_id, listing_id, reporter_participant_id, reason, status, source_event_id, created_at, updated_at, escalation_reason, escalated_by_user_id, escalated_at)
      VALUES ('listing-report-x', $1, $2, $3, 'inspection_dispute:x', 'resolved', 'listing-report-x', $4, $4, 'x', 'staff-x', $4)`, [TENANT, requesterListingId, participantId, now]);
  for (const id of ["report-evidence-x", "report-evidence-x2"]) {
    await insert("INSERT INTO homes_listing_report_evidence (id, tenant_id, report_id, evidence_kind, note, created_at) VALUES ($1, $2, 'listing-report-x', 'photo', $1, $3)", [id, TENANT, now]);
  }
  await insert("INSERT INTO homes_listing_risk_signals (id, tenant_id, listing_id, kind, severity, summary, evidence_json, evidence_hash, status, created_at, updated_at) VALUES ('risk-x', $1, $2, 'price_outlier', 'low', 'x', '{}', 'h', 'open', $3, $3)", [TENANT, listingId, now]);
  await insert("INSERT INTO homes_mobile_listing_profiles (tenant_id, listing_id, owner_participant_id, lister_role, agency_name, created_at, updated_at) VALUES ($1, $2, $3, 'agent', 'x', $4, $4)", [TENANT, listingId, participantId, now]);
  await insert("INSERT INTO homes_operations_tasks (id, tenant_id, participant_id, match_id, kind, status, context_json, question, source_event_id, created_at, updated_at) VALUES ('task-x', $1, $2, 'match-x', 'question', 'waiting', '{}', 'x', 'task-x', $3, $3)", [TENANT, participantId, now]);
  await insert(`INSERT INTO homes_rental_cost_reviews (id, tenant_id, listing_id, owner_participant_id, listing_version, input_json, breakdown_json, digest, request_key, request_digest, created_at, expires_at)
      VALUES ('cost-review-x', $1, $2, $3, 1, '{}', '{}', 'd', 'cost-review-x', 'rd', $4, $5)`, [TENANT, listingId, participantId, now, later]);
  await insert("INSERT INTO homes_self_visits (id, tenant_id, participant_id, match_id, status, created_at, updated_at) VALUES ('visit-x', $1, $2, 'match-x', 'requested', $3, $3)", [TENANT, participantId, now]);
  await insert("INSERT INTO homes_shortlist (tenant_id, participant_id, match_id, saved, note, updated_at) VALUES ($1, $2, 'match-x', true, 'x', $3)", [TENANT, participantId, now]);
  await insert("INSERT INTO homes_verification_reviews (id, tenant_id, listing_id, inspection_report_id, status, evidence_version, created_at, updated_at) VALUES ('verification-x', $1, $2, 'report-x', 'pending', 1, $3, $3)", [TENANT, listingId, now]);
  // The inspection idempotency cache: the erased agent's own result, and a live requester's.
  await insert("INSERT INTO homes_inspection_mutation_results (tenant_id, actor_id, operation, source_event_id, payload_hash, result_json, created_at) VALUES ($1, $2, 'apply_to_inspect', 'mutation-x', 'payload-hash-x', $3, $4)",
    [TENANT, participantId, JSON.stringify({ displayName: "Zainab Probe-Agent", experience: written, phone }), now]);
  await insert("INSERT INTO homes_inspection_mutation_results (tenant_id, actor_id, operation, source_event_id, payload_hash, result_json, created_at) VALUES ($1, $2, 'rate_agent', 'mutation-control', 'payload-hash-control', $3, $4)",
    [TENANT, requesterParticipantId, JSON.stringify({ rated: true }), now]);
  // Results other actors stored that name the participant: a counterparty's quoted request with its
  // number in the agent's scope, and a staff action on its agent profile that carries no number at all.
  await insert("INSERT INTO homes_inspection_mutation_results (tenant_id, actor_id, operation, source_event_id, payload_hash, result_json, created_at) VALUES ($1, $2, 'requestInspection', 'mutation-counterparty', 'payload-hash-counterparty', $3, $4)",
    [TENANT, requesterParticipantId, JSON.stringify({ quote: { scope: written } }), now]);
  await insert("INSERT INTO homes_inspection_mutation_results (tenant_id, actor_id, operation, source_event_id, payload_hash, result_json, created_at) VALUES ($1, 'staff-user-x', 'recordIdentityCheck', 'mutation-staff', 'payload-hash-staff', $2, $3)",
    [TENANT, JSON.stringify({ agentId: "agent-x", note: "Spoke to Zainab Probe-Agent" }), now]);
  // A report someone else filed on the participant's listing that does not name its number stays theirs.
  await insert(`INSERT INTO homes_listing_reports (id, tenant_id, listing_id, reporter_participant_id, reason, status, source_event_id, created_at, updated_at)
      VALUES ('listing-report-z', $1, $2, $3, 'Photos look out of date', 'dismissed', 'listing-report-z', $4, $4)`, [TENANT, listingId, requesterParticipantId, now]);
  await insert("INSERT INTO users (id, phone_number, roles_json, created_at, updated_at) VALUES ('staff-user-x', '+2348000079901', '[\"ops_admin\"]', $1, $1)", [now]);
  // Staff history and audit copies: a closed-beta tester entry for the number, and staff actions and
  // audit snapshots on the participant's tester entry, agent profile and an inspection request it was offered.
  await insert("INSERT INTO homes_approved_testers (id, tenant_id, phone_number, note, status, version, added_by_user_id, created_at, updated_at) VALUES ('tester-x', $1, $2, 'Tester Zainab Probe-Agent', 'active', 1, 'staff-user-x', $3, $3)", [TENANT, phone, now]);
  const staffEvent = (id: string, subjectType: string, subjectId: string, metadata: unknown) => insert(
    `INSERT INTO homes_staff_action_events (id, tenant_id, actor_user_id, actor_role, action_type, subject_type, subject_id, reason, outcome, source_event_id, trace_id, metadata_json, created_at)
     VALUES ($1, $2, 'staff-user-x', 'ops_admin', $1, $3, $4, 'Reviewed the record', 'done', $1, $1, $5, $6)`, [id, TENANT, subjectType, subjectId, JSON.stringify(metadata), now]);
  await staffEvent("staff-tester", "homes_approved_tester", "tester-x", { phoneNumber: phone });
  await staffEvent("staff-agent", "homes_inspection_agent", "agent-x", { detail: { displayName: "Zainab Probe-Agent", scopeSummary: written } });
  await staffEvent("staff-request", "homes_inspection_request", "inspection-y", { detail: { quote: { scope: "Walkthroughs by Zainab Probe-Agent" } } });
  await staffEvent("staff-names", "homes_listing_report", "listing-report-z", { note: `Reporter asked staff to call ${phone}` });
  await staffEvent("staff-control", "homes_staff_launch_controls", TENANT, { flags: { demand: true } });
  const audit = (entityType: string, entityId: string, after: unknown) => insertAuditLogAsync(db, { actor: { actorType: "admin", actorId: "staff-user-x", ipAddress: "10.0.0.7" }, action: `${entityType}.reviewed`, entityType, entityId, before: { version: 1 }, after });
  await audit("homes_inspection_agent", "agent-x", { displayName: "Zainab Probe-Agent", scopeSummary: written });
  await audit("homes_approved_tester", "tester-x", { phoneNumber: phone });
  await audit("homes_access_checkout", "checkout-control", { amountMinorUnits: 500_000, currency: "NGN" });

  const rows: Record<string, string[]> = {
    homes_inspection_agent_ratings: ["id = 'rating-x'", "id = 'rating-y'"],
    homes_inspection_agents: ["id = 'agent-x'"],
    homes_inspection_bookings: ["id = 'booking-x'", "id = 'booking-y'"],
    homes_inspection_evidence: ["id = 'evidence-x'"],
    homes_inspection_reports: ["id = 'report-x'"],
    homes_inspection_requests: ["id = 'inspection-x'", "id = 'inspection-y'"],
    homes_listing_fees: ["id = 'fee-x'", "id = 'fee-x2'"],
    homes_listing_media: ["id = 'media-x'"],
    homes_listing_report_evidence: ["id = 'report-evidence-x'", "id = 'report-evidence-x2'"],
    homes_listing_reports: ["id = 'listing-report-x'"],
    homes_listing_risk_signals: ["id = 'risk-x'"],
    homes_listings: [`id = '${listingId}'`],
    homes_mobile_listing_profiles: [`listing_id = '${listingId}'`],
    homes_operations_tasks: ["id = 'task-x'"],
    homes_rental_cost_reviews: ["id = 'cost-review-x'"],
    homes_self_visits: ["id = 'visit-x'"],
    homes_shortlist: ["match_id = 'match-x'"],
    homes_verification_reviews: ["id = 'verification-x'"],
  };
  // Fixture coverage: every column the registry redacts is seeded here.
  for (const [table, columns] of registryRedactedColumns()) {
    for (const column of [...columns.text, ...columns.json]) {
      assert.ok([...(PARTICIPANT_TEXT_COLUMNS[table]?.text ?? []), ...(PARTICIPANT_TEXT_COLUMNS[table]?.json ?? [])].includes(column), `${table}.${column} is redacted but not seeded`);
    }
  }
  assert.deepEqual(Object.keys(rows).sort(), Object.keys(PARTICIPANT_TEXT_COLUMNS).sort(), "the fixture seeds a row in every table with participant text");
  for (const [table, predicates] of Object.entries(rows)) {
    const { text, json } = PARTICIPANT_TEXT_COLUMNS[table]!;
    for (const [index, predicate] of predicates.entries()) {
      const values = [
        ...text.map((column) => `${table}.${column} ${index}: ${written}`),
        ...json.map((column) => JSON.stringify({ note: `${column}: ${written}`, [phone]: "contact", list: [phone, Number(d), "keep"], nested: { to: spellings[1] }, n: Number(d) })),
      ];
      const assignments = [...text, ...json].map((column, position) => `${column} = $${position + 1}`).join(", ");
      const changed = await db.execute(`UPDATE ${table} SET ${assignments} WHERE tenant_id = '${TENANT}' AND ${predicate}`, values);
      assert.equal(Number(changed.changes), 1, `${table} ${predicate}`);
    }
  }
  // Two owned values that differ only in how the number is written still redact to distinct values.
  await db.execute("UPDATE homes_listing_fees SET label = $1 WHERE id = 'fee-x'", [`Agency fee ${spellings[0]}`]);
  await db.execute("UPDATE homes_listing_fees SET label = $1 WHERE id = 'fee-x2'", [`Agency fee ${phone}`]);
  await db.execute("UPDATE homes_listing_report_evidence SET note = $1 WHERE id = 'report-evidence-x'", [`Photo from ${spellings[0]}`]);
  await db.execute("UPDATE homes_listing_report_evidence SET note = $1 WHERE id = 'report-evidence-x2'", [`Photo from ${phone}`]);
  // An owned value that names the person but not the number is still the participant's: replaced whole.
  await db.execute("INSERT INTO homes_listing_fees (id, tenant_id, listing_id, owner_participant_id, label, amount_minor_units, currency, cadence, source_event_id, created_at, updated_at) VALUES ('fee-x3', $1, $2, $3, 'Agency fee for Zainab Probe-Agent', 1000, 'NGN', 'one_time', 'fee-x3', $4, $4)",
    [TENANT, listingId, participantId, now]);
  // A JSON column holding legacy text that is not JSON is redacted as text.
  await db.execute("UPDATE homes_rental_cost_reviews SET previous_legacy_json = $1 WHERE id = 'cost-review-x'", [`legacy note: ${written}`]);
  // A live counterpart's row that mentions the erased number is theirs, not the erased person's.
  const control = `control ${OTHER_TENANT}: ${written}`;
  await db.execute("UPDATE homes_listing_fees SET label = $1 WHERE id = 'fee-control'", [control]);
  return { rows, control };
}

/** Every table where a raw row scan finds any of the needles, outside rows carrying the exclude marker. */
async function rowsContainingAny(db: AppDatabase, needles: Record<string, string>, exclude: string): Promise<Record<string, Record<string, number>>> {
  const found: Record<string, Record<string, number>> = {};
  for (const [label, needle] of Object.entries(needles)) {
    const hits = await rowsContaining(db, needle, exclude);
    if (Object.keys(hits).length > 0) found[label] = hits;
  }
  return found;
}

/** The spellings and digests security review 2 scanned for (p52). */
function scanNeedles(phone: string): Record<string, string> {
  const d = phone.slice(-10);
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  return {
    contiguous10: d, spaced_local: `0${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`, spaced_intl: `+234 ${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`,
    dashed: `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`, dotted: `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}`,
    paren0_intl: `+234 (0) ${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`, paren_area: `(0${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`,
    sha256_phone: sha(phone), sha256_tenant_phone: sha(`${TENANT}:${phone}`), short_digest: sha(phone).slice(0, 12), md5_phone: createHash("md5").update(phone).digest("hex"),
    agent_name: "Zainab Probe-Agent",
  };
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
    await db.execute("UPDATE inbox_events SET paid_ai_allowed = FALSE, paid_speech_allowed = TRUE WHERE id = $1", [queue.pending]);
    const cooldown = await enqueueOutboxCommand(db, {
      tenantId: TENANT, domain: "homes", commandType: "whatsapp_send", aggregateType: "whatsapp-paid-notice",
      aggregateId: session.userId, idempotencyKey: "synthetic-homes-cooldown", orderingSequence: 0, provider: "mock",
      payload: { message: { toPhoneNumber: phone } },
    });
    const otherCooldown = await enqueueOutboxCommand(db, {
      tenantId: OTHER_TENANT, domain: "homes", commandType: "whatsapp_send", aggregateType: "whatsapp-paid-notice",
      aggregateId: session.userId, idempotencyKey: "synthetic-control-cooldown", orderingSequence: 0, provider: "mock",
      payload: { message: { toPhoneNumber: phone } },
    });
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
    assert.deepEqual(await db.queryOne("SELECT paid_ai_allowed, paid_speech_allowed FROM inbox_events WHERE id = $1", [queue.pending]),
      { paid_ai_allowed: null, paid_speech_allowed: null });
    assert.deepEqual(await db.queryOne("SELECT aggregate_id, status, canonical_payload_json FROM outbox_commands WHERE id = $1", [cooldown.command.id]),
      { aggregate_id: `erased:${cooldown.command.id}`, status: "cancelled", canonical_payload_json: "{}" });
    assert.equal((await getOutboxCommand(db, otherCooldown.command.id)).status, "pending");
    assert.ok(await db.queryOne("SELECT aggregate_id FROM outbox_aggregate_sequences WHERE aggregate_type = 'whatsapp-paid-notice' AND aggregate_id = $1", [session.userId]));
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
    // The participant's inspection text is replaced whole, as agent and as requester.
    const erasedText = PARTICIPANT_ERASURE_TEXT_PLACEHOLDER;
    assert.deepEqual(await db.queryOne(`SELECT r.note, a.scope_summary, b.cancellation_reason, e.notes, rep.summary FROM homes_inspection_requests r
      JOIN homes_inspection_agents a ON a.id = 'agent-x' JOIN homes_inspection_bookings b ON b.id = 'booking-x'
      JOIN homes_inspection_evidence e ON e.id = 'evidence-x' JOIN homes_inspection_reports rep ON rep.id = 'report-x' WHERE r.id = 'inspection-x'`), {
      note: erasedText, scope_summary: erasedText, cancellation_reason: erasedText, notes: erasedText, summary: erasedText,
    });
    assert.equal((await db.queryOne<{ reason: string }>("SELECT cancellation_reason AS reason FROM homes_inspection_bookings WHERE id = 'booking-y'"))?.reason, erasedText);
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
      { includes: erasedText, expense_description: erasedText, refund_terms: erasedText });
    const marker = `deleted:participant:${session.participantId}`;
    for (const table of ["homes_access_events", "homes_journey_events", "homes_connection_events"]) {
      const row = await db.queryOne<{ actor_id: string; metadata_json: string }>(`SELECT actor_id, metadata_json FROM ${table} WHERE id LIKE '%-event-x'`);
      assert.deepEqual([row?.actor_id, row?.metadata_json], [marker, PARTICIPANT_ERASURE_JSON_STUB], table);
    }
    await assertProtectedTablesRefuseWrites(db, session.participantId, before.listing.id);

    // Nothing that belongs to the erased participant still carries the number. The canonical
    // Neo account is preserved by Homes-only erasure; the other tenant is the control.
    assert.deepEqual(await rowsContaining(db, digits, OTHER_TENANT), { users: 1 });
    assert.deepEqual(await db.queryOne("SELECT phone_number, note, status, added_by_user_id FROM homes_approved_testers WHERE id = 'tester-a'"),
      // The staff note keeps its wording; only the number is cut out (ENG-PLAN-0088 88C).
      { phone_number: "deleted:tester:tester-a", note: "Invited [number removed] from the beta list", status: "revoked", added_by_user_id: controlUser.id });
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
      { searchesDeleted: 0, listingsWithdrawn: 0, alertsSuppressed: 0, holds: 0, alreadyErased: true });
  } finally { await runtime.close(); }
});

for (const path of ["homes-only", "canonical"] as const) {
  test(`every column the erasure registry redacts is erased and the database holds no spelling or digest of the number [${path}]`, async () => {
    const runtime = await startRuntime();
    const { db } = runtime;
    try {
      const phone = path === "homes-only" ? "+2348000073111" : "+2348000073121";
      const digits = phone.slice(-10);
      if (path === "canonical") await createUser(db, { phoneNumber: phone, name: "Canonical registry owner", roles: ["buyer"] });
      const before = await seedWhatsAppHistory(db, phone);
      const { token, session } = await runtime.signIn(phone);
      const subjects = await seedErasureSubjects(db, { participantId: session.participantId, phone, listingId: before.listing.id, reviewerUserId: session.userId! });
      const { rows, control } = await seedClassifiedText(db, { participantId: session.participantId, phone, listingId: before.listing.id,
        requesterParticipantId: subjects.requester.participant.id, requesterListingId: subjects.requester.listing.id });
      const pattern = (await db.queryOne<{ pattern: string }>("SELECT homes_privacy_phone_pattern($1) AS pattern", [digits]))!.pattern;
      const columnValues = async () => {
        const values: Array<{ where: string; column: string; json: boolean; value: string | null; matches: boolean; deleted: boolean }> = [];
        for (const [table, predicates] of Object.entries(rows)) {
          const { text, json } = PARTICIPANT_TEXT_COLUMNS[table]!;
          for (const predicate of predicates) {
            for (const column of [...text, ...json]) {
              const row = await db.queryOne<{ value: string | null; matches: boolean }>(`SELECT ${column} AS value, COALESCE(${column} ~ $1, false) AS matches FROM ${table} WHERE tenant_id = $2 AND ${predicate}`, [pattern, TENANT]);
              // A row a dedicated step deletes holds nothing any more.
              values.push({ where: `${table}.${column} (${predicate})`, column, json: json.includes(column), value: row?.value ?? null, matches: row?.matches ?? false, deleted: !row });
            }
          }
        }
        return values;
      };
      for (const entry of await columnValues()) assert.ok(entry.matches, `${entry.where} holds the number before erasure`);

      if (path === "homes-only") {
        assert.match((await runtime.eraseOverHttp(token, "registry")).status, /^completed/);
      } else {
        const admin = await createUser(db, { phoneNumber: "+2348099900121", name: "Privacy admin", roles: ["ops_admin"] });
        const opened = await createPrivacyDeletionRequest(db, { userId: session.userId!, phoneNumber: phone });
        const completed = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id, status: "completed",
          notes: "Execute canonical erasure.", executionEnabled: true, uploadStorage: memoryStorage() });
        assert.equal(completed.status, "completed");
      }

      const after = await columnValues();
      console.log("deleted by a dedicated step:", [...new Set(after.filter((entry) => entry.deleted).map((entry) => entry.where.split(".")[0]))].join(", ") || "none");
      for (const entry of after.filter((value) => !value.deleted)) {
        assert.equal(entry.matches, false, `${entry.where} still holds the number: ${entry.value}`);
        // Replaced whole by the fixed placeholder, or cleared by a dedicated step: never edited in place.
        const placeholder = entry.json ? PARTICIPANT_ERASURE_JSON_STUB : PARTICIPANT_ERASURE_TEXT_PLACEHOLDER;
        const distinct = DISTINCT_TEXT_COLUMNS[entry.where.split(".")[0]!]?.includes(entry.column);
        if (STAFF_TEXT_COLUMNS[entry.where.split(".")[0]!]?.includes(entry.column)) {
          // Staff wording stays; every spelling of the number became the in-text placeholder.
          assert.match(entry.value ?? "", /^homes_\w+\.\w+ \d: call \[number removed\](, or \[number removed\])+$/, `${entry.where} lost its staff wording: ${entry.value}`);
        } else if (!distinct) assert.ok(entry.value === null || entry.value === "" || entry.value === placeholder, `${entry.where} was not replaced whole: ${entry.value}`);
      }
      assert.equal((await db.queryOne<{ value: string }>("SELECT evidence_json AS value FROM homes_listing_risk_signals WHERE id = 'risk-x'"))?.value, PARTICIPANT_ERASURE_JSON_STUB);
      // A JSON column holding legacy text that is not JSON gets the same stub.
      assert.equal((await db.queryOne<{ value: string }>("SELECT previous_legacy_json AS value FROM homes_rental_cost_reviews WHERE id = 'cost-review-x'"))?.value, PARTICIPANT_ERASURE_JSON_STUB);
      // Values under a UNIQUE constraint stay distinct.
      assert.deepEqual((await db.query<{ label: string }>("SELECT label FROM homes_listing_fees WHERE id IN ('fee-x', 'fee-x2', 'fee-x3') ORDER BY id")).map((row) => row.label),
        ["[erased] #fee-x", "[erased] #fee-x2", "[erased] #fee-x3"]);
      assert.deepEqual((await db.query<{ note: string }>("SELECT note FROM homes_listing_report_evidence WHERE report_id = 'listing-report-x' ORDER BY id")).map((row) => row.note),
        // The mobile request also deletes the reporter's evidence after erasure.
        path === "homes-only" ? [] : ["[erased] #report-evidence-x", "[erased] #report-evidence-x2"]);
      // A counterparty's row that names the number is replaced whole; one that does not is kept.
      assert.equal((await db.queryOne<{ comment: string }>("SELECT comment FROM homes_inspection_agent_ratings WHERE id = 'rating-y'"))?.comment, "[erased]");
      assert.equal((await db.queryOne<{ reason: string }>("SELECT reason FROM homes_listing_reports WHERE id = 'listing-report-z'"))?.reason, "Photos look out of date");
      // Staff history keeps actor, subject, reason and outcome; its metadata copies become the stub.
      assert.deepEqual(await db.query("SELECT id, reason, metadata_json FROM homes_staff_action_events WHERE id LIKE 'staff-%' ORDER BY id"), [
        { id: "staff-agent", reason: "Reviewed the record", metadata_json: PARTICIPANT_ERASURE_JSON_STUB },
        { id: "staff-control", reason: "Reviewed the record", metadata_json: JSON.stringify({ flags: { demand: true } }) },
        { id: "staff-names", reason: "Reviewed the record", metadata_json: PARTICIPANT_ERASURE_JSON_STUB },
        { id: "staff-request", reason: "Reviewed the record", metadata_json: PARTICIPANT_ERASURE_JSON_STUB },
        { id: "staff-tester", reason: "Reviewed the record", metadata_json: PARTICIPANT_ERASURE_JSON_STUB },
      ]);
      await assert.rejects(() => db.execute("UPDATE homes_staff_action_events SET metadata_json = $1 WHERE id = 'staff-control'", [PARTICIPANT_ERASURE_JSON_STUB]), /immutable/);
      await assert.rejects(() => db.execute("DELETE FROM homes_staff_action_events WHERE id = 'staff-agent'"), /immutable/);
      assert.deepEqual(await db.query("SELECT entity_id, before_snapshot, after_snapshot, ip_address FROM audit_logs WHERE actor_id = 'staff-user-x' ORDER BY entity_id"), [
        // The IP on a staff audit row is the staff member's (Homes never records a participant's IP) and stays.
        { entity_id: "agent-x", before_snapshot: PARTICIPANT_ERASURE_JSON_STUB, after_snapshot: PARTICIPANT_ERASURE_JSON_STUB, ip_address: "10.0.0.7" },
        { entity_id: "checkout-control", before_snapshot: JSON.stringify({ version: 1 }), after_snapshot: JSON.stringify({ amountMinorUnits: 500_000, currency: "NGN" }), ip_address: "10.0.0.7" },
        { entity_id: "tester-x", before_snapshot: PARTICIPANT_ERASURE_JSON_STUB, after_snapshot: PARTICIPANT_ERASURE_JSON_STUB, ip_address: "10.0.0.7" },
      ]);
      // The staff note about the tester keeps its wording; it never named the number.
      assert.deepEqual(await db.queryOne("SELECT phone_number, note, status FROM homes_approved_testers WHERE id = 'tester-x'"), { phone_number: "deleted:tester:tester-x", note: "Tester Zainab Probe-Agent", status: "revoked" });
      // A live counterpart's own row is not the erased participant's to rewrite.
      assert.equal((await db.queryOne<{ label: string }>("SELECT label FROM homes_listing_fees WHERE id = 'fee-control'"))?.label, control);
      // The inspection cache keeps its replay keys and digests. The participant's own result and other
      // actors' results that name it become the stub; a live requester's unrelated result is untouched.
      assert.deepEqual(await db.query("SELECT actor_id, source_event_id, payload_hash, result_json FROM homes_inspection_mutation_results WHERE source_event_id LIKE 'mutation-%' ORDER BY source_event_id"), [
        { actor_id: subjects.requester.participant.id, source_event_id: "mutation-control", payload_hash: "payload-hash-control", result_json: JSON.stringify({ rated: true }) },
        { actor_id: subjects.requester.participant.id, source_event_id: "mutation-counterparty", payload_hash: "payload-hash-counterparty", result_json: PARTICIPANT_ERASURE_JSON_STUB },
        { actor_id: "staff-user-x", source_event_id: "mutation-staff", payload_hash: "payload-hash-staff", result_json: PARTICIPANT_ERASURE_JSON_STUB },
        { actor_id: session.participantId, source_event_id: "mutation-x", payload_hash: "payload-hash-x", result_json: PARTICIPANT_ERASURE_JSON_STUB },
      ]);
      // Outside the erasure routine the cache stays append-only, for the erased row and for a live one.
      await assert.rejects(() => db.execute("UPDATE homes_inspection_mutation_results SET result_json = '{}' WHERE source_event_id = 'mutation-x'"), /immutable/);
      await assert.rejects(() => db.execute("UPDATE homes_inspection_mutation_results SET result_json = '{\"privacyErased\":true}' WHERE source_event_id = 'mutation-control'"), /immutable/);
      await assert.rejects(() => db.execute("DELETE FROM homes_inspection_mutation_results WHERE source_event_id = 'mutation-x'"), /immutable/);

      // Whole database, every table: no spelling or digest of the number outside the control rows.
      // Homes-only erasure keeps the canonical Neo account; canonical erasure removes it too. The
      // staff note naming the tester keeps its wording (88C).
      const staffNote = { agent_name: { homes_approved_testers: 1 } };
      assert.deepEqual(await rowsContainingAny(db, scanNeedles(phone), OTHER_TENANT), path === "homes-only" ? { contiguous10: { users: 1 }, ...staffNote } : staffNote);
    } finally { await runtime.close(); }
  });
}

test("stored values a counterparty shaped against erasure never stop it: deep, escaped and invalid JSON are replaced whole", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000073131";
    const d = phone.slice(-10);
    const spaced = `0${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`;
    const seeded = await seedWhatsAppHistory(db, phone);
    const owner = await createUser(db, { phoneNumber: "+2348099900131", name: "Reviewer", roles: ["ops_admin"] });
    const subjects = await seedErasureSubjects(db, { participantId: seeded.participant.id, phone, listingId: seeded.listing.id, reviewerUserId: owner.id });
    const counterparty = subjects.requester.participant.id;
    let nested: unknown = `tenant said call ${spaced}`;
    for (let depth = 0; depth < 1000; depth += 1) nested = [nested];
    const hostile: Record<string, string> = {
      "evidence-deep": JSON.stringify({ gate: nested }),
      // Far deeper than PostgreSQL's JSON parser accepts: a parse would fail, a text match does not.
      "evidence-deeper": `${"[".repeat(100_000)}"call ${spaced}"${"]".repeat(100_000)}`,
      "evidence-escaped": JSON.stringify({ gate: `call 0${d.slice(0, 3)}\n${d.slice(3, 6)}\n${d.slice(6)}` }),
      "evidence-invalid": `not json {{{ ${phone}`,
      "evidence-clean": JSON.stringify({ gate: "locked" }),
    };
    const now = new Date().toISOString();
    // The counterparty's checklists on an inspection the participant requested: party rows, kept unless they name the number.
    for (const [id, checklist] of Object.entries(hostile)) {
      await db.execute(
        `INSERT INTO homes_inspection_evidence (id, tenant_id, request_id, booking_id, listing_id, kind, checklist_json, visibility, created_by_participant_id, source_event_id, created_at)
         VALUES ($1, $2, 'inspection-x', 'booking-x', $3, 'note', $4, 'requester', $5, $1, $6)`,
        [id, TENANT, seeded.listing.id, checklist, counterparty, now],
      );
    }
    await db.execute("INSERT INTO homes_inspection_mutation_results (tenant_id, actor_id, operation, source_event_id, payload_hash, result_json, created_at) VALUES ($1, $2, 'submitInspectionEvidence', 'mutation-deeper', 'digest', $3, $4)",
      [TENANT, counterparty, hostile["evidence-deeper"], now]);
    assert.equal(await db.queryOne("SELECT checklist_json::jsonb FROM homes_inspection_evidence WHERE id = 'evidence-deeper'").then(() => "parsed", () => "refused"), "refused", "the fixture is beyond the JSON parser");

    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: seeded.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-hostile", traceId: "erase-hostile",
      authority: await homesErasureAuthority(db, TENANT, seeded.participant.id) });

    assert.equal((await db.queryOne<{ erased: boolean }>("SELECT erased_at IS NOT NULL AS erased FROM homes_participants WHERE id = $1", [seeded.participant.id]))?.erased, true);
    assert.deepEqual(Object.fromEntries((await db.query<{ id: string; checklist_json: string }>("SELECT id, checklist_json FROM homes_inspection_evidence WHERE id = ANY($1::text[])", [Object.keys(hostile)]))
      .map((row) => [row.id, row.checklist_json])), {
      "evidence-deep": PARTICIPANT_ERASURE_JSON_STUB, "evidence-deeper": PARTICIPANT_ERASURE_JSON_STUB, "evidence-escaped": PARTICIPANT_ERASURE_JSON_STUB,
      "evidence-invalid": PARTICIPANT_ERASURE_JSON_STUB, "evidence-clean": hostile["evidence-clean"],
    });
    assert.equal((await db.queryOne<{ result_json: string }>("SELECT result_json FROM homes_inspection_mutation_results WHERE source_event_id = 'mutation-deeper'"))?.result_json, PARTICIPANT_ERASURE_JSON_STUB);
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
    // The inspection cache admits only the fixed stub, keeping key and digest: for the erased actor's
    // own result and another actor's result that names it, never for an unrelated one.
    for (const [actor, sourceEventId, result] of [[participantId, "cache-own", { phone }], [other.participant.id, "cache-other-names", { phone }],
      [other.participant.id, "cache-other-names-id", { participantId }], [other.participant.id, "cache-other", { rated: true }]] as const) {
      await db.execute("INSERT INTO homes_inspection_mutation_results (tenant_id, actor_id, operation, source_event_id, payload_hash, result_json, created_at) VALUES ($1, $2, 'apply_to_inspect', $3, 'digest', $4, $5)",
        [TENANT, actor, sourceEventId, JSON.stringify(result), now]);
    }
    const ownScope = `${TENANT}|${participantId}|8000073081|homes:${authority.requestId}`;
    const stub = '{"privacyErased":true}';
    const cache = (sourceEventId: string, result = stub, extra = "") => attempt(ownScope, `UPDATE homes_inspection_mutation_results SET result_json = $1${extra} WHERE source_event_id = '${sourceEventId}'`, [result]);
    await assert.rejects(() => cache("cache-own"), /rolled back/, "the stub for the erased actor passes");
    await assert.rejects(() => cache("cache-other-names"), /rolled back/, "the stub for another actor's result naming the number passes");
    await assert.rejects(() => cache("cache-other-names-id"), /rolled back/, "the stub for another actor's result naming the participant passes");
    await assert.rejects(() => cache("cache-own", '{"rewritten":true}'), /immutable/, "any other result");
    await assert.rejects(() => cache("cache-own", stub, ", payload_hash = 'other'"), /immutable/, "a changed digest");
    await assert.rejects(() => cache("cache-other"), /immutable/, "another actor's unrelated result");
    // Staff history admits only the metadata stub, on the erased participant's subjects or metadata naming it.
    const staffEvent = (id: string, subjectId: string, metadata: unknown) => db.execute(
      `INSERT INTO homes_staff_action_events (id, tenant_id, actor_user_id, actor_role, action_type, subject_type, subject_id, reason, outcome, source_event_id, trace_id, metadata_json, created_at)
       VALUES ($1, $2, 'staff-x', 'ops_admin', 'review', 'homes_participant', $3, 'Reviewed', 'done', $1, $1, $4, $5)`, [id, TENANT, subjectId, JSON.stringify(metadata), now]);
    await db.execute("INSERT INTO users (id, phone_number, roles_json, created_at, updated_at) VALUES ('staff-x', '+2348000079902', '[\"ops_admin\"]', $1, $1)", [now]);
    await staffEvent("staff-own", participantId, { version: 1 });
    await staffEvent("staff-names", other.participant.id, { contact: phone });
    await staffEvent("staff-other", other.participant.id, { version: 1 });
    const staff = (id: string, set: string, params: unknown[] = [stub]) => attempt(ownScope, `UPDATE homes_staff_action_events SET ${set} WHERE id = '${id}'`, params);
    await assert.rejects(() => staff("staff-own", "metadata_json = $1"), /rolled back/, "the stub on the erased participant's subject passes");
    await assert.rejects(() => staff("staff-names", "metadata_json = $1"), /rolled back/, "the stub on metadata naming the number passes");
    await assert.rejects(() => staff("staff-own", "metadata_json = $1", ['{"rewritten":true}']), /immutable/, "any other metadata");
    await assert.rejects(() => staff("staff-own", "metadata_json = $1, reason = 'changed'"), /immutable/, "a changed reason");
    // A reason naming the number admits only the deterministic in-text cut of that number (88C).
    await db.execute(`INSERT INTO homes_staff_action_events (id, tenant_id, actor_user_id, actor_role, action_type, subject_type, subject_id, reason, outcome, source_event_id, trace_id, metadata_json, created_at)
       VALUES ('staff-reason', $1, 'staff-x', 'ops_admin', 'review', 'homes_launch', $1, $2, 'done', 'staff-reason', 'staff-reason', '{}', $3)`, [TENANT, `Called ${phone} and 0805 999 8888`, now]);
    await assert.rejects(() => staff("staff-reason", "reason = $1", ["Called [number removed] and 0805 999 8888"]), /rolled back/, "the cut of the erased number passes");
    await assert.rejects(() => staff("staff-reason", "reason = $1", ["Called [number removed] and [number removed]"]), /immutable/, "cutting another number");
    await assert.rejects(() => staff("staff-reason", "reason = $1", ["Called [erased]"]), /immutable/, "any other rewrite");
    await assert.rejects(() => staff("staff-reason", "reason = $1, outcome = 'changed'", ["Called [number removed] and 0805 999 8888"]), /immutable/, "the cut with another change");
    await assert.rejects(() => staff("staff-other", "reason = $1", ["Reviewed [number removed]"]), /immutable/, "a reason that does not name the number");
    await assert.rejects(() => db.execute("UPDATE homes_staff_action_events SET reason = $1 WHERE id = 'staff-reason'", ["Called [number removed] and 0805 999 8888"]), /immutable/, "the cut outside erasure");
    await assert.rejects(() => staff("staff-other", "metadata_json = $1"), /immutable/, "another subject's unrelated history");
    await assert.rejects(() => db.execute("UPDATE homes_staff_action_events SET metadata_json = $1 WHERE id = 'staff-own'", [stub]), /immutable/, "outside erasure");
    await assert.rejects(() => db.execute("DELETE FROM homes_staff_action_events WHERE id = 'staff-own'"), /immutable/, "delete");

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
    // A reply on another Homes route with no inbound row: its key exists only on the outbox row.
    const secondary = await enqueueOutboxCommand(db, {
      tenantId: TENANT, domain: "homes", commandType: "whatsapp_reply", aggregateType: "conversation", aggregateId: `homes-secondary:${phone}`,
      payload: { to: phone, body: "From the second route" }, idempotencyKey: "reply-secondary", orderingSequence: 1, provider: "mock",
    });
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
      "SELECT status, privacy_erased_at IS NOT NULL AS erased, aggregate_id FROM outbox_commands WHERE id = ANY($1::text[]) ORDER BY id", [[queue.reply, queue.deadReply, secondary.command.id]]);
    assert.equal(inbox.length + outbox.length, 5);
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
    const ours = new Set([queue.pending, queue.dead, queue.reply, queue.deadReply, secondary.command.id]);
    for (let claimed = await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }); claimed; claimed = await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" })) {
      assert.ok(!ours.has(claimed.id), "an erased inbox row was claimed");
    }
    for (let claimed = await claimNextOutboxCommand(db, "worker", { now: "2099-01-01T00:00:00.000Z" }); claimed; claimed = await claimNextOutboxCommand(db, "worker", { now: "2099-01-01T00:00:00.000Z" })) {
      assert.ok(!ours.has(claimed.id), "an erased outbox row was claimed");
    }
  } finally { await runtime.close(); }
});

/**
 * Security review 2's spelling table (p54). Words for digits are not recognised. A separator-joined
 * longer run (a +1 number with the same ten digits, "1-803-…-9") is over-redacted, which is declared.
 */
const P54_REDACTED: Record<string, string> = {
  contiguous_intl: "+2348031230001", contiguous_234: "2348031230001", contiguous_local: "08031230001", bare10: "8031230001",
  spaced_local: "0803 123 0001", spaced_intl: "+234 803 123 0001", paren0_intl: "+234 (0) 803 123 0001", paren0_nospace: "+234(0)8031230001",
  paren_area: "(0803) 123-0001", paren_intl_area: "+234 (803) 123-0001", dashed: "803-123-0001", dotted: "0803.123.0001",
  double_space: "0803  123  0001", plus234_0: "+23408031230001", every_digit_spaced: "0 8 0 3 1 2 3 0 0 0 1",
  in_url_wa_me: "https://wa.me/2348031230001?text=hi", in_url_encoded_plus: "tel:%2B2348031230001", in_json: '{"phone":"+2348031230001"}',
  in_json_escaped: '{\\"to\\":\\"+2348031230001\\"}', after_letters: "phone08031230001end", tel_scheme: "tel:+234-803-123-0001",
  hash_prefixed: "#08031230001", slash_sep: "0803/123/0001", underscore_sep: "0803_123_0001", nbsp_sep: "0803\u00a0123\u00a00001",
  narrow_nbsp_sep: "0803\u202f123\u202f0001", en_dash_sep: "0803\u2013123\u20130001", em_dash_sep: "0803\u2014123\u20140001", tab_sep: "0803\t123\t0001",
  newline_split: "0803 123\n0001", crlf_split: "0803 123\r\n0001", triple_space: "0803   123   0001",
  fullwidth: "\uff10\uff18\uff10\uff13\uff11\uff12\uff13\uff10\uff10\uff10\uff11",
  arabic_indic: "\u0660\u0668\u0660\u0663\u0661\u0662\u0663\u0660\u0660\u0660\u0661", zero_width_inside: "0803\u200b123\u200b0001",
  intl_00: "002348031230001", intl_00_spaced: "00234 803 123 0001", plus_space_234: "+ 234 803 123 0001",
  // Security review 4 (S725D-6): further separators, each on its own.
  fullwidth_hyphen_sep: "0803\uff0d123\uff0d0001", minus_sign_sep: "0803\u2212123\u22120001", soft_hyphen_sep: "0803\u00ad123\u00ad0001",
  zwnj_sep: "0803\u200c123\u200c0001", comma_sep: "0803,123,0001", url_space_sep: "0803%20123%200001", json_escaped_slash: '{"to":"0803\\/123\\/0001"}',
  // Security review 5 (S725E-3): joiner, direction marks and bidi controls, and : ; |.
  zwj_sep: "0803\u200d123\u200d0001", lrm_sep: "0803\u200e123\u200e0001", rlm_sep: "0803\u200f123\u200f0001", alm_sep: "0803\u061c123\u061c0001",
  lre_pdf_sep: "0803\u202a123\u202c0001", rlo_sep: "0803\u202e123\u202e0001", lri_pdi_groups: "\u2066+234\u2069 \u2066803\u2069 \u2066123\u2069 \u20660001\u2069",
  colon_sep: "0803:123:0001", semicolon_sep: "0803;123;0001", pipe_sep: "0803|123|0001",
  // A comma-grouped amount with exactly the same ten digits is now read as the number too.
  amount_same_digits: "8,031,230,001",
  // Stored JSON text escapes control characters: a number split by a line break or tab still matches.
  json_escaped_newline: "0803\\n123\\n0001", json_escaped_tab: "0803\\t123\\t0001", json_escaped_crlf: "0803\\r\\n123 0001",
};
const P54_KEPT: Record<string, string> = {
  longer_after: "+23480312300012", longer_before: "98031230001", embedded_in_digits: "1180312300019", other_number: "+2348031230002",
  partial9: "803123000", account_number_like: "0123456789", date_like: "2026-08-03 12:30:00 01",
  // Declared as not recognised: four separators in a row, words, Devanagari digits, JSON \uXXXX digit escapes,
  // and a URL-encoded space right before the number (its 0 counts as an adjacent digit).
  url_space_lead: "call%200803%20123%200001",
  four_separators: "0803 - - 123 0001", words: "zero eight zero three one two three zero zero zero one",
  // Security review 5 (S725E-3): further separators and digit forms that stay declared as not recognised.
  middle_dot: "0803\u00b7123\u00b70001", bullet: "0803\u2022123\u20220001", tilde: "0803~123~0001", plus_sep: "0803+123+0001",
  backslash: "0803\\123\\0001", pct2d: "0803%2D123%2D0001", html_nbsp: "0803&nbsp;123&nbsp;0001",
  bengali: "\u09e6\u09ee\u09e6\u09e9\u09e7\u09e8\u09e9\u09e6\u09e6\u09e6\u09e7",
  devanagari: "\u0966\u096e\u0966\u0969\u0967\u0968\u0969\u0966\u0966\u0966\u0967", json_unicode_digits: "\\u0030\\u0038\\u0030\\u0033\\u0031\\u0032\\u0033\\u0030\\u0030\\u0030\\u0031",
};

test("the number selector recognises every written spelling of the number and leaves longer numbers alone", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const redact = async (value: string, digits = "8031400001") => (await db.queryOne<{ value: string }>("SELECT homes_privacy_redact_text($1, $2) AS value", [value, digits]))!.value;
    for (const spelling of ["+2348031400001", "2348031400001", "08031400001", "8031400001", "0803 140 0001", "+234 803 140 0001", "803-140-0001", "0803.140.0001",
      "(0803) 140 0001", "+234 (0) 803 140 0001", "+234-803-140-0001", "+23408031400001", "002348031400001", ...phoneSpellings("+2348031400001")]) {
      assert.equal(await redact(spelling), "[erased]", spelling);
    }
    assert.equal(await redact("call 0803 140 0001 now, or id:2348031400001:x"), "call [erased] now, or id:[erased]:x");
    for (const longer of ["+23480314000012", "98031400001", "80314000012", "18031400001", "0803 140 00012", "08031400002", "0002348031400001"]) {
      assert.equal(await redact(longer), longer, `${longer} is a different number`);
    }
    for (const [label, value] of Object.entries(P54_REDACTED)) {
      const out = await redact(`note: ${value} .`, "8031230001");
      assert.ok(out.includes("[erased]") && !/8031230001|803.?123.?0001/.test(out), `${label}: ${JSON.stringify(out)}`);
    }
    for (const [label, value] of Object.entries(P54_KEPT)) assert.equal(await redact(`note: ${value} .`, "8031230001"), `note: ${value} .`, label);
    // A separator run longer than three characters is no longer one number.
    assert.equal(await redact("0803    123 0001", "8031230001"), "0803    123 0001");
    // Cost stays linear: a megabyte of near misses is scanned well inside a second.
    const started = Date.now();
    await db.queryOne("SELECT length(homes_privacy_redact_text(repeat('0 8 0 3 1 2 3 0 0 0 ', 50000), '8031230001')) AS n");
    assert.ok(Date.now() - started < 5_000, "near-miss scan is not linear");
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

/** The national number written with spaces, as a counterparty would type it. */
function spacedNumber(phone: string): string {
  const d = phone.slice(-10);
  return `0${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`;
}

/** An approved inspection agent profile for a participant, with free slots. */
async function seedAgent(db: AppDatabase, id: string, participantId: string, slots: string[]) {
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  await db.execute(
    `INSERT INTO homes_inspection_agents (id, tenant_id, participant_id, display_name, status, city, service_area, services, inspection_fee_minor_units, currency, fee_cadence,
       cancellation_window_hours, scope_summary, approval_reference, approved_at, approval_expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'Agent', 'active', 'Abuja', 'Jabi', '["walkthrough"]', 500000, 'NGN', 'per_inspection', 24, 'Walkthroughs', 'approval', $4, $5, $4, $4)`,
    [id, TENANT, participantId, now, later],
  );
  for (const [index, slot] of slots.entries()) {
    const starts = new Date(Date.parse(later) + index * 7200000).toISOString();
    await db.execute("INSERT INTO homes_inspection_agent_slots (id, tenant_id, agent_id, starts_at, ends_at, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'open', $6, $6)",
      [slot, TENANT, id, starts, new Date(Date.parse(starts) + 3600000).toISOString(), now]);
  }
}

// ENG-PLAN 096/099 and section 132: keep records that belong to others and their narrative; only a
// value that names the erased number goes. Review 5 (R5-2) and security review 4 (S725D-2, -3, -4).
test("erasure replaces only the values that name the number in records other people wrote, including disputes about its inspections and their audit copies", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000075101";
    const spaced = spacedNumber(phone);
    const now = new Date().toISOString();
    const a = await seedWhatsAppHistory(db, phone, TENANT, "r5-a");
    const b = await seedWhatsAppHistory(db, "+2348000075102", TENANT, "r5-b");
    const c = await seedWhatsAppHistory(db, "+2348000075103", TENANT, "r5-c");
    const staff = await createUser(db, { phoneNumber: "+2348099975101", name: "Staff", roles: ["ops_admin"] });
    await seedAgent(db, "agent-a", a.participant.id, ["slot-a1"]);
    await seedAgent(db, "agent-c", c.participant.id, ["slot-c1"]);
    const request = (id: string, listingId: string, requester: string, agentId: string, scope: string, note: string, quoteScope: string) => db.execute(
      `INSERT INTO homes_inspection_requests (id, tenant_id, listing_id, listing_version, requester_participant_id, agent_id, status, scope, note, quote_scope, source_event_id, created_at, updated_at)
       VALUES ($1, $2, $3, 1, $4, $5, 'completed', $6, $7, $8, $1, $9, $9)`, [id, TENANT, listingId, requester, agentId, scope, note, quoteScope, now]);
    // A asked agent C to inspect C's listing; C's quote and C's offer are C's words.
    await request("request-a", c.listing.id, a.participant.id, "agent-c", "Check the borehole", "Gate code 4471", "Two-hour walkthrough with photos");
    await request("request-a2", c.listing.id, a.participant.id, "agent-c", "Second visit", "n", `Requester asked me to call ${spaced}`);
    await db.execute(
      `INSERT INTO homes_inspection_offers (id, tenant_id, request_id, agent_id, version, status, fee_minor_units, includes, slot_id, report_due_at, expense_minor_units,
         expense_description, cancellation_window_hours, cancellation_fee_minor_units, refund_terms, expires_at, created_at)
       VALUES ('offer-c', $1, 'request-a', 'agent-c', 1, 'submitted', 500000, $2, 'slot-c1', $3, 0, 'Transport', 24, 0, 'Full refund a day ahead', $3, $3)`,
      [TENANT, `Walkthrough; requester said WhatsApp ${spaced}`, now],
    );
    // B asked A, as agent, to inspect C's listing: B's scope and note are B's.
    await request("request-b", c.listing.id, b.participant.id, "agent-a", "Check the generator and borehole", "Gate code 4471", `Agent A, call ${spaced}`);
    await db.execute(
      `INSERT INTO homes_inspection_bookings (id, tenant_id, request_id, agent_id, slot_id, listing_id, requester_participant_id, status, starts_at, ends_at, fee_minor_units, currency,
         cancellation_window_hours, scope, confirmed_at, listing_version, created_at, updated_at)
       VALUES ('booking-b', $1, 'request-b', 'agent-a', 'slot-a1', $2, $3, 'completed', $4, $5, 500000, 'NGN', 24, 'Check the generator', $4, 1, $4, $4)`,
      [TENANT, c.listing.id, b.participant.id, now, new Date(Date.parse(now) + 3600000).toISOString()],
    );
    // A's report on B's inspection: the renter's deliverable.
    await db.execute(
      `INSERT INTO homes_inspection_reports (id, tenant_id, request_id, booking_id, listing_id, agent_participant_id, status, summary, findings, checklist_json, submitted_at, created_at, updated_at)
       VALUES ('report-a', $1, 'request-b', 'booking-b', $2, $3, 'submitted', 'Roof sound; damp in the kitchen', $4, '{"roof":"ok"}', $5, $5, $5)`,
      [TENANT, c.listing.id, a.participant.id, `Lister asked me to call ${spaced}`, now],
    );
    // Staff and system safety records on A's listing.
    await db.execute("INSERT INTO homes_listing_risk_signals (id, tenant_id, listing_id, kind, severity, summary, review_note, evidence_json, evidence_hash, status, created_at, updated_at) VALUES ('risk-a', $1, $2, 'price_outlier', 'low', 'Rent far above the area median', $3, '{\"medianMinor\":100}', 'h', 'open', $4, $4)",
      [TENANT, a.listing.id, `Staff called ${spaced}`, now]);
    await db.execute("INSERT INTO homes_verification_reviews (id, tenant_id, listing_id, inspection_report_id, status, evidence_version, review_note, created_at, updated_at) VALUES ('verification-a', $1, $2, 'report-a', 'pending', 1, 'Photos match the inspection', $3, $3)",
      [TENANT, a.listing.id, now]);
    const report = (id: string, listingId: string, reporter: string, reason: string, details: string | null, outcome: string | null) => db.execute(
      `INSERT INTO homes_listing_reports (id, tenant_id, listing_id, reporter_participant_id, reason, details, status, source_event_id, outcome_reason, reviewed_by_user_id, reviewed_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $1, $8, $9, $10, $10, $10)`,
      [id, TENANT, listingId, reporter, reason, details, outcome ? "resolved" : "open", outcome, outcome ? staff.id : null, now]);
    await report("dispute-b", c.listing.id, b.participant.id, "inspection_dispute:agent no-show", `Agent A (${spaced}) never arrived and asked for cash`, "Refund approved");
    await report("report-on-a", a.listing.id, b.participant.id, "Deposit before viewing", `He said pay to ${spaced} first`, null);
    await report("report-by-a", c.listing.id, a.participant.id, "Photos are fake", null, "Dismissed after review");
    await report("report-control", b.listing.id, c.participant.id, "Wrong rent", `Lister ${spaced} is not on this listing`, "Corrected");
    // Closed without an outcome note: an open report would be held for staff (see the hold tests).
    await db.execute("UPDATE homes_listing_reports SET status = 'dismissed' WHERE id = 'report-on-a'");
    // Evidence on the dispute about A's inspection: reached only through the booking pair (S88C-4).
    await db.execute("INSERT INTO homes_listing_report_evidence (id, tenant_id, report_id, evidence_kind, note, created_at) VALUES ('evidence-b1', $1, 'dispute-b', 'screenshot', $2, $3), ('evidence-b2', $1, 'dispute-b', 'screenshot', 'Gate photo at 10am', $3)",
      [TENANT, `Chat: Agent ${spaced} asked for cash`, now]);
    // Audit copies written before staff audits held IDs only.
    await db.execute("INSERT INTO homes_access_products (id, tenant_id, code, version, duration_hours, benefits_json, status, created_at, updated_at) VALUES ('product-r5', $1, 'urgency', 1, 24, '{}', 'active', $2, $2)", [TENANT, now]);
    await db.execute(`INSERT INTO homes_access_grants (id, tenant_id, participant_id, product_id, product_version, benefits_json, source, status, review_digest, created_at, updated_at)
      VALUES ('grant-a', $1, $2, 'product-r5', 1, '{}', 'operations', 'revoked', 'digest', $3, $3)`, [TENANT, a.participant.id, now]);
    const audit = (entityType: string, entityId: string, after: unknown) => insertAuditLogAsync(db, { actor: { actorType: "admin", actorId: staff.id }, action: `${entityType}.r5`, entityType, entityId, before: { status: "open" }, after });
    for (const id of ["dispute-b", "report-on-a", "report-by-a", "report-control"]) await audit("homes_listing_report", id, { status: "resolved", outcomeReason: `confirmed on ${spaced}` });
    await audit("homes_access_grant", "grant-a", { status: "revoked", reason: `Agent A shared passes, ${spaced}` });
    // Cached results and staff metadata that name A only by one of its IDs, among many other IDs.
    const cache = (key: string, actor: string, result: unknown) => db.execute(
      "INSERT INTO homes_inspection_mutation_results (tenant_id, actor_id, operation, source_event_id, payload_hash, result_json, created_at) VALUES ($1, $2, 'r5', $3, 'digest', $4, $5)",
      [TENANT, actor, key, JSON.stringify(result), now]);
    await cache("cache-names-a", b.participant.id, { ids: [randomUUID(), a.participant.id, randomUUID()] });
    await cache("cache-control", b.participant.id, { ids: [randomUUID(), b.participant.id] });
    // Crafted spellings of one of A's IDs: capitals, glued after a UUID-shaped hex run, glued before hex (S725E-4, R6-3).
    await cache("cache-upper-a", b.participant.id, { ref: a.participant.id.toUpperCase() });
    await cache("cache-glued-a", b.participant.id, { ref: `aaaaaaaa-bbbb-cccc-dddd-eeee${a.participant.id}` });
    await cache("cache-glued-after-a", b.participant.id, { ref: `${a.participant.id}ab` });
    await cache("cache-near-a", b.participant.id, { ref: `${a.participant.id.slice(0, 8)}-0000-4000-8000-000000000000` });
    await cache("cache-near28-a", b.participant.id, { ref: `${a.participant.id.slice(0, 28)}${a.participant.id.endsWith("0") ? "11111111" : "00000000"}` });
    const staffEvent = (id: string, metadata: unknown) => db.execute(
      `INSERT INTO homes_staff_action_events (id, tenant_id, actor_user_id, actor_role, action_type, subject_type, subject_id, reason, outcome, source_event_id, trace_id, metadata_json, created_at)
       VALUES ($1, $2, $3, 'ops_admin', 'r5', 'homes_launch', $2, 'Reviewed', 'done', $1, $1, $4, $5)`, [id, TENANT, staff.id, JSON.stringify(metadata), now]);
    await staffEvent("staff-names-a", { listings: [c.listing.id, a.listing.id] });
    await staffEvent("staff-control-r5", { listings: [c.listing.id] });
    await staffEvent("staff-glued-a", { ref: `AAAAAAAA-BBBB-CCCC-DDDD-EEEE${a.listing.id.toUpperCase()}` });

    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: a.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-r5", traceId: "erase-r5",
      authority: await homesErasureAuthority(db, TENANT, a.participant.id) });

    const rows = async (sql: string) => await db.query(sql);
    // A's own request text goes; the agent's quote stays unless it names the number.
    assert.deepEqual(await rows("SELECT id, scope, note, quote_scope FROM homes_inspection_requests WHERE id IN ('request-a', 'request-a2', 'request-b') ORDER BY id"), [
      { id: "request-a", scope: "[erased]", note: "[erased]", quote_scope: "Two-hour walkthrough with photos" },
      { id: "request-a2", scope: "[erased]", note: "[erased]", quote_scope: "[erased]" },
      { id: "request-b", scope: "Check the generator and borehole", note: "Gate code 4471", quote_scope: "[erased]" },
    ]);
    // Another agent's offer on A's request: only the value naming the number.
    assert.deepEqual(await db.queryOne("SELECT includes, expense_description, refund_terms FROM homes_inspection_offers WHERE id = 'offer-c'"),
      { includes: "[erased]", expense_description: "Transport", refund_terms: "Full refund a day ahead" });
    assert.deepEqual(await db.queryOne("SELECT scope FROM homes_inspection_bookings WHERE id = 'booking-b'"), { scope: "Check the generator" });
    // A wrote this report as agent: its own text goes whole (security review 5, S725E-1).
    assert.deepEqual(await db.queryOne("SELECT summary, findings, checklist_json FROM homes_inspection_reports WHERE id = 'report-a'"),
      { summary: "[erased]", findings: "[erased]", checklist_json: PARTICIPANT_ERASURE_JSON_STUB });
    // Risk evidence copies A's listing labels, so it becomes the stub; the staff summary stays (R6-1)
    // and the staff note keeps its wording with the number cut out (88C).
    assert.deepEqual(await db.queryOne("SELECT summary, review_note, evidence_json FROM homes_listing_risk_signals WHERE id = 'risk-a'"),
      { summary: "Rent far above the area median", review_note: "Staff called [number removed]", evidence_json: PARTICIPANT_ERASURE_JSON_STUB });
    assert.deepEqual(await db.queryOne("SELECT review_note FROM homes_verification_reviews WHERE id = 'verification-a'"), { review_note: "Photos match the inspection" });
    assert.deepEqual(await rows("SELECT id, reason, details, outcome_reason FROM homes_listing_reports WHERE id IN ('dispute-b', 'report-on-a', 'report-by-a', 'report-control') ORDER BY id"), [
      // The dispute about A's inspection on C's listing is found through B's booking of agent A.
      { id: "dispute-b", reason: "inspection_dispute:agent no-show", details: "[erased]", outcome_reason: "Refund approved" },
      { id: "report-by-a", reason: "[erased]", details: null, outcome_reason: "Dismissed after review" },
      { id: "report-control", reason: "Wrong rent", details: `Lister ${spaced} is not on this listing`, outcome_reason: "Corrected" },
      { id: "report-on-a", reason: "Deposit before viewing", details: "[erased]", outcome_reason: null },
    ]);
    assert.deepEqual(await rows("SELECT id, note FROM homes_listing_report_evidence WHERE report_id = 'dispute-b' ORDER BY id"),
      [{ id: "evidence-b1", note: "[erased] #evidence-b1" }, { id: "evidence-b2", note: "Gate photo at 10am" }]);
    // Staff audit copies of reports by, on or about A, and of A's grants, keep their wording with
    // A's number cut out (88C); another report's stays.
    const cutOutcome = JSON.stringify({ status: "resolved", outcomeReason: "confirmed on [number removed]" });
    assert.deepEqual(Object.fromEntries((await db.query<{ entity_id: string; after_snapshot: string }>("SELECT entity_id, after_snapshot FROM audit_logs WHERE action LIKE '%.r5' ORDER BY entity_id"))
      .map((row) => [row.entity_id, row.after_snapshot])), {
      "dispute-b": cutOutcome, "grant-a": JSON.stringify({ status: "revoked", reason: "Agent A shared passes, [number removed]" }), "report-by-a": cutOutcome,
      "report-control": JSON.stringify({ status: "resolved", outcomeReason: `confirmed on ${spaced}` }), "report-on-a": cutOutcome,
    });
    // An ID of A found among other IDs selects the cached result or staff metadata; others stay.
    assert.deepEqual(Object.fromEntries((await db.query<{ source_event_id: string; result_json: string }>("SELECT source_event_id, result_json FROM homes_inspection_mutation_results WHERE operation = 'r5'"))
      .map((row) => [row.source_event_id, row.result_json === PARTICIPANT_ERASURE_JSON_STUB])),
      { "cache-names-a": true, "cache-control": false, "cache-upper-a": true, "cache-glued-a": true, "cache-glued-after-a": true, "cache-near-a": false, "cache-near28-a": false });
    assert.deepEqual(Object.fromEntries((await db.query<{ id: string; metadata_json: string }>("SELECT id, metadata_json FROM homes_staff_action_events WHERE action_type = 'r5'"))
      .map((row) => [row.id, row.metadata_json === PARTICIPANT_ERASURE_JSON_STUB])), { "staff-names-a": true, "staff-control-r5": false, "staff-glued-a": true });
    await assert.rejects(() => db.execute("UPDATE homes_inspection_offers SET refund_terms = '[erased]' WHERE id = 'offer-c'"), /immutable/);
  } finally { await db.close(); }
});

for (const path of ["homes-only", "canonical"] as const) {
  test(`a NUL stored in the owner's cost text or a notification never stops erasure, and new cost text cannot hold one [${path}]`, async () => {
    const runtime = await startRuntime();
    const { db } = runtime;
    try {
      const phone = path === "homes-only" ? "+2348000075111" : "+2348000075121";
      if (path === "canonical") await createUser(db, { phoneNumber: phone, name: "Canonical NUL owner", roles: ["buyer"] });
      const seeded = await seedWhatsAppHistory(db, phone, TENANT, `nul-${path}`);
      const { session } = await runtime.signIn(phone);
      assert.equal(session.participantId, seeded.participant.id);
      const now = new Date().toISOString();
      // JSON.stringify writes a NUL as the \u0000 escape, which PostgreSQL's jsonb refuses.
      const costs = JSON.stringify({ rent: "3500000", originalDescription: "Flat in Jabi\u0000 pasted from another app", charges: [] });
      assert.match(costs, /\\u0000/);
      await db.execute("UPDATE homes_listings SET rental_costs_json = $1 WHERE id = $2", [costs, seeded.listing.id]);
      await db.execute(`INSERT INTO homes_rental_cost_reviews (id, tenant_id, listing_id, owner_participant_id, listing_version, input_json, breakdown_json, previous_breakdown_json, digest, request_key, request_digest, created_at, expires_at)
        VALUES ('cost-review-nul', $1, $2, $3, 1, $4, $4, $4, 'd', 'cost-review-nul', 'rd', $5, $5)`, [TENANT, seeded.listing.id, seeded.participant.id, costs, now]);
      const notification = await enqueueOutboxCommand(db, {
        tenantId: TENANT, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
        aggregateType: "homes_listing", aggregateId: seeded.listing.id, payload: { kind: "rental_cost_change", listingId: seeded.listing.id, recipientParticipantId: seeded.participant.id, note: "Jabi\u0000" },
        idempotencyKey: `nul-notification-${path}`, orderingSequence: 0, provider: "meta",
      });
      // Notifications that name the participant only as one side of a match, and one about someone else.
      const sideNotification = (key: string, payload: Record<string, unknown>) => enqueueOutboxCommand(db, {
        tenantId: TENANT, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
        aggregateType: "homes_listing", aggregateId: seeded.listing.id, payload: { kind: "match_update", listingId: seeded.listing.id, ...payload },
        idempotencyKey: `${key}-${path}`, orderingSequence: 0, provider: "meta",
      });
      const asSeeker = await sideNotification("nul-seeker", { seekerParticipantId: seeded.participant.id, listerParticipantId: randomUUID() });
      const asLister = await sideNotification("nul-lister", { seekerParticipantId: randomUUID(), listerParticipantId: seeded.participant.id });
      const other = await sideNotification("nul-other", { seekerParticipantId: randomUUID(), listerParticipantId: randomUUID() });
      assert.equal(await db.queryOne("SELECT input_json::jsonb FROM homes_rental_cost_reviews WHERE id = 'cost-review-nul'").then(() => "parsed", () => "refused"), "refused", "the fixture is beyond jsonb");

      if (path === "homes-only") {
        await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: seeded.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-nul", traceId: "erase-nul",
          authority: await homesErasureAuthority(db, TENANT, seeded.participant.id) });
      } else {
        const admin = await createUser(db, { phoneNumber: "+2348099975121", name: "Privacy admin", roles: ["ops_admin"] });
        const opened = await createPrivacyDeletionRequest(db, { userId: session.userId!, phoneNumber: phone });
        const completed = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id, status: "completed",
          notes: "Execute canonical erasure.", executionEnabled: true, uploadStorage: memoryStorage() });
        assert.equal(completed.status, "completed");
      }

      assert.equal((await db.queryOne<{ erased: boolean }>("SELECT erased_at IS NOT NULL AS erased FROM homes_participants WHERE id = $1", [seeded.participant.id]))?.erased, true);
      assert.equal((await db.queryOne<{ value: string | null }>("SELECT rental_costs_json AS value FROM homes_listings WHERE id = $1", [seeded.listing.id]))?.value, null);
      assert.deepEqual(await db.queryOne("SELECT input_json, breakdown_json, previous_breakdown_json FROM homes_rental_cost_reviews WHERE id = 'cost-review-nul'"),
        { input_json: PARTICIPANT_ERASURE_JSON_STUB, breakdown_json: PARTICIPANT_ERASURE_JSON_STUB, previous_breakdown_json: PARTICIPANT_ERASURE_JSON_STUB });
      // The notification naming the participant is found by its text, without a cast, and cancelled.
      assert.deepEqual(await db.queryOne("SELECT status, canonical_payload_json FROM outbox_commands WHERE id = $1", [notification.command.id]), { status: "cancelled", canonical_payload_json: "{}" });
      assert.deepEqual(Object.fromEntries((await db.query<{ id: string; status: string }>("SELECT id, status FROM outbox_commands WHERE id = ANY($1::text[])", [[asSeeker.command.id, asLister.command.id, other.command.id]]))
        .map((row) => [row.id === asSeeker.command.id ? "seeker" : row.id === asLister.command.id ? "lister" : "other", row.status])), { seeker: "cancelled", lister: "cancelled", other: "pending" });
      // New cost text cannot carry a NUL at all.
      assert.throws(() => validateRentalCostDraft({ rent: "3500000", rentPeriod: "annual", rentPeriods: 1, charges: [], otherChargesConfirmed: true, originalDescription: "Flat\u0000" }), RentalCostError);
      assert.doesNotThrow(() => validateRentalCostDraft({ rent: "3500000", rentPeriod: "annual", rentPeriods: 1, charges: [], otherChargesConfirmed: true, originalDescription: "Flat \\u0000 typed out" }));
    } finally { await runtime.close(); }
  });
}

// Security review 4 (S725D-7): an inspection action whose actor was resolved before erasure.
test("an inspection action resolved before erasure writes nothing once the participant is erased", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const seeded = await seedWhatsAppHistory(db, "+2348000075131", TENANT, "stale-actor");
    const actor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: seeded.participant.id });
    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: seeded.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-stale", traceId: "erase-stale",
      authority: await homesErasureAuthority(db, TENANT, seeded.participant.id) });
    await assert.rejects(() => applyToInspect(db, actor, { displayName: "Late Applicant", experience: "Five years", sourceEventId: "late-apply" }), { name: "InspectionTrustError", code: "not_signed_in" });
    assert.deepEqual(await db.query("SELECT id FROM homes_inspection_applications WHERE participant_id = $1", [seeded.participant.id]), []);
    assert.deepEqual(await db.query("SELECT source_event_id FROM homes_inspection_mutation_results WHERE actor_id = $1", [seeded.participant.id]), []);
    // A live participant's action still goes through.
    const live = await seedWhatsAppHistory(db, "+2348000075132", TENANT, "live-actor");
    await applyToInspect(db, await resolveInspectionActor(db, { tenantId: TENANT, participantId: live.participant.id }), { displayName: "Live Applicant", experience: "Five years", sourceEventId: "live-apply" });
    assert.equal((await db.query("SELECT id FROM homes_inspection_applications WHERE participant_id = $1", [live.participant.id])).length, 1);
  } finally { await db.close(); }
});

// Security review 5 (S725E-1, probe p80): the report and evidence an agent wrote are its own words.
// When it erases they go whole, whatever spelling of its number, name, e-mail or address they hold.
for (const path of ["homes-only", "canonical"] as const) {
  test(`an erased agent's own report and evidence leave no copy of its name, contact details or number [${path}]`, async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: Date.parse(TRUST_NOW) });
    const db = openTestDatabase();
    await runMigrations(db);
    try {
      const phone = "+2348031230001";
      const [name, email, home] = ["Tunde Bakare", "tunde.bakare@example.com", "12 Admiralty Way"];
      const staffUser = await createUser(db, { phoneNumber: "+2348000001005", name: "Staff", roles: ["ops_admin"] });
      const staff: StaffActor = { userId: staffUser.id, phoneNumber: staffUser.phoneNumber, role: "ops_admin", sessionId: "ops-session", tenantId: TENANT };
      const staffConfirm = async (actionType: StaffActionType, subjectId: string, options: Record<string, string>, eventId: string) => {
        const staged = await stageStaffOperation(db, staff, { actionType, subjectId, options, reason: "Reviewed", now: TRUST_NOW, expiresAt: "2026-08-03T10:10:00.000Z" });
        await confirmStaffOperation(db, staff, { actionType, subjectId, token: staged.token, sourceEventId: eventId, traceId: eventId, now: TRUST_NOW });
      };
      const challenge = await createHomesMobileAuthChallenge(db, { tenantId: TENANT, phoneNumber: phone } as never);
      const signedIn = await verifyHomesMobileChallengeAndCreateSession(db, { tenantId: TENANT, challengeId: challenge.challengeId, code: (challenge as { code: string }).code, platform: "native" } as never);
      const a = (signedIn.session as { participantId: string }).participantId;
      const profile = { displayName: name, city: "Abuja", serviceArea: "Jabi", services: ["listing_inspection"], languages: ["English"], inspectionFeeMinorUnits: 10_000, feeCadence: "per_inspection",
        cancellationWindowHours: 24, cancellationFeeMinorUnits: 0, scopeSummary: "Walkthrough with photos", approvalReference: "ap-a", approvedAt: "2026-08-01T09:00:00.000Z",
        approvalExpiresAt: "2027-08-01T09:00:00.000Z", status: "active" };
      await staffConfirm("register_inspection_agent", a, { profile: JSON.stringify(profile), expectedVersion: "0" }, "register-a");
      const agent = (await db.queryOne<{ id: string; version: number }>("SELECT id, version FROM homes_inspection_agents WHERE participant_id = $1", [a]))!;
      await staffConfirm("publish_inspection_slots", agent.id, { slots: JSON.stringify([{ startsAt: "2026-08-10T09:00:00.000Z", endsAt: "2026-08-10T10:00:00.000Z" }]), expectedVersion: String(agent.version) }, "slots-a");
      const slot = (await db.queryOne<{ id: string }>("SELECT id FROM homes_inspection_agent_slots WHERE agent_id = $1", [agent.id]))!;
      const listing = await seedTrustListing(db, "+2348000001002", "Jabi, Abuja near FMC");
      const b = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000001003", now: TRUST_NOW });
      const renter = await resolveInspectionActor(db, { tenantId: TENANT, participantId: b.id });
      const request = await requestInspection(db, renter, { listingId: listing.id, agentId: agent.id, scope: "Check water pressure", note: "Gate code 4471", traceId: "t", now: TRUST_NOW, sourceEventId: "b-request" });
      const { booking } = await confirmInspectionBooking(db, renter, { requestId: request.id, slotId: slot.id, expectedQuoteVersion: request.quote!.quoteVersion, sourceEventId: "b-book", traceId: "t", now: TRUST_NOW });
      const at = "2026-08-10T09:30:00.000Z";
      context.mock.timers.setTime(Date.parse(at));
      const asAgent = await resolveInspectionActor(db, { tenantId: TENANT, participantId: a });
      await submitInspectionEvidence(db, asAgent, { bookingId: booking.id, kind: "note", notes: "Call me on 0803 123 0001", sourceEventId: "a-evidence-1", traceId: "t", now: at });
      await submitInspectionEvidence(db, asAgent, { bookingId: booking.id, kind: "note", sourceEventId: "a-evidence-2", traceId: "t", now: at,
        notes: `Inspector ${name}, ${email}, home ${home}; zero eight zero three one two three zero zero zero one; 0803\u00b7123\u00b70001; 0803 -  123 -  0001` });
      await submitInspectionEvidence(db, asAgent, { bookingId: booking.id, kind: "checklist", checklist: { inspector: name, contact: "0803~123~0001", home }, sourceEventId: "a-evidence-3", traceId: "t", now: at });
      await submitInspectionReport(db, asAgent, { bookingId: booking.id, summary: `Report by ${name} (${email})`, findings: `Damp kitchen; I live at ${home}`,
        checklist: { signedBy: name, phone: "0803#123#0001" }, sourceEventId: "a-report", traceId: "t", now: at });
      context.mock.timers.setTime(Date.parse("2026-08-11T09:30:00.000Z"));

      if (path === "homes-only") {
        await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: a, actorId: `participant:${a}`, sourceEventId: "erase-agent", traceId: "erase-agent", authority: await homesErasureAuthority(db, TENANT, a) });
      } else {
        const userId = (await db.queryOne<{ user_id: string }>("SELECT user_id FROM homes_participants WHERE id = $1", [a]))!.user_id;
        const admin = await createUser(db, { phoneNumber: "+2348099900077", name: "Privacy admin", roles: ["ops_admin"] });
        const opened = await createPrivacyDeletionRequest(db, { userId, phoneNumber: phone });
        const reviewed = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id, status: "completed", notes: "Verified", executionEnabled: true, uploadStorage: trustStorage });
        assert.equal(reviewed.status, "completed");
      }

      assert.deepEqual(await db.queryOne("SELECT summary, findings, checklist_json FROM homes_inspection_reports WHERE booking_id = $1", [booking.id]),
        { summary: "[erased]", findings: "[erased]", checklist_json: PARTICIPANT_ERASURE_JSON_STUB });
      const evidence = await db.query<{ notes: string | null; checklist_json: string | null }>("SELECT notes, checklist_json FROM homes_inspection_evidence WHERE booking_id = $1 ORDER BY source_event_id", [booking.id]);
      assert.equal(evidence.length, 3);
      for (const row of evidence) {
        assert.ok(row.notes === null || row.notes === "[erased]", `evidence note kept: ${row.notes}`);
        assert.ok(row.checklist_json === null || row.checklist_json === PARTICIPANT_ERASURE_JSON_STUB, `evidence checklist kept: ${row.checklist_json}`);
      }
      // The renter's own words stay, and so do the agreed terms (the agent's quote) in the renter's records.
      assert.deepEqual(await db.queryOne("SELECT scope, note, quote_scope FROM homes_inspection_requests WHERE id = $1", [request.id]),
        { scope: "Check water pressure", note: "Gate code 4471", quote_scope: "Walkthrough with photos" });
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_inspection_bookings WHERE id = $1", [booking.id]))?.status, "completed");

      const d = phone.slice(-10);
      const sha = (value: string) => createHash("sha256").update(value).digest("hex");
      const needles: Record<string, string> = {
        digits: d, intl: phone, spaced: `0${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}`, middot: "0803\u00b7123\u00b70001", tilde: "0803~123~0001", hash_sep: "0803#123#0001",
        words: "zero eight zero three", four_separators: "0803 -  123 -  0001", sha: sha(phone), sha_tenant: sha(`${TENANT}:${phone}`), md5: createHash("md5").update(phone).digest("hex"),
        name, email, home,
      };
      const tables = await db.query<{ name: string }>("SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r', 'p') ORDER BY relname");
      const residue: Record<string, string[]> = {};
      for (const [label, needle] of Object.entries(needles)) for (const table of tables) {
        const found = await db.queryOne<{ count: string }>(`SELECT COUNT(*) AS count FROM "${table.name}" x WHERE strpos(x::text, $1) > 0`, [needle]);
        if (Number(found?.count)) (residue[label] ??= []).push(`${table.name}(${found?.count})`);
      }
      // Homes-only erasure keeps the shared canonical user row by design (the account is not erased).
      assert.deepEqual(residue, path === "homes-only" ? { digits: ["users(1)"], intl: ["users(1)"] } : {});
    } finally { await db.close(); }
  });
}

// Security review 5 (S725E-2, probe p84): a listing report or a push registration whose session was
// resolved before erasure writes nothing once the participant is erased.
test("a listing report or a push registration resolved before erasure writes nothing once the participant is erased", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const stale = await seedWhatsAppHistory(db, "+2348000075133", TENANT, "stale-writes");
    const other = await seedWhatsAppHistory(db, "+2348000075134", TENANT, "stale-writes-lister");
    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: stale.participant.id, actorId: "privacy-fulfilment", sourceEventId: "erase-stale-writes", traceId: "erase-stale-writes",
      authority: await homesErasureAuthority(db, TENANT, stale.participant.id) });
    const report = (participantId: string, key: string) => reportHomesListing(db, { tenantId: TENANT, listingId: other.listing.id, reporterParticipantId: participantId, reason: "Scam", details: "Call 0800 007 5133", sourceEventId: key });
    const device = (participantId: string, token: string) => registerHomesDeviceToken(db, { tenantId: TENANT, participantId, platform: "ios", pushToken: token });
    await assert.rejects(() => report(stale.participant.id, "late-report"), /Sign in/);
    await assert.rejects(() => device(stale.participant.id, "ExponentPushToken[late-after-erasure]"), /Sign in/);
    assert.deepEqual(await db.query("SELECT id FROM homes_listing_reports WHERE reporter_participant_id = $1", [stale.participant.id]), []);
    assert.deepEqual(await db.query("SELECT id FROM homes_mobile_device_tokens WHERE participant_id = $1", [stale.participant.id]), []);
    // A live participant still reports and registers.
    const live = await seedWhatsAppHistory(db, "+2348000075135", TENANT, "live-writes");
    assert.equal((await report(live.participant.id, "live-report")).status, "open");
    assert.equal((await device(live.participant.id, "ExponentPushToken[live-device]")).token.status, "active");
  } finally { await db.close(); }
});

// ENG-PLAN-0088 88C, decision 1: a safety report still open when the request was made is held for
// staff (at most 90 days); everything else of the erasure happens at once.
async function seedSafetyReport(db: AppDatabase, input: { id: string; tenantId?: string; listingId: string; reporterId: string; status: string; createdAt: string; details: string; staffNote?: string; staffId?: string }) {
  const tenantId = input.tenantId ?? TENANT;
  await db.execute(
    `INSERT INTO homes_listing_reports (id, tenant_id, listing_id, reporter_participant_id, reason, details, status, source_event_id, created_at, updated_at,
       escalation_reason, escalated_by_user_id, escalated_at)
     VALUES ($1, $2, $3, $4, 'Asked for a deposit before viewing', $5, $6, $1, $7, $7, $8, $9, $10)`,
    [input.id, tenantId, input.listingId, input.reporterId, input.details, input.status, input.createdAt, input.staffNote ?? null, input.staffNote ? input.staffId : null, input.staffNote ? input.createdAt : null],
  );
  await db.execute("INSERT INTO homes_listing_report_evidence (id, tenant_id, report_id, evidence_kind, note, created_at) VALUES ($1, $2, $3, 'screenshot', $4, $5)",
    [`${input.id}-evidence`, tenantId, input.id, `Screenshot of the chat: ${input.details}`, input.createdAt]);
}

// The listing's own text is not among them: counterparties read it, so erasure replaces it at once
// and the hold keeps a staff-only copy (held_listing_text). Nor is staff text (registry staffText):
// it loses only the number, at once, even in held rows (S88C2-1).
const STAFF_TEXT_OF: Record<string, readonly string[]> = Object.fromEntries(HOMES_PARTICIPANT_ERASURE_CLASSIFICATION.map((entry) => [entry.table, entry.participantErasure.staffText ?? []]));
const withoutStaffText = (table: string, row: Record<string, unknown> | undefined) => row && Object.fromEntries(Object.entries(row).filter(([column]) => !STAFF_TEXT_OF[table]!.includes(column)));
async function heldRows(db: AppDatabase, reportId: string, listingId: string) {
  return {
    report: withoutStaffText("homes_listing_reports", await db.queryOne<Record<string, unknown>>("SELECT * FROM homes_listing_reports WHERE id = $1", [reportId])),
    evidence: await db.query("SELECT * FROM homes_listing_report_evidence WHERE report_id = $1 ORDER BY id", [reportId]),
    risk: (await db.query<Record<string, unknown>>("SELECT * FROM homes_listing_risk_signals WHERE listing_id = $1 ORDER BY id", [listingId])).map((row) => withoutStaffText("homes_listing_risk_signals", row)),
    verification: (await db.query<Record<string, unknown>>("SELECT * FROM homes_verification_reviews WHERE listing_id = $1 ORDER BY id", [listingId])).map((row) => withoutStaffText("homes_verification_reviews", row)),
    audit: await db.query("SELECT * FROM audit_logs WHERE (entity_type = 'homes_listing_report' AND entity_id = $1) OR (entity_type = 'homes_listing' AND entity_id = $2) ORDER BY id", [reportId, listingId]),
  };
}

test("an open safety report on the lister's listing is held at erasure and released, erased as usual, when staff close it", async () => {
  const runtime = await startRuntime();
  const { db } = runtime;
  try {
    const phone = "+2348000076001";
    const spaced = spacedNumber(phone);
    const lister = await seedWhatsAppHistory(db, phone, TENANT, "hold-lister");
    const reporter = await seedWhatsAppHistory(db, "+2348000076002", TENANT, "hold-reporter");
    const control = await seedWhatsAppHistory(db, phone, OTHER_TENANT, "hold-control");
    const staffUser = await createUser(db, { phoneNumber: "+2348099976001", name: "Safety staff", roles: ["ops_admin"] });
    const staff: StaffActor = { userId: staffUser.id, phoneNumber: staffUser.phoneNumber, role: "ops_admin", sessionId: "ops-hold", tenantId: TENANT };
    const listingId = lister.listing.id;
    const before = new Date(Date.now() - 60_000).toISOString();
    await db.execute("UPDATE homes_listings SET apartment_type = 'Two bedroom flat', area_label = $1 WHERE id = $2", [`Jabi, call ${spaced}`, listingId]);
    await db.execute("INSERT INTO homes_listing_fees (id, tenant_id, listing_id, owner_participant_id, label, amount_minor_units, currency, cadence, source_event_id, created_at, updated_at) VALUES ('hold-fee', $1, $2, $3, $4, 1000, 'NGN', 'one_time', 'hold-fee', $5, $5)",
      [TENANT, listingId, lister.participant.id, `Agency fee, pay ${spaced}`, before]);
    await db.execute("INSERT INTO homes_listing_risk_signals (id, tenant_id, listing_id, kind, severity, summary, review_note, evidence_json, evidence_hash, status, created_at, updated_at) VALUES ('hold-risk', $1, $2, 'report_cluster', 'high', $3, $4, '{\"reports\":2}', 'h', 'open', $5, $5)",
      [TENANT, listingId, `Two reports name ${spaced}`, `Staff called ${spaced}, no answer`, before]);
    await db.execute("INSERT INTO homes_verification_reviews (id, tenant_id, listing_id, status, evidence_version, review_note, created_at, updated_at) VALUES ('hold-verification', $1, $2, 'pending', 1, $3, $4, $4)",
      [TENANT, listingId, `Lister on ${spaced} sent new photos`, before]);
    // Open, created before the request: held. Closed, or filed after the request: not held.
    await seedSafetyReport(db, { id: "report-open", listingId, reporterId: reporter.participant.id, status: "reviewing", createdAt: before,
      details: `He said pay to ${spaced} first`, staffNote: `Lister ${spaced} must answer before we decide`, staffId: staffUser.id });
    await seedSafetyReport(db, { id: "report-closed", listingId, reporterId: reporter.participant.id, status: "resolved", createdAt: before, details: `Deposit to ${spaced}` });
    await db.execute("UPDATE homes_listing_reports SET outcome_reason = $1, reviewed_by_user_id = $2, reviewed_at = $3 WHERE id = 'report-closed'",
      [`confirmed with lister on ${spaced}, another buyer 0805 999 8888 complained`, staffUser.id, before]);
    // The same number in another tenant, with an open report naming it: never touched.
    await seedSafetyReport(db, { id: "report-other-tenant", tenantId: OTHER_TENANT, listingId: control.listing.id, reporterId: control.participant.id, status: "open", createdAt: before, details: `Call ${spaced}` });
    const controlReport = await db.queryOne("SELECT * FROM homes_listing_reports WHERE id = 'report-other-tenant'");
    for (const [entityType, entityId] of [["homes_listing_report", "report-open"], ["homes_listing", listingId], ["homes_listing_report", "report-closed"]]) {
      await insertAuditLogAsync(db, { actor: { actorType: "admin", actorId: staffUser.id }, action: `${entityType}.hold-fixture`, entityType, entityId,
        before: { status: "open" }, after: { status: "reviewing", note: `Called ${spaced}` } });
    }

    const { token } = await runtime.signIn(phone);
    const opened = await runtime.request("privacy/requests", token, { requestType: "homes_information_deletion", sourceEventId: "hold-erase" });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    // Filed after the request was made: not held.
    await seedSafetyReport(db, { id: "report-late", listingId, reporterId: reporter.participant.id, status: "open", createdAt: new Date(Date.now() + 1000).toISOString(), details: `Late: ${spaced}` });
    const held = await heldRows(db, "report-open", listingId);
    const confirmed = await runtime.request(`privacy/requests/${opened.body.request.id}/confirm`, token, { confirmationEventId: "hold-erase-confirm" });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const erasedAt = Date.now();

    // H1: access, phone and listing go at once; the held report, evidence, risk signal,
    // verification review and audit copies are byte-identical apart from staff text.
    assert.equal((await runtime.request("me", token)).status, 401);
    assert.deepEqual(await db.queryOne("SELECT canonical_phone, user_id FROM homes_participants WHERE id = $1", [lister.participant.id]),
      { canonical_phone: `deleted:participant:${lister.participant.id}`, user_id: null });
    assert.deepEqual(await db.queryOne("SELECT status, latitude, longitude FROM homes_listings WHERE id = $1", [listingId]), { status: "withdrawn", latitude: null, longitude: null });
    assert.equal((await db.queryOne<{ label: string }>("SELECT label FROM homes_listing_fees WHERE id = 'hold-fee'"))?.label, "[erased] #hold-fee");
    assert.deepEqual(await heldRows(db, "report-open", listingId), held);
    // S88C2-1: staff text in the held rows loses only the number at once, as in rows not held.
    assert.equal((await db.queryOne<{ reason: string }>("SELECT escalation_reason AS reason FROM homes_listing_reports WHERE id = 'report-open'"))?.reason, "Lister [number removed] must answer before we decide");
    assert.deepEqual(await db.queryOne("SELECT summary, review_note FROM homes_listing_risk_signals WHERE id = 'hold-risk'"), { summary: "Two reports name [number removed]", review_note: "Staff called [number removed], no answer" });
    assert.equal((await db.queryOne<{ note: string }>("SELECT review_note AS note FROM homes_verification_reviews WHERE id = 'hold-verification'"))?.note, "Lister on [number removed] sent new photos");
    const holds = await db.query<{ report_id: string; listing_id: string; retained_phone: string; held_listing_text: string; status: string; authority_ref: string; expires_at: string }>(
      "SELECT report_id, listing_id, retained_phone, held_listing_text, status, authority_ref, expires_at FROM homes_privacy_erasure_holds");
    assert.equal(holds.length, 1);
    assert.deepEqual({ ...holds[0], expires_at: undefined, held_listing_text: undefined }, { report_id: "report-open", listing_id: listingId, retained_phone: phone, status: "active",
      authority_ref: `homes:${opened.body.request.id}`, expires_at: undefined, held_listing_text: undefined });
    // S88C-5: the listing's own text goes at once, as for any erased listing, so no seeker or agent
    // sees it during the hold; staff see the copy the hold keeps.
    assert.deepEqual(await db.queryOne("SELECT apartment_type, area_label FROM homes_listings WHERE id = $1", [listingId]), { apartment_type: "[erased]", area_label: "[erased]" });
    assert.deepEqual(JSON.parse(holds[0]!.held_listing_text), { apartment_type: "Two bedroom flat", area_label: `Jabi, call ${spaced}` });
    const staffView = async () => (await listAbuseReports(db, staff, { listingId })).find((report) => report.id === "report-open")!;
    assert.deepEqual({ type: (await staffView()).listingApartmentType, area: (await staffView()).listingAreaLabel }, { type: "Two bedroom flat", area: `Jabi, call ${spaced}` });
    const expiry = Date.parse(holds[0]!.expires_at) - erasedAt;
    assert.ok(Math.abs(expiry - 90 * 86_400_000) < 120_000, `expires 90 days after erasure (${expiry})`);
    assert.ok((confirmed.body.request.retainedRecords as string[]).includes(HOMES_ERASURE_HOLD_RETAINED_RECORD));
    assert.doesNotMatch(JSON.stringify(confirmed.body), /8000076001|homes_privacy_erasure_holds|report-open/);
    // H4: the closed and the late reports are erased now; staff text loses only the number (S1).
    assert.deepEqual(await db.query("SELECT id, details, outcome_reason FROM homes_listing_reports WHERE id IN ('report-closed', 'report-late') ORDER BY id"), [
      { id: "report-closed", details: "[erased]", outcome_reason: "confirmed with lister on [number removed], another buyer 0805 999 8888 complained" },
      { id: "report-late", details: "[erased]", outcome_reason: null },
    ]);
    assert.equal((await db.queryOne<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE entity_id = 'report-closed'"))?.after_snapshot,
      JSON.stringify({ status: "reviewing", note: "Called [number removed]" }));
    assert.deepEqual(await db.queryOne("SELECT * FROM homes_listing_reports WHERE id = 'report-other-tenant'"), controlReport);
    // A retry creates no second hold and reports the one there is.
    const authority = await homesErasureAuthority(db, TENANT, lister.participant.id);
    assert.deepEqual(await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: lister.participant.id, actorId: "privacy-fulfilment", sourceEventId: "again", traceId: "again", authority }),
      { searchesDeleted: 0, listingsWithdrawn: 0, alertsSuppressed: 0, holds: 1, alreadyErased: true });
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_privacy_erasure_holds"))?.count), 1);
    await assert.rejects(() => db.execute("UPDATE homes_privacy_erasure_holds SET report_id = 'report-closed'"), /cannot change what it holds/);
    await assert.rejects(() => db.execute("UPDATE homes_privacy_erasure_holds SET retained_phone = '+2348000076099'"), /can only be cleared/);
    await assert.rejects(() => db.execute("UPDATE homes_privacy_erasure_holds SET held_listing_text = '{}'"), /can only be cleared/);
    // R88C-4: an active hold cannot be deleted, or what it holds would never be erased.
    await assert.rejects(() => db.execute("DELETE FROM homes_privacy_erasure_holds"), /active Homes erasure hold cannot be deleted/);

    // H2: staff close the report; the hold is released in that transaction and the held rows are
    // erased exactly as an unheld erasure would have.
    await stageAndConfirmStaff(db, staff, "resolve_abuse_report", "report-open", `Lister ${spaced} removed the listing`, { outcome: "resolved" });
    assert.deepEqual(await db.queryOne("SELECT status, retained_phone, held_listing_text, release_reason FROM homes_privacy_erasure_holds"), { status: "released", retained_phone: null, held_listing_text: null, release_reason: "report_closed" });
    assert.deepEqual({ type: (await staffView()).listingApartmentType, area: (await staffView()).listingAreaLabel }, { type: "[erased]", area: "[erased]" });
    assert.deepEqual(await db.queryOne("SELECT status, details, escalation_reason, outcome_reason FROM homes_listing_reports WHERE id = 'report-open'"), {
      status: "resolved", details: "[erased]", escalation_reason: "Lister [number removed] must answer before we decide", outcome_reason: "Lister [number removed] removed the listing",
    });
    assert.deepEqual(await db.query("SELECT note FROM homes_listing_report_evidence WHERE report_id = 'report-open'"), [{ note: "[erased] #report-open-evidence" }]);
    assert.deepEqual(await db.queryOne("SELECT apartment_type, area_label FROM homes_listings WHERE id = $1", [listingId]), { apartment_type: "[erased]", area_label: "[erased]" });
    assert.deepEqual(await db.queryOne("SELECT summary, review_note, evidence_json FROM homes_listing_risk_signals WHERE id = 'hold-risk'"),
      { summary: "Two reports name [number removed]", review_note: "Staff called [number removed], no answer", evidence_json: PARTICIPANT_ERASURE_JSON_STUB });
    assert.equal((await db.queryOne<{ note: string }>("SELECT review_note AS note FROM homes_verification_reviews WHERE id = 'hold-verification'"))?.note, "Lister on [number removed] sent new photos");
    assert.deepEqual(Object.fromEntries((await db.query<{ entity_id: string; after_snapshot: string }>("SELECT entity_id, after_snapshot FROM audit_logs WHERE action LIKE '%.hold-fixture'")).map((row) => [row.entity_id, row.after_snapshot])), {
      "report-open": JSON.stringify({ status: "reviewing", note: "Called [number removed]" }), [listingId]: PARTICIPANT_ERASURE_JSON_STUB, "report-closed": JSON.stringify({ status: "reviewing", note: "Called [number removed]" }),
    });
    const releaseAudit = await db.query<{ before_snapshot: string; after_snapshot: string }>("SELECT before_snapshot, after_snapshot FROM audit_logs WHERE action = 'homes.privacy_hold_released'");
    assert.equal(releaseAudit.length, 1);
    assert.doesNotMatch(JSON.stringify(releaseAudit), /8000076001|007 6001|Lister|Staff called/);
    assert.equal(JSON.parse(releaseAudit[0]!.after_snapshot).reason, "report_closed");
    // Releasing again, by staff or by the sweep, is a no-op.
    const hold = (await db.queryOne<{ id: string }>("SELECT id FROM homes_privacy_erasure_holds"))!;
    assert.equal(await releaseHomesErasureHold(db, { tenantId: TENANT, holdId: hold.id, reason: "expired" }), false);
    await assert.rejects(() => db.execute("UPDATE homes_privacy_erasure_holds SET release_reason = 'expired'"), /released Homes erasure hold cannot change/);
    // R88C-5: the released row (IDs only) is purged a day after its expiry, as declared.
    assert.deepEqual(await releaseExpiredHomesErasureHolds(db, new Date(Date.now() + 100 * 86_400_000).toISOString()), { released: 0, purged: 1, failed: [], overdue: { count: 0, holdIds: [] } });
    assert.deepEqual(await db.query("SELECT id FROM homes_privacy_erasure_holds"), []);
    assert.deepEqual(await db.queryOne("SELECT * FROM homes_listing_reports WHERE id = 'report-other-tenant'"), controlReport);
    // The decision's own staff history, written after release, has the number cut out too.
    assert.equal((await db.queryOne<{ reason: string }>("SELECT reason FROM homes_staff_action_events WHERE action_type = 'resolve_abuse_report' AND subject_id = 'report-open'"))?.reason, "Lister [number removed] removed the listing");
    // Outside the control tenant only the canonical account, kept by Homes-only erasure, still holds the number.
    assert.deepEqual(await rowsContaining(db, phone.slice(-10), OTHER_TENANT), { users: 1 });
    assert.deepEqual(await rowsContaining(db, spaced, OTHER_TENANT), {});
  } finally { await runtime.close(); }
});

test("a reporter's open report is held until it expires, its evidence kept; canonical erasure holds too", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000076011";
    const spaced = spacedNumber(phone);
    const reporter = await seedWhatsAppHistory(db, phone, TENANT, "hold-r");
    const lister = await seedWhatsAppHistory(db, "+2348000076012", TENANT, "hold-r-lister");
    const before = new Date(Date.now() - 60_000).toISOString();
    await seedSafetyReport(db, { id: "report-by-reporter", listingId: lister.listing.id, reporterId: reporter.participant.id, status: "open", createdAt: before, details: `Reach me on ${spaced}` });
    await seedSafetyReport(db, { id: "report-dismissed", listingId: lister.listing.id, reporterId: reporter.participant.id, status: "dismissed", createdAt: before, details: `Old: ${spaced}` });
    const held = await heldRows(db, "report-by-reporter", lister.listing.id);
    const listingText = await db.queryOne("SELECT apartment_type, area_label FROM homes_listings WHERE id = $1", [lister.listing.id]);
    const authority = await homesErasureAuthority(db, TENANT, reporter.participant.id);
    const result = await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: reporter.participant.id, actorId: "privacy-fulfilment", sourceEventId: "hold-r", traceId: "hold-r", authority });
    assert.equal(result.holds, 1);
    // The reporter's details=NULL step waits for the hold; the dismissed report's runs now.
    assert.deepEqual(await heldRows(db, "report-by-reporter", lister.listing.id), held);
    assert.deepEqual(await db.queryOne("SELECT reason, details FROM homes_listing_reports WHERE id = 'report-dismissed'"), { reason: "[erased]", details: null });
    const hold = (await db.queryOne<{ id: string; expires_at: string; held_listing_text: string | null }>("SELECT id, expires_at, held_listing_text FROM homes_privacy_erasure_holds WHERE report_id = 'report-by-reporter'"))!;
    // The reporter never listed the reported listing: the hold keeps no copy of its text.
    assert.equal(hold.held_listing_text, null);

    // H3: the sweep leaves it before expiry and releases it once expiry has passed.
    assert.deepEqual(await releaseExpiredHomesErasureHolds(db, new Date(Date.parse(hold.expires_at) - 1000).toISOString()), { released: 0, purged: 0, failed: [], overdue: { count: 0, holdIds: [] } });
    assert.deepEqual(await heldRows(db, "report-by-reporter", lister.listing.id), held);
    // S88C-2 / S88C2-1: staff escalate the held report, naming the reporter's number. Append-only
    // staff history and the report's own follow-up (read by the renter and agent) get the cut reason.
    const staffUser = await createUser(db, { phoneNumber: "+2348099976011", name: "Safety staff", roles: ["ops_admin"] });
    const staff: StaffActor = { userId: staffUser.id, phoneNumber: staffUser.phoneNumber, role: "ops_admin", sessionId: "ops-hold-r", tenantId: TENANT };
    await stageAndConfirmStaff(db, staff, "resolve_abuse_report", "report-by-reporter", `Reporter on ${spaced} asked for a call back`, { outcome: "escalated" });
    assert.equal((await db.queryOne<{ reason: string }>("SELECT reason FROM homes_staff_action_events WHERE action_type = 'resolve_abuse_report' AND subject_id = 'report-by-reporter'"))?.reason, "Reporter on [number removed] asked for a call back");
    assert.equal((await db.queryOne<{ escalation_reason: string }>("SELECT escalation_reason FROM homes_listing_reports WHERE id = 'report-by-reporter'"))?.escalation_reason, "Reporter on [number removed] asked for a call back");
    assert.deepEqual((await db.query<{ id: string }>("SELECT id FROM homes_listing_report_evidence WHERE report_id = 'report-by-reporter'")).length, 1);
    assert.deepEqual(await releaseExpiredHomesErasureHolds(db, hold.expires_at), { released: 1, purged: 0, failed: [], overdue: { count: 0, holdIds: [] } });
    assert.deepEqual(await db.queryOne("SELECT status, retained_phone, release_reason FROM homes_privacy_erasure_holds WHERE id = $1", [hold.id]), { status: "released", retained_phone: null, release_reason: "expired" });
    assert.deepEqual(await db.queryOne("SELECT status, reason, details, escalation_reason FROM homes_listing_reports WHERE id = 'report-by-reporter'"),
      { status: "reviewing", reason: "[erased]", details: null, escalation_reason: "Reporter on [number removed] asked for a call back" });
    // A Homes request also deletes the reporter's evidence, now that it is no longer held.
    assert.deepEqual(await db.query("SELECT id FROM homes_listing_report_evidence WHERE report_id = 'report-by-reporter'"), []);
    // The lister's listing was never the reporter's to erase.
    assert.deepEqual(await db.queryOne("SELECT apartment_type, area_label FROM homes_listings WHERE id = $1", [lister.listing.id]), listingText);

    // Canonical account erasure holds the same way, and records it on the request's history.
    const canonicalPhone = "+2348000076021";
    const user = await createUser(db, { phoneNumber: canonicalPhone, name: "Canonical reporter", roles: ["buyer"] });
    const linked = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: canonicalPhone });
    await db.execute("UPDATE homes_participants SET user_id = $1 WHERE id = $2", [user.id, linked.id]);
    await seedSafetyReport(db, { id: "report-canonical", listingId: lister.listing.id, reporterId: linked.id, status: "open", createdAt: before, details: `Call ${spacedNumber(canonicalPhone)}` });
    const admin = await createUser(db, { phoneNumber: "+2348099976021", name: "Privacy admin", roles: ["ops_admin"] });
    // R88C-3: the canonical step's own audit sweep (the literal +234 number) leaves the held
    // report's audit copy for staff, cuts only the number from a staff copy about another report,
    // and still empties any other snapshot naming the number.
    await db.execute(`INSERT INTO audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at) VALUES
        ('audit-c-held', 'admin', $1, 'report.c', 'homes_listing_report', 'report-canonical', '{"status":"open"}', $2, NULL, $5),
        ('audit-c-staff', 'admin', $1, 'report.c', 'homes_listing_report', 'report-dismissed', '{"status":"open"}', $3, NULL, $5),
        ('audit-c-other', 'admin', $1, 'report.c', 'commerce_order', 'order-c', NULL, $4, NULL, $5)`,
      [admin.id, JSON.stringify({ note: `Called ${canonicalPhone}` }), JSON.stringify({ note: `Spoke to ${canonicalPhone} about it` }), JSON.stringify({ phone: canonicalPhone }), before]);
    const heldAudit = await db.queryOne("SELECT * FROM audit_logs WHERE id = 'audit-c-held'");
    const opened = await createPrivacyDeletionRequest(db, { userId: user.id, phoneNumber: canonicalPhone });
    const completed = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id, status: "completed",
      notes: "Execute canonical erasure.", executionEnabled: true, uploadStorage: memoryStorage() });
    assert.equal(completed.status, "completed");
    assert.deepEqual(await db.queryOne("SELECT report_id, status, authority_ref FROM homes_privacy_erasure_holds WHERE participant_id = $1", [linked.id]),
      { report_id: "report-canonical", status: "active", authority_ref: `canonical:${opened.request.id}` });
    assert.equal((await db.queryOne<{ details: string }>("SELECT details FROM homes_listing_reports WHERE id = 'report-canonical'"))?.details, `Call ${spacedNumber(canonicalPhone)}`);
    const lifecycle = await db.queryOne<{ metadata_json: string }>("SELECT metadata_json FROM platform_lifecycle_events WHERE code = 'privacy.fulfilment.homes_safety_report_held' AND source_id = $1", [opened.request.id]);
    assert.deepEqual(JSON.parse(lifecycle!.metadata_json), { holds: 1, maxDays: 90 });
    assert.deepEqual(await db.queryOne("SELECT * FROM audit_logs WHERE id = 'audit-c-held'"), heldAudit);
    assert.deepEqual(Object.fromEntries((await db.query<{ id: string; after_snapshot: string }>("SELECT id, after_snapshot FROM audit_logs WHERE id IN ('audit-c-staff', 'audit-c-other')")).map((row) => [row.id, row.after_snapshot])),
      { "audit-c-staff": JSON.stringify({ note: "Spoke to [number removed] about it" }), "audit-c-other": "{}" });
    // Release erases the held copy as Homes erasure would have: only the number goes.
    const canonicalHold = (await db.queryOne<{ id: string }>("SELECT id FROM homes_privacy_erasure_holds WHERE participant_id = $1", [linked.id]))!;
    assert.equal(await releaseHomesErasureHold(db, { tenantId: TENANT, holdId: canonicalHold.id, reason: "expired" }), true);
    assert.equal((await db.queryOne<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE id = 'audit-c-held'"))?.after_snapshot, JSON.stringify({ note: "Called [number removed]" }));
  } finally { await db.close(); }
});

// R88C2-1 / S88C2-2 / S88C2-3 / R88C2-2: staff text typed during a hold never keeps the held number,
// on the staged path the staff app uses, under any subject type, or in the reporter's own view.
/** The value with its ASCII digits written in another digit script (0xff10 fullwidth, 0x660 Arabic-Indic, 0x6f0 Persian). */
const inScript = (value: string, zero: number) => [...value].map((char) => /[0-9]/.test(char) ? String.fromCodePoint(zero + Number(char)) : char).join("");

/** Stages a staff action and confirms it, as the staff app does; returns the staged confirmation. */
async function stageAndConfirmStaff(db: AppDatabase, staff: StaffActor, actionType: StaffActionType, subjectId: string, reason: string, options: Record<string, string> = {}, inspectionTrust?: Parameters<typeof stageStaffOperation>[2]["inspectionTrust"]) {
  const staged = await stageStaffOperation(db, staff, { actionType, subjectId, reason, options, expiresAt: new Date(Date.now() + 600_000).toISOString(), inspectionTrust });
  const sourceEventId = randomUUID();
  await confirmStaffOperation(db, staff, { actionType, subjectId, token: staged.token, sourceEventId, traceId: sourceEventId, inspectionTrust });
  return staged;
}

// S88C3-1 / S88C3-2 / R88C3-1: one tenant-wide rule. Staff can read a held number in the held report,
// so every staff free-text write cuts the number of every active hold in the tenant, whatever the
// text is about, before it is stored where no later erasure scope reaches.
test("staff text written during a hold loses every held number in the tenant on every staff surface, and nothing keeps it after release", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000079301";
    const spaced = spacedNumber(phone);
    const lister = await seedWhatsAppHistory(db, phone, TENANT, "stage-l");
    const reporter = await seedWhatsAppHistory(db, "+2348000079302", TENANT, "stage-r");
    const listingId = lister.listing.id;
    const before = new Date(Date.now() - 60_000).toISOString();
    await seedSafetyReport(db, { id: "stage-open", listingId, reporterId: reporter.participant.id, status: "open", createdAt: before, details: `Lister ${spaced} asked for cash` });
    await db.execute(`INSERT INTO homes_listing_risk_signals (id, tenant_id, listing_id, kind, severity, summary, evidence_json, evidence_hash, status, created_at, updated_at)
      VALUES ('stage-signal', $1, $2, 'report_cluster', 'medium', '2 people reported this listing.', '{}', 'h-stage', 'open', $3, $3)`, [TENANT, listingId, before]);
    await db.execute(`INSERT INTO homes_verification_reviews (id, tenant_id, listing_id, status, evidence_version, created_at, updated_at)
      VALUES ('stage-review', $1, $2, 'pending', 1, $3, $3)`, [TENANT, listingId, before]);
    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: lister.participant.id, actorId: "privacy-fulfilment", sourceEventId: "stage", traceId: "stage",
      authority: await homesErasureAuthority(db, TENANT, lister.participant.id) });
    // R88C3-1 (probe A): a second report on the held listing, filed after the request, is not held.
    await seedSafetyReport(db, { id: "stage-later", listingId, reporterId: reporter.participant.id, status: "open", createdAt: new Date().toISOString(), details: "Same listing, same story" });
    assert.deepEqual((await db.query<{ report_id: string }>("SELECT report_id FROM homes_privacy_erasure_holds WHERE status = 'active'")).map((row) => row.report_id), ["stage-open"]);

    // S88C2-1: the reporter's own view of the held report reads a value naming the erased lister's
    // number as erasure will leave it; held text is for staff.
    const own = await readHomesListingReport(db, { tenantId: TENANT, reporterParticipantId: reporter.participant.id, reportId: "stage-open" });
    assert.deepEqual({ reason: own?.reason, details: own?.details, evidence: own?.evidence }, { reason: "Asked for a deposit before viewing", details: "[erased]", evidence: [{ kind: "screenshot", note: "[erased]" }] });

    const staffUser = await createUser(db, { phoneNumber: "+2348099979301", name: "Staff", roles: ["ops_admin"] });
    const staff: StaffActor = { userId: staffUser.id, phoneNumber: staffUser.phoneNumber, role: "ops_admin", sessionId: "ops-stage", tenantId: TENANT };
    const evidence = (input: { listingId: string; listingVersion: number }) => ({ listingId: input.listingId, listingVersion: input.listingVersion, inspectionStatus: "completed" as const, verifiedBadgeStatus: "verified" as const, evidenceMediaCount: 1, duplicateOrFraudSignals: [] });
    const trust = { getListingTrustEvidence: async (input: { listingId: string; listingVersion: number }) => evidence(input), reviewVerifiedBadge: async (input: { listingId: string; listingVersion: number }) => evidence(input) };
    // Staff operations: escalate the held report and revoke the held listing's badge through stage
    // and confirm. The reason is cut before the summary, payload and digest are built.
    assert.match((await stageAndConfirmStaff(db, staff, "resolve_abuse_report", "stage-open", `Called lister on ${spaced}, no answer`, { outcome: "escalated" })).displayedSummary,
      /Reason: Called lister on \[number removed\], no answer$/);
    await stageAndConfirmStaff(db, staff, "revoke_verified", listingId, `Revoked: lister ${spaced} unreachable`, {}, trust);
    // Staged only: a listing rejection on the held listing shows staff the cut reason.
    assert.match((await stageStaffOperation(db, staff, { actionType: "reject_listing", subjectId: listingId, reason: `Rejected: ${inScript(spaced, 0xff10)} is a known scammer`, expiresAt: new Date(Date.now() + 600_000).toISOString() })).displayedSummary,
      /Reason: Rejected: \[number removed\] is a known scammer/);
    // R88C3-1: the later report, not held, is closed naming the number staff read in the held one.
    await stageAndConfirmStaff(db, staff, "resolve_abuse_report", "stage-later", `Duplicate of the report about lister ${spaced}`, { outcome: "dismissed" });
    assert.equal((await db.queryOne<{ outcome_reason: string }>("SELECT outcome_reason FROM homes_listing_reports WHERE id = 'stage-later'"))?.outcome_reason, "Duplicate of the report about lister [number removed]");
    // S88C3-2 (q4f): a staff action on the erased participant's agent profile, recorded directly,
    // with the number in Arabic-Indic digits (the reject_listing reason above uses fullwidth digits).
    await recordStaffActionEvent(db, { tenantId: TENANT, actorUserId: staffUser.id, actorRole: "ops_admin", actionType: "register_inspection_agent", subjectType: "homes_inspection_agent", subjectId: "agent-erased",
      reason: `Suspended ${inScript(spaced, 0x660)}`, outcome: "approval_recorded", sourceEventId: "stage-agent", traceId: "stage-agent" });
    // An inspector approval for someone else: the staged profile's free text is cut too.
    const inspector = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000079304" });
    // S88C4-2: every staff-typed profile string, list items included, is cut; renters read them on the agent list.
    const profile = { displayName: `Ibrahim ${spaced}`, city: `Abuja ${spaced}`, serviceArea: `Jabi ${spaced}`, services: ["listing_inspection"], languages: ["English", `Hausa ${spaced}`], inspectionFeeMinorUnits: 0, feeCadence: "per_inspection",
      cancellationWindowHours: 24, cancellationFeeMinorUnits: 0, scopeSummary: `Covers Jabi; do not pair with ${spaced}`, approvalReference: `approval ${spaced}`,
      approvedAt: before, approvalExpiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(), status: "active" };
    await stageAndConfirmStaff(db, staff, "register_inspection_agent", inspector.id, `Approved; not ${spaced}`, { profile: JSON.stringify(profile), expectedVersion: "0" });
    assert.deepEqual(await db.queryOne("SELECT display_name, city, service_area, languages, scope_summary, approval_reference FROM homes_inspection_agents WHERE participant_id = $1", [inspector.id]), {
      display_name: "Ibrahim [number removed]", city: "Abuja [number removed]", service_area: "Jabi [number removed]", languages: JSON.stringify(["English", "Hausa [number removed]"]),
      scope_summary: "Covers Jabi; do not pair with [number removed]", approval_reference: "approval [number removed]",
    });
    // S88C3-1 (q2): inspection-trust staff reviews of the held listing, and other staff text, are cut
    // before the row and the immutable mutation-result cache store them.
    const inspectionStaff = { tenantId: TENANT, staffRole: "operations" as const, staffUserId: staffUser.id, roles: ["staff_operations" as const] };
    await reviewListingRiskSignal(db, inspectionStaff, { signalId: "stage-signal", decision: "in_review", note: `Lister on ${spaced} unreachable`, sourceEventId: "stage-signal-1" });
    await reviewListingVerification(db, inspectionStaff, { reviewId: "stage-review", decision: "rejected", note: `Rejected: lister ${spaced} would not show ID`, sourceEventId: "stage-review-1" });
    await recordIdentityCheck(db, inspectionStaff, { participantId: reporter.participant.id, level: "document_reviewed", method: `Call ${spaced}`, evidenceReference: `Call to ${spaced}`, status: "verified",
      note: `Not the person on ${spaced}`, sourceEventId: "stage-identity-1" });
    await db.execute("INSERT INTO homes_inspection_applications (id, tenant_id, participant_id, display_name, experience, status, created_at, updated_at) VALUES ('stage-application', $1, $2, 'Applicant', 'Two years', 'awaiting_approval', $3, $3)",
      [TENANT, reporter.participant.id, before]);
    await reviewInspectionApplication(db, inspectionStaff, { applicationId: "stage-application", decision: "reject", approvalReference: `Rejected, linked to ${spaced}`, approvalExpiresAt: before, sourceEventId: "stage-application-1" });
    assert.deepEqual(await db.queryOne("SELECT (SELECT review_note FROM homes_listing_risk_signals WHERE id = 'stage-signal') AS signal, (SELECT review_note FROM homes_verification_reviews WHERE id = 'stage-review') AS review, (SELECT review_note || ' / ' || evidence_reference || ' / ' || method FROM homes_identity_checks WHERE participant_id = $1) AS identity, (SELECT review_reference FROM homes_inspection_applications WHERE id = 'stage-application') AS application", [reporter.participant.id]), {
      signal: "Lister on [number removed] unreachable", review: "Rejected: lister [number removed] would not show ID", identity: "Not the person on [number removed] / Call to [number removed] / Call [number removed]", application: "Rejected, linked to [number removed]",
    });
    // Another tenant has no hold: its staff text with the same digits is its own and stays as written.
    await recordStaffActionEvent(db, { tenantId: OTHER_TENANT, actorUserId: staffUser.id, actorRole: "ops_admin", actionType: "review", subjectType: "homes_listing", subjectId: "other-listing",
      reason: `Other tenant note ${spaced}`, outcome: "noted", sourceEventId: "stage-other", traceId: "stage-other" });

    const confirmations = await db.query<{ action_type: string; canonical_payload_json: string }>(
      "SELECT action_type, canonical_payload_json FROM platform_pending_confirmations WHERE tenant_id = $1 AND domain = 'homes' AND action_type <> 'accept_self_visit' ORDER BY action_type, created_at", [TENANT]);
    assert.deepEqual(confirmations.map((row) => [row.action_type, JSON.parse(row.canonical_payload_json).reason]), [
      ["register_inspection_agent", "Approved; not [number removed]"], ["reject_listing", "Rejected: [number removed] is a known scammer"],
      ["resolve_abuse_report", "Called lister on [number removed], no answer"], ["resolve_abuse_report", "Duplicate of the report about lister [number removed]"],
      ["revoke_verified", "Revoked: lister [number removed] unreachable"],
    ]);
    const history = async () => (await db.query<{ reason: string }>("SELECT reason FROM homes_staff_action_events WHERE tenant_id = $1", [TENANT])).map((row) => row.reason).sort();
    assert.deepEqual(await history(), [
      "Approved; not [number removed]", "Called lister on [number removed], no answer", "Duplicate of the report about lister [number removed]", "Revoked: lister [number removed] unreachable", "Suspended [number removed]",
    ]);
    assert.equal(Number((await db.queryOne<{ count: string }>("SELECT COUNT(*) AS count FROM homes_inspection_mutation_results WHERE tenant_id = $1 AND result_json LIKE '%[number removed]%'", [TENANT]))?.count), 3);
    // During the hold only the held participant text (the report and its evidence) names the number.
    assert.deepEqual(await rowsContaining(db, spaced, OTHER_TENANT), { homes_listing_report_evidence: 1, homes_listing_reports: 1 });

    // Staff dismiss the held report through the same path: the hold is released and nothing in the
    // tenant keeps the number, the mutation-result cache included.
    await stageAndConfirmStaff(db, staff, "resolve_abuse_report", "stage-open", `Lister ${spaced} refunded`, { outcome: "dismissed" });
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_privacy_erasure_holds WHERE report_id = 'stage-open'"))?.status, "released");
    assert.deepEqual(await rowsContaining(db, spaced, OTHER_TENANT), {});
    assert.ok((await history()).includes("Lister [number removed] refunded"));
    assert.equal((await db.queryOne<{ reason: string }>("SELECT reason FROM homes_staff_action_events WHERE tenant_id = $1", [OTHER_TENANT]))?.reason, `Other tenant note ${spaced}`);
  } finally { await db.close(); }
});

// S88C4-3 / R88C4-4: the tenant-wide cut only runs the pattern for holds whose 10 digits the text's
// digit string holds, and the TypeScript wrapper skips text with fewer than 10 recognised digits.
// Neither may skip a value the pattern would cut: every script, separator and prefix it knows.
test("the held-number prefilter never skips a spelling the pattern cuts, in any digit script or separator", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348031230001";
    await seedActiveErasureHolds(db, TENANT, [phone]);
    let seed = 0x88c4;
    const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const separators = [" ", "\t", "\n", "\u00a0", "\u202f", "\u2007", "\u2009", "\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u200e", "\u200f", "\u061c", "\u202a", "\u202e", "\u2066", "\u2069",
      "\u00ad", "\u2010", "\u2015", "\u2212", "\uff0d", ".", ",", "/", "(", ")", "_", "-", ":", ";", "|", "%20", "\\n", "\\t", "\\/"];
    const scripts = [0x30, 0xff10, 0x660, 0x6f0];
    const digit = (value: string) => String.fromCodePoint(pick(scripts) + Number(value));
    const gap = (most = 3) => Array.from({ length: Math.floor(random() * (most + 1)) }, () => pick(separators)).join("");
    const prefixes = ["", "0", "(0)", "+234", "234", "00234", "+234 (0)", "\uff0b234", "+2340"];
    const noise = () => Array.from({ length: Math.floor(random() * 6) }, () => pick(["a", " ", "1", "\u0665", "%2", "%20", "x", "\uff17", ":"])).join("");
    const values: string[] = [...phoneSpellings(phone), ...Object.values(P54_REDACTED), ...Object.values(P54_KEPT)];
    for (let i = 0; i < 1500; i += 1) {
      const national = [..."8031230001"];
      if (random() < 0.1) national[Math.floor(random() * 10)] = String(Math.floor(random() * 10));
      const body = national.map((value) => digit(value)).join(random() < 0.15 ? gap(5) : gap());
      const prefix = [...pick(prefixes)].map((char) => /[0-9]/.test(char) ? digit(char) : char).join("");
      values.push(`${noise()}${prefix}${prefix ? gap() : ""}${body}${noise()}`);
    }
    const expected = (await db.queryOne<{ values: string[] }>("SELECT array_agg(homes_privacy_cut_number(v, homes_privacy_phone_pattern('8031230001')) ORDER BY n) AS values FROM unnest($1::text[]) WITH ORDINALITY AS input(v, n)", [values]))!.values;
    const viaSql = (await db.queryOne<{ values: string[] }>("SELECT array_agg(homes_privacy_cut_held_numbers($1, v) ORDER BY n) AS values FROM unnest($2::text[]) WITH ORDINALITY AS input(v, n)", [TENANT, values]))!.values;
    const viaWrapper: string[] = [];
    for (const value of values) viaWrapper.push(await cutHeldNumbersFromStaffText(db, TENANT, value));
    const cut = values.filter((value, index) => expected[index] !== value).length;
    assert.ok(cut > 900 && cut < values.length - 100, `the fuzz needs matches and misses (${cut} of ${values.length} cut)`);
    assert.deepEqual(values.map((value, index) => [value, viaSql[index]]).filter(([, out], index) => out !== expected[index]), [], "the SQL prefilter skipped a match");
    assert.deepEqual(values.map((value, index) => [value, viaWrapper[index]]).filter(([, out], index) => out !== expected[index]), [], "the wrapper skipped a match");
    // Spellings written only in non-ASCII digits are cut too.
    for (const value of ["\u0660\u0668\u0660\u0663 \u0661\u0662\u0663 \u0660\u0660\u0660\u0661", "\uff10\uff18\uff10\uff13\uff11\uff12\uff13\uff10\uff10\uff10\uff11", "\u06f0\u06f8\u06f0\u06f3-\u06f1\u06f2\u06f3-\u06f0\u06f0\u06f0\u06f1"]) {
      assert.equal(await cutHeldNumbersFromStaffText(db, TENANT, `Call ${value}`), "Call [number removed]", value);
    }
  } finally { await db.close(); }
});

// R88C4-1 / S88C4-1 (probes P1, r1): staff cancel a renter's inspection during a hold, naming the
// held number they read in the held report. The renter and the agent read the reason, and the
// mutation-result cache keeps it: both get the cut reason, and nothing keeps the number after release.
test("a staff inspection cancellation typed during a hold reaches the renter, the agent and the cache without the held number", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000084101";
    const spaced = spacedNumber(phone);
    const lister = await seedWhatsAppHistory(db, phone, TENANT, "cancel-l");
    const renter = await seedWhatsAppHistory(db, "+2348000084102", TENANT, "cancel-r");
    const agent = await seedWhatsAppHistory(db, "+2348000084103", TENANT, "cancel-a");
    const other = await seedWhatsAppHistory(db, "+2348000084104", TENANT, "cancel-o");
    const before = new Date(Date.now() - 60_000).toISOString();
    await seedAgent(db, "agent-cancel", agent.participant.id, ["slot-cancel-a", "slot-cancel-b", "slot-cancel-c"]);
    const book = async (suffix: string, listingId: string, slotId: string) => {
      const slot = (await db.queryOne<{ starts_at: string; ends_at: string }>("SELECT starts_at, ends_at FROM homes_inspection_agent_slots WHERE id = $1", [slotId]))!;
      await db.execute(`INSERT INTO homes_inspection_requests (id, tenant_id, listing_id, listing_version, requester_participant_id, agent_id, status, scope, note, quote_scope, source_event_id, created_at, updated_at)
        VALUES ($1, $2, $3, 1, $4, 'agent-cancel', 'confirmed', 'Check generator', 'n', 'q', $1, $5, $5)`, [`req-${suffix}`, TENANT, listingId, renter.participant.id, before]);
      await db.execute("UPDATE homes_inspection_agent_slots SET status = 'booked' WHERE id = $1", [slotId]);
      await db.execute(`INSERT INTO homes_inspection_bookings (id, tenant_id, request_id, agent_id, slot_id, listing_id, requester_participant_id, status, starts_at, ends_at, fee_minor_units, currency,
          cancellation_window_hours, scope, confirmed_at, listing_version, created_at, updated_at)
        VALUES ($1, $2, $3, 'agent-cancel', $4, $5, $6, 'confirmed', $7, $8, 500000, 'NGN', 24, 'Check', $9, 1, $9, $9)`,
        [`book-${suffix}`, TENANT, `req-${suffix}`, slotId, listingId, renter.participant.id, slot.starts_at, slot.ends_at, before]);
    };
    await book("held", lister.listing.id, "slot-cancel-a");
    await book("other", other.listing.id, "slot-cancel-b");
    await book("guest", other.listing.id, "slot-cancel-c");
    await seedSafetyReport(db, { id: "cancel-open", listingId: lister.listing.id, reporterId: renter.participant.id, status: "open", createdAt: before, details: `Lister ${spaced} wants cash` });
    assert.equal((await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: lister.participant.id, actorId: "privacy-fulfilment", sourceEventId: "cancel", traceId: "cancel",
      authority: await homesErasureAuthority(db, TENANT, lister.participant.id) })).holds, 1);

    const staffUser = await createUser(db, { phoneNumber: "+2348099984101", name: "Staff", roles: ["ops_admin"] });
    const inspectionStaff = { tenantId: TENANT, staffRole: "operations" as const, staffUserId: staffUser.id, roles: ["staff_operations" as const] };
    await cancelInspectionBooking(db, inspectionStaff, { bookingId: "book-held", expectedCancellationFeeMinorUnits: 0, reason: `Lister on ${spaced} is unreachable, visit cancelled`, sourceEventId: "cancel-held", traceId: "cancel" });
    await cancelInspectionBooking(db, inspectionStaff, { bookingId: "book-other", expectedCancellationFeeMinorUnits: 0, reason: `Rebooking; the previous lister ${spaced} was removed`, sourceEventId: "cancel-other", traceId: "cancel" });
    // The guest's own reason is participant text and stays as written.
    const renterActor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: renter.participant.id });
    await cancelInspectionBooking(db, renterActor, { bookingId: "book-guest", expectedCancellationFeeMinorUnits: 0, reason: "Found another flat, sorry", sourceEventId: "cancel-guest", traceId: "cancel" });
    const agentActor = await resolveInspectionActor(db, { tenantId: TENANT, participantId: agent.participant.id });
    const seen = async (actor: Awaited<ReturnType<typeof resolveInspectionActor>>) => {
      const reasons: Array<string | undefined> = [];
      for (const request of ["req-held", "req-other", "req-guest"]) reasons.push((await getInspectionBookingForRequest(db, actor, request))?.cancellationReason);
      return reasons;
    };
    const cutReasons = ["Lister on [number removed] is unreachable, visit cancelled", "Rebooking; the previous lister [number removed] was removed", "Found another flat, sorry"];
    assert.deepEqual(await seen(renterActor), cutReasons);
    assert.deepEqual(await seen(agentActor), cutReasons);
    assert.deepEqual((await db.query<{ result_json: string }>("SELECT result_json FROM homes_inspection_mutation_results WHERE tenant_id = $1 AND operation = 'cancelInspectionBooking' ORDER BY source_event_id", [TENANT]))
      .map((row) => (JSON.parse(row.result_json) as { cancellationReason?: string }).cancellationReason), ["Found another flat, sorry", cutReasons[0], cutReasons[1]]);
    assert.deepEqual(await rowsContaining(db, spaced, OTHER_TENANT), { homes_listing_report_evidence: 1, homes_listing_reports: 1 });

    const hold = (await db.queryOne<{ id: string }>("SELECT id FROM homes_privacy_erasure_holds WHERE report_id = 'cancel-open' AND status = 'active'"))!;
    assert.equal(await releaseHomesErasureHold(db, { tenantId: TENANT, holdId: hold.id, reason: "expired" }), true);
    assert.deepEqual(await seen(renterActor), cutReasons);
    assert.deepEqual(await rowsContaining(db, spaced, OTHER_TENANT), {});
  } finally { await db.close(); }
});

// R88C4-1 / S88C4-1 ratchet: every function under src/homes that admits a staff actor (a staff
// capability or role check) and writes is reviewed here. Each either cuts held numbers from each of
// its free-text inputs itself, receives its free text only from a staged confirmation already cut
// by stageStaffOperation (its callers are pinned), takes no free text, or writes only participant text.
const STAFF_WRITERS: Record<string, { cuts: readonly string[] } | { fromStage: readonly string[] } | { none: string } | { participant: string }> = {
  "mobile-inspection-trust/requests.ts:cancelInspectionBooking": { cuts: ["reason"] },
  "mobile-inspection-trust/trust.ts:reviewListingVerification": { cuts: ["note"] },
  "mobile-inspection-trust/trust.ts:reviewListingRiskSignal": { cuts: ["note"] },
  "mobile-inspection-trust/trust.ts:recordIdentityCheck": { cuts: ["note", "evidenceReference", "method"] },
  "mobile-inspection-trust/providers.ts:reviewInspectionApplication": { cuts: ["approvalReference"] },
  "mobile-staff-operations/service.ts:stageStaffOperation": { cuts: ["reason", "profile"] },
  "mobile-staff-operations/audit.ts:recordStaffActionEvent": { cuts: ["reason"] },
  "homes-renter-journey.ts:updateHomesOperation": { cuts: ["reply"] },
  "homes-renter-journey.ts:proposeHomesSelfVisit": { cuts: ["accessEvidence", "charges", "meeting"] },
  "mobile-staff-operations/abuse.ts:resolveAbuseReport": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  "mobile-staff-operations/launch.ts:updateLaunchFlags": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  "mobile-staff-operations/launch.ts:addApprovedTester": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  "mobile-staff-operations/launch.ts:revokeApprovedTester": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  "mobile-staff-operations/moderation.ts:rejectStaffListing": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  "mobile-staff-operations/passes.ts:createAccessProduct": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  "mobile-staff-operations/passes.ts:confirmStaffAccessGrant": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  "mobile-staff-operations/passes.ts:revokeStaffAccessGrant": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  "mobile-staff-operations/passes.ts:expireStaffAccessGrant": { fromStage: ["homes/mobile-staff-operations/service.ts"] },
  // The staged profile (cut at the stage) or an application review, whose reference is cut there and whose scope is fixed text.
  "mobile-inspection-trust/agents.ts:registerInspectionAgent": { fromStage: ["homes/mobile-inspection-trust/providers.ts", "homes/mobile-staff-operations/inspections.ts"] },
  "mobile-staff-operations/service.ts:confirmStaffOperation": { none: "executes the stored staged payload, already cut; takes a token, not text" },
  "mobile-staff-operations/service.ts:staffSubject": { none: "reads and locks the subject; writes nothing typed" },
  "mobile-staff-operations/abuse.ts:startAbuseReportReview": { none: "records a fixed reason" },
  "mobile-staff-operations/passes.ts:stageStaffAccessGrant": { none: "records a fixed reason" },
  "mobile-inspection-trust/agents.ts:publishInspectionAgentSlots": { none: "visit times only" },
  "mobile-inspection-trust/mutation.ts:inspectionMutation": { none: "the idempotency wrapper; stores what the action it wraps returns" },
  "mobile-inspection-trust/payments.ts:simulateInspectionCallback": { none: "sandbox payment event built from stored references" },
  "homes-mover-rewards.ts:reviewHomesMoverDeclaration": { none: "a decision and references from the system evidence reader" },
  "homes-renter-journey.ts:completeHomesManualReminder": { none: "marks a reminder sent; no text" },
  "mobile-inspection-trust/evidence.ts:storeInspectionEvidence": { participant: "only the booked inspection agent writes evidence notes; staffRole only gates public visibility" },
  "homes-rental-costs-mobile.ts:createRentalCostsHandler": { participant: "the staff branch only reads; writes are the lister's own cost drafts" },
};

test("every staff-admitting writer under src/homes cuts held numbers from its free text, gets it from a cut staged payload, or takes none", () => {
  const root = new URL("../src/homes/", import.meta.url);
  const staffCheck = /requireStaff\(|requireStaffCapability\(|assertStaff\(|\.staffRole\b|requireStaffSession\(|requireRewardStaff\(|assertStaffTenant\(|isStaff\b/;
  const write = /\b(?:UPDATE|INSERT INTO|DELETE FROM)\b|inspectionMutation\(|recordStaffActionEvent\(|stageStaffAction\(/;
  const freeText = /\b(?:input|body|options|value)\.(?:reason|note|notes|reply|summary|scopeSummary|reference|approvalReference|evidenceReference|message|comment|meeting|charges|accessEvidence|displayName|description|method|city|serviceArea|languages|outcomeReason|question|details|text|profile)\b/;
  const head = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+(\w+)|const\s+(\w+)|class\s+(\w+))/gm;
  const chunks = new Map<string, string>();
  for (const file of (readdirSync(root, { recursive: true }) as string[]).filter((name) => name.endsWith(".ts")).map((name) => name.split("\\").join("/"))) {
    const source = readFileSync(new URL(file, root), "utf8");
    const heads = [...source.matchAll(head)].map((match) => ({ at: match.index!, name: match[1] ?? match[2] ?? match[3]! }));
    heads.forEach((entry, index) => chunks.set(`${file}:${entry.name}`, source.slice(entry.at, heads[index + 1]?.at ?? source.length)));
  }
  const srcRoot = new URL("../src/", import.meta.url);
  const everySource = new Map((readdirSync(srcRoot, { recursive: true }) as string[]).filter((name) => name.endsWith(".ts")).map((name) => [name.split("\\").join("/"), readFileSync(new URL(name, srcRoot), "utf8")] as const));
  const detected = [...chunks].filter(([, chunk]) => staffCheck.test(chunk) && write.test(chunk)).map(([key]) => key);
  assert.deepEqual(detected.filter((key) => !STAFF_WRITERS[key]), [], "review each new staff-admitting writer: cut its free text or classify it");
  for (const [key, rule] of Object.entries(STAFF_WRITERS)) {
    const chunk = chunks.get(key);
    assert.ok(chunk, `${key} no longer exists`);
    if ("cuts" in rule) {
      const calls = [...chunk.matchAll(/(?:cutHeldNumbersFromStaffText|cutInspectionProfileText)\(([^;]*)/g)].map((match) => match[1]!);
      for (const field of rule.cuts) {
        const read = new RegExp(`\\b(?:input|options)\\.${field}\\b`);
        assert.ok(read.test(chunk), `${key} no longer reads ${field}`);
        const names = [...chunk.matchAll(new RegExp(`const (\\w+)\\s*=[^;]*\\b(?:input|options)\\.${field}\\b`, "g"))].map((match) => match[1]!);
        assert.ok(calls.some((call) => read.test(call) || names.some((name) => new RegExp(`\\b${name}\\b`).test(call))), `${key} stores ${field} without cutting held numbers`);
      }
    } else if ("fromStage" in rule) {
      const name = key.split(":")[1]!;
      const call = new RegExp(`\\b${name}\\(`);
      const callers = [...everySource].filter(([, source]) => call.test(source.split(`function ${name}(`).join(""))).map(([file]) => file).sort();
      assert.deepEqual(callers, [...rule.fromStage].sort(), `${key} must be reached only from a cut staged payload`);
    } else if ("none" in rule) {
      assert.doesNotMatch(chunk, freeText, `${key} now takes free text: cut it`);
      assert.ok(rule.none.length > 0);
    } else assert.ok(rule.participant.length > 0);
  }
});

// S88C2-1: a held dispute's staff follow-up is read by the renter and the agent; it loses the erased
// number at erasure, whichever side was erased.
test("a held inspection dispute shows the counterparty its staff follow-up without the erased number, for an erased agent and an erased renter", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const before = new Date(Date.now() - 120_000).toISOString();
    const staffUser = await createUser(db, { phoneNumber: "+2348099978001", name: "Staff", roles: ["ops_admin"] });
    const staff: StaffActor = { userId: staffUser.id, phoneNumber: staffUser.phoneNumber, role: "ops_admin", sessionId: "ops-dispute", tenantId: TENANT };
    const setup = async (suffix: string, agentPhone: string, renterPhone: string, listerPhone: string) => {
      const agent = await seedWhatsAppHistory(db, agentPhone, TENANT, `${suffix}-a`);
      const renter = await seedWhatsAppHistory(db, renterPhone, TENANT, `${suffix}-b`);
      const lister = await seedWhatsAppHistory(db, listerPhone, TENANT, `${suffix}-c`);
      await seedAgent(db, `agent-${suffix}`, agent.participant.id, [`slot-${suffix}`]);
      await db.execute(`INSERT INTO homes_inspection_requests (id, tenant_id, listing_id, listing_version, requester_participant_id, agent_id, status, scope, note, quote_scope, source_event_id, created_at, updated_at)
         VALUES ($1, $2, $3, 1, $4, $5, 'disputed', 'Check generator', 'n', 'q', $1, $6, $6)`, [`req-${suffix}`, TENANT, lister.listing.id, renter.participant.id, `agent-${suffix}`, before]);
      await db.execute(`INSERT INTO homes_inspection_bookings (id, tenant_id, request_id, agent_id, slot_id, listing_id, requester_participant_id, status, starts_at, ends_at, fee_minor_units, currency,
           cancellation_window_hours, scope, confirmed_at, listing_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', $8, $9, 500000, 'NGN', 24, 'Check', $8, 1, $8, $8)`,
        [`book-${suffix}`, TENANT, `req-${suffix}`, `agent-${suffix}`, `slot-${suffix}`, lister.listing.id, renter.participant.id, before, new Date(Date.parse(before) + 3_600_000).toISOString()]);
      await seedSafetyReport(db, { id: `dispute-${suffix}`, listingId: lister.listing.id, reporterId: renter.participant.id, status: "open", createdAt: before, details: "Agent did not come" });
      await db.execute("UPDATE homes_listing_reports SET reason = 'inspection_dispute:no-show' WHERE id = $1", [`dispute-${suffix}`]);
      await db.execute(`INSERT INTO homes_inspection_events (id, tenant_id, request_id, booking_id, listing_id, actor_participant_id, actor_role, event_type, from_status, to_status, source_event_id, trace_id, metadata_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'requester', 'inspection_disputed', 'completed', 'disputed', $1, $1, $7, $8)`,
        [`ev-${suffix}`, TENANT, `req-${suffix}`, `book-${suffix}`, lister.listing.id, renter.participant.id, JSON.stringify({ reportId: `dispute-${suffix}` }), before]);
      return { agent, renter };
    };
    const followUp = async (participantId: string) => (await listInspectionRequests(db, await resolveInspectionActor(db, { tenantId: TENANT, participantId })))
      .map((request) => request.disputeReview?.reason);
    const erase = async (participantId: string) => assert.equal((await deleteHomesParticipantData(db, { tenantId: TENANT, participantId, actorId: "privacy-fulfilment", sourceEventId: `erase-${participantId}`,
      traceId: `erase-${participantId}`, authority: await homesErasureAuthority(db, TENANT, participantId) })).holds, 1);

    // The agent is erased: the renter reads the follow-up.
    const agentPhone = "+2348000078001";
    const x = await setup("x", agentPhone, "+2348000078002", "+2348000078003");
    await resolveAbuseReport(db, { actor: staff, reportId: "dispute-x", outcome: "escalated", outcomeReason: `Agent on ${spacedNumber(agentPhone)} says they came at 10am; we are checking`, shareFollowup: true, sourceEventId: "esc-x", traceId: "esc-x" });
    assert.deepEqual(await followUp(x.renter.participant.id), [`Agent on ${spacedNumber(agentPhone)} says they came at 10am; we are checking`]);
    await erase(x.agent.participant.id);
    assert.deepEqual(await followUp(x.renter.participant.id), ["Agent on [number removed] says they came at 10am; we are checking"]);

    // The renter (reporter) is erased: the agent reads the follow-up.
    const renterPhone = "+2348000078012";
    const y = await setup("y", "+2348000078011", renterPhone, "+2348000078013");
    await resolveAbuseReport(db, { actor: staff, reportId: "dispute-y", outcome: "escalated", outcomeReason: `Renter on ${spacedNumber(renterPhone)} wants a refund; agent please reply`, shareFollowup: true, sourceEventId: "esc-y", traceId: "esc-y" });
    await erase(y.renter.participant.id);
    assert.deepEqual(await followUp(y.agent.participant.id), ["Renter on [number removed] wants a refund; agent please reply"]);
    // Neither held dispute names an erased number anywhere a participant can read.
    assert.deepEqual(await rowsContaining(db, spacedNumber(agentPhone), OTHER_TENANT), {});
    assert.deepEqual(await rowsContaining(db, spacedNumber(renterPhone), OTHER_TENANT), {});
  } finally { await db.close(); }
});

// S88C-1 / R88C-1 / R88C-5: one failing release never keeps the other holds past their expiry.
test("the expiry sweep releases every other expired hold when one release fails, batch after batch, and purges released rows a day after expiry", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348000076031";
    const reporter = await seedWhatsAppHistory(db, phone, TENANT, "sweep-r");
    const lister = await seedWhatsAppHistory(db, "+2348000076032", TENANT, "sweep-l");
    const before = new Date(Date.now() - 60_000).toISOString();
    for (const id of ["sweep-a", "sweep-b", "sweep-c"]) {
      await seedSafetyReport(db, { id, listingId: lister.listing.id, reporterId: reporter.participant.id, status: "open", createdAt: before, details: `Call ${spacedNumber(phone)}` });
    }
    const authority = await homesErasureAuthority(db, TENANT, reporter.participant.id);
    assert.equal((await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: reporter.participant.id, actorId: "privacy-fulfilment", sourceEventId: "sweep", traceId: "sweep", authority })).holds, 3);
    const holds = await db.query<{ id: string; report_id: string; expires_at: string }>("SELECT id, report_id, expires_at FROM homes_privacy_erasure_holds ORDER BY expires_at, id");
    const failing = holds[0]!;
    // The first hold in sweep order fails on its held report, as a legacy row or a constraint might.
    await db.execute("CREATE FUNCTION fail_sweep_release() RETURNS TRIGGER AS $body$ BEGIN RAISE EXCEPTION 'legacy row'; END; $body$ LANGUAGE plpgsql");
    await db.execute(`CREATE TRIGGER fail_sweep_release BEFORE UPDATE ON homes_listing_reports FOR EACH ROW WHEN (OLD.id = '${failing.report_id}') EXECUTE FUNCTION fail_sweep_release()`);

    // Batches of one: the failing hold is skipped for the rest of the run and the next batches go on.
    const sweep = await releaseExpiredHomesErasureHolds(db, failing.expires_at, 1);
    assert.equal(sweep.released, 2);
    assert.deepEqual(sweep.failed.map((failure) => failure.holdId), [failing.id]);
    assert.doesNotMatch(JSON.stringify(sweep), /8000076031|007 6031|legacy row/);
    assert.deepEqual(await db.query("SELECT report_id, status, retained_phone FROM homes_privacy_erasure_holds ORDER BY expires_at, id"), [
      { report_id: failing.report_id, status: "active", retained_phone: phone },
      ...holds.slice(1).map((hold) => ({ report_id: hold.report_id, status: "released", retained_phone: null })),
    ]);
    // The failed release was rolled back whole; the released ones erased their reports.
    assert.equal((await db.queryOne<{ details: string }>("SELECT details FROM homes_listing_reports WHERE id = $1", [failing.report_id]))?.details, `Call ${spacedNumber(phone)}`);
    assert.deepEqual(await db.query("SELECT details FROM homes_listing_reports WHERE id = ANY($1::text[])", [holds.slice(1).map((hold) => hold.report_id)]), [{ details: null }, { details: null }]);

    // R88C3-2: within one sweep interval of its expiry a failing hold is reported as failed, not yet overdue.
    const boundary = await releaseExpiredHomesErasureHolds(db, new Date(Date.parse(failing.expires_at) + 3_600_000).toISOString());
    assert.deepEqual({ failed: boundary.failed.map((failure) => failure.holdId), overdue: boundary.overdue }, { failed: [failing.id], overdue: { count: 0, holdIds: [] } });
    // S88C2-4: still failing more than a sweep interval after expiry, it is reported as overdue (ID only).
    const late = await releaseExpiredHomesErasureHolds(db, new Date(Date.parse(failing.expires_at) + 3_600_000 + 1).toISOString());
    assert.deepEqual({ failed: late.failed.map((failure) => failure.holdId), overdue: late.overdue }, { failed: [failing.id], overdue: { count: 1, holdIds: [failing.id] } });
    assert.equal(late.failed[0]!.error, "P0001");
    // Once the fault is gone the next run releases it.
    await db.execute("DROP TRIGGER fail_sweep_release ON homes_listing_reports");
    assert.deepEqual(await releaseExpiredHomesErasureHolds(db, failing.expires_at), { released: 1, purged: 0, failed: [], overdue: { count: 0, holdIds: [] } });
    // Released rows hold IDs only and go one day after their expiry.
    const expiry = Date.parse(failing.expires_at);
    assert.deepEqual(await releaseExpiredHomesErasureHolds(db, new Date(expiry + 12 * 3_600_000).toISOString()), { released: 0, purged: 0, failed: [], overdue: { count: 0, holdIds: [] } });
    assert.deepEqual(await releaseExpiredHomesErasureHolds(db, new Date(expiry + 86_400_000).toISOString()), { released: 0, purged: 3, failed: [], overdue: { count: 0, holdIds: [] } });
    assert.deepEqual(await db.query("SELECT id FROM homes_privacy_erasure_holds"), []);
  } finally { await db.close(); }
});

// ENG-PLAN-0088 88C, decision 2: staff and system text keeps its wording; only the erased number is cut out.
test("staff text keeps its wording with only the erased number cut out, in history, tester notes, confirmations and audit copies", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const phone = "+2348031230001";
    const lister = await seedWhatsAppHistory(db, phone, TENANT, "staff-text");
    const staffUser = await createUser(db, { phoneNumber: "+2348099976031", name: "Staff", roles: ["ops_admin"] });
    const now = new Date().toISOString();
    const narrative = "confirmed with lister on 0803 123 0001, another buyer 0805 999 8888 complained";
    const cut = "confirmed with lister on [number removed], another buyer 0805 999 8888 complained";
    // S88C-3: a second spelling glued to the first only matches once its neighbour is cut, so a
    // single regular expression pass would leave it; the whole value goes instead.
    const glued = "Call 0803 123 0001+%202348031230001 now";
    await db.execute(`INSERT INTO homes_staff_action_events (id, tenant_id, actor_user_id, actor_role, action_type, subject_type, subject_id, reason, outcome, source_event_id, trace_id, metadata_json, created_at)
      VALUES ('staff-reason', $1, $2, 'ops_admin', 'review', 'homes_launch', $1, $3, 'done', 'staff-reason', 'staff-reason', '{}', $4),
             ('staff-glued', $1, $2, 'ops_admin', 'review', 'homes_launch', $1, $5, 'done', 'staff-glued', 'staff-glued', '{}', $4)`, [TENANT, staffUser.id, narrative, now, glued]);
    await db.execute("INSERT INTO homes_approved_testers (id, tenant_id, phone_number, note, revoke_reason, status, version, added_by_user_id, created_at, updated_at) VALUES ('tester-s', $1, $2, $3, $4, 'active', 1, $5, $6, $6)",
      [TENANT, phone, narrative, "Asked to leave, 08031230001", staffUser.id, now]);
    // A staff action on the participant's listing keeps who did it; its summary and payload, generated from the subject, go.
    await db.execute(`INSERT INTO platform_pending_confirmations (id, tenant_id, domain, action_type, action_contract_version, payload_schema_version, actor_id, subject_type, subject_id,
        session_id, canonical_payload_json, payload_digest, displayed_summary, status, expires_at, idempotency_key, result_json, created_at, updated_at)
      VALUES ('confirm-staff', $1, 'homes', 'review_listing', 'v1', 'v1', $2, 'listing', $3, 'ops-session', $4, 'digest', $5, 'completed', $6, 'staff:review:1', $7, $6, $6)`,
      [TENANT, `staff:${staffUser.id}`, lister.listing.id, JSON.stringify({ note: narrative }), `Review listing: ${narrative}`, now, JSON.stringify({ reviewed: true })]);
    // Audit copies of a report on the listing: one whose cut stays JSON, one where it would not.
    await db.execute("INSERT INTO homes_listing_reports (id, tenant_id, listing_id, reporter_participant_id, reason, status, source_event_id, created_at, updated_at) VALUES ('report-s', $1, $2, $3, 'Scam', 'resolved', 'report-s', $4, $4)",
      [TENANT, lister.listing.id, lister.participant.id, now]);
    await db.execute(`INSERT INTO audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at)
      VALUES ('audit-s1', 'admin', $1, 'report.s', 'homes_listing_report', 'report-s', '{"status":"open"}', $2, NULL, $3),
             ('audit-s2', 'admin', $1, 'report.s', 'homes_listing_report', 'report-s', '{"status":"open"}', '{"contact":8031230001}', NULL, $3),
             ('audit-s3', 'admin', $1, 'report.s', 'homes_listing_report', 'report-s', '{"status":"open"}', $4, NULL, $3)`,
      [staffUser.id, JSON.stringify({ outcomeReason: narrative }), now, JSON.stringify({ outcomeReason: glued })]);

    await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: lister.participant.id, actorId: "privacy-fulfilment", sourceEventId: "staff-text", traceId: "staff-text",
      authority: await homesErasureAuthority(db, TENANT, lister.participant.id) });

    // Immutable staff history, through the restricted routine.
    assert.equal((await db.queryOne<{ reason: string }>("SELECT reason FROM homes_staff_action_events WHERE id = 'staff-reason'"))?.reason, cut);
    assert.equal((await db.queryOne<{ reason: string }>("SELECT reason FROM homes_staff_action_events WHERE id = 'staff-glued'"))?.reason, PARTICIPANT_ERASURE_TEXT_PLACEHOLDER);
    assert.deepEqual(await db.queryOne("SELECT phone_number, note, revoke_reason FROM homes_approved_testers WHERE id = 'tester-s'"),
      { phone_number: "deleted:tester:tester-s", note: cut, revoke_reason: "Asked to leave, [number removed]" });
    assert.deepEqual(await db.queryOne("SELECT actor_id, session_id, status, idempotency_key, displayed_summary, canonical_payload_json, result_json FROM platform_pending_confirmations WHERE id = 'confirm-staff'"), {
      actor_id: `staff:${staffUser.id}`, session_id: "ops-session", status: "completed", idempotency_key: "staff:review:1",
      displayed_summary: "Homes personal data deleted", canonical_payload_json: "{}", result_json: JSON.stringify({ reviewed: true }),
    });
    assert.deepEqual(await db.query("SELECT id, after_snapshot FROM audit_logs WHERE action = 'report.s' ORDER BY id"), [
      { id: "audit-s1", after_snapshot: JSON.stringify({ outcomeReason: cut }) },
      { id: "audit-s2", after_snapshot: PARTICIPANT_ERASURE_JSON_STUB },
      { id: "audit-s3", after_snapshot: PARTICIPANT_ERASURE_JSON_STUB },
    ]);
    // The cut never leaves a match and is stable: a seeded fuzz over glued and spaced spellings.
    const pattern = (await db.queryOne<{ pattern: string }>("SELECT homes_privacy_phone_pattern('8031230001') AS pattern"))!.pattern;
    assert.equal((await db.queryOne<{ single: boolean }>("SELECT regexp_replace($1, $2, '[number removed]', 'g') ~ $2 AS single", [glued, pattern]))?.single, true);
    const tokens = ["0803 123 0001", "08031230001", "+2348031230001", "2348031230001", "+234 803 123 0001", "%20", "+", " ", "-", ".", "(0)", "0", "1", "8", "234", "x", "0805 999 8888", "[number removed]"];
    let seed = 88;
    const next = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed; };
    const values = Array.from({ length: 4000 }, () => Array.from({ length: 1 + (next() % 6) }, () => tokens[next() % tokens.length]).join(""));
    assert.deepEqual(await db.queryOne(`SELECT COUNT(*) FILTER (WHERE value ~ $2)::int AS matched,
        COUNT(*) FILTER (WHERE homes_privacy_cut_number(value, $2) ~ $2)::int AS left_matching,
        COUNT(*) FILTER (WHERE homes_privacy_cut_number(homes_privacy_cut_number(value, $2), $2) IS DISTINCT FROM homes_privacy_cut_number(value, $2))::int AS unstable
      FROM unnest($1::text[]) AS fuzz(value)`, [values, pattern]).then((row) => ({ ...row, matched: Number((row as { matched: number }).matched) > 1000 })), { matched: true, left_matching: 0, unstable: 0 });
    // S3: outside erasure the cut reason stays immutable like the rest of the history.
    await assert.rejects(() => db.execute("UPDATE homes_staff_action_events SET reason = 'rewritten' WHERE id = 'staff-reason'"), /immutable/);
  } finally { await db.close(); }
});
