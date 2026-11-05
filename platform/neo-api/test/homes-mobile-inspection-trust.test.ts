import assert from "node:assert/strict";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { listAbuseReports, resolveAbuseReport } from "../src/homes/mobile-staff-operations/abuse";
import { confirmStaffOperation, stageStaffOperation } from "../src/homes/mobile-staff-operations/service";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import {
  cancelInspectionBooking,
  confirmInspectionBooking,
  getInspectionRequest,
  listInspectionRequests,
  listRequestSlots,
  requestInspection,
  rescheduleInspectionBooking,
} from "../src/homes/mobile-inspection-trust/requests";
import { listEligibleInspectionAgents, registerInspectionAgent } from "../src/homes/mobile-inspection-trust/agents";
import {
  disputeInspection,
  listInspectionEvidence,
  submitInspectionEvidence,
  submitInspectionReport,
} from "../src/homes/mobile-inspection-trust/evidence";
import {
  evaluateListingRiskSignals,
  getListingTrustSummary,
  listOperationsReviewQueue,
  recordIdentityCheck,
  reviewListingRiskSignal,
  reviewListingVerification,
} from "../src/homes/mobile-inspection-trust/trust";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";
import { handleInspectionTrustRequest } from "../src/homes/mobile-inspection-trust/routes";
import { NOW, seedAgent, seedListing, TENANT } from "./homes-mobile-inspection-trust-fixture";

test("inspection supply comes from agent records and empty supply stays empty", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000101", "Gwarinpa, Abuja");
    const elsewhere = await seedListing(db, "+2348000000102", "Ikeja, Lagos");

    const before = await listEligibleInspectionAgents(db, { tenantId: TENANT, listingId: listing.id, now: NOW });
    assert.deepEqual(before, [], "no agent record means no agent is offered");

    await seedAgent(db, { phone: "+2348000000110", name: "Amina Inspector", city: "Abuja", serviceArea: "Abuja, Gwarinpa" });

    const after = await listEligibleInspectionAgents(db, { tenantId: TENANT, listingId: listing.id, now: NOW });
    assert.equal(after.length, 1);
    assert.equal(after[0]?.displayName, "Amina Inspector");
    assert.equal(after[0]?.openSlotCount, 3);
    assert.equal(after[0]?.inspectionFeeMinorUnits, 25_000_00);

    const outOfArea = await listEligibleInspectionAgents(db, { tenantId: TENANT, listingId: elsewhere.id, now: NOW });
    assert.deepEqual(outOfArea, [], "an agent that does not cover the area is not offered");

    const guest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: (await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000111", now: NOW })).id });
    await assert.rejects(() => registerInspectionAgent(db, guest, {
      participantId: guest.participantId!, displayName: "Fake", city: "Abuja", serviceArea: "*", services: ["listing_inspection"],
      inspectionFeeMinorUnits: 1, cancellationWindowHours: 0, scopeSummary: "x", approvalReference: "x",
      approvedAt: "2026-08-01T09:00:00.000Z", approvalExpiresAt: "2027-08-01T09:00:00.000Z",
    }), /limited to Homes staff/);
  } finally {
    await db.close();
  }
});

test("a quote can only be confirmed once, and a stale quote is refused", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000201", "Gwarinpa, Abuja");
    const { agent, slots } = await seedAgent(db, { phone: "+2348000000210", name: "Bola Inspector", city: "Abuja", serviceArea: "Abuja" });
    const guestParticipant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000211", now: NOW });
    const guest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: guestParticipant.id });

    const request = await requestInspection(db, guest, {
      listingId: listing.id, agentId: agent.id, scope: "Check the kitchen and the water supply.",
      sourceEventId: "request-1", traceId: "trace:request-1", now: NOW,
    });
    assert.equal(request.status, "awaiting_confirmation");
    assert.equal(request.quote?.feeMinorUnits, 25_000_00);
    assert.equal(request.quote?.cancellationWindowHours, 48);

    const otherParticipant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000212", now: NOW });
    const otherGuest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: otherParticipant.id });
    await assert.rejects(() => getInspectionRequest(db, otherGuest, request.id), /cannot see this inspection request/);

    const visible = await getInspectionRequest(db, guest, request.id);
    assert.deepEqual(visible.listingSummary, { apartmentType: "Two-bedroom flat", areaLabel: "Gwarinpa, Abuja", rentMinorUnits: 350_000_000, rentPeriod: "annual" });
    assert.deepEqual(Object.keys(visible.listingSummary!).sort(), ["apartmentType", "areaLabel", "rentMinorUnits", "rentPeriod"], "inspection context never includes private coordinates, owner identity or contacts");
    await db.execute("UPDATE homes_listings SET area_label = '18 Hidden Road, Abuja' WHERE id = $1", [listing.id]);
    assert.equal((await getInspectionRequest(db, guest, request.id)).listingSummary?.areaLabel, null, "exact street address stays private");
    await db.execute("UPDATE homes_listings SET area_label = 'Gwarinpa, Abuja' WHERE id = $1", [listing.id]);

    await assert.rejects(
      () => confirmInspectionBooking(db, guest, { requestId: request.id, slotId: slots[0]!.id, expectedQuoteVersion: 99, sourceEventId: "confirm-stale", traceId: "trace:stale", now: NOW }),
      /quote changed/,
    );

    const confirmed = await confirmInspectionBooking(db, guest, {
      requestId: request.id, slotId: slots[0]!.id, expectedQuoteVersion: request.quote!.quoteVersion, sourceEventId: "confirm-1", traceId: "trace:confirm-1", now: NOW,
    });
    assert.equal(confirmed.booking.status, "confirmed");
    assert.equal(confirmed.request.status, "confirmed");
    assert.equal((await listInspectionRequests(db, guest))[0]?.listingSummary?.apartmentType, "Two-bedroom flat");
    const slot = await db.queryOne<{ status: string }>("SELECT status FROM homes_inspection_agent_slots WHERE id = $1", [slots[0]!.id]);
    assert.equal(slot?.status, "booked");

    await assert.rejects(
      () => confirmInspectionBooking(db, guest, { requestId: request.id, slotId: slots[1]!.id, expectedQuoteVersion: request.quote!.quoteVersion, sourceEventId: "confirm-2", traceId: "trace:confirm-2", now: NOW }),
      /not waiting for a confirmation/,
    );
  } finally {
    await db.close();
  }
});

test("reschedule and cancel follow the quoted rules", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000301", "Gwarinpa, Abuja");
    const { agent, slots } = await seedAgent(db, { phone: "+2348000000310", name: "Chidi Inspector", city: "Abuja", serviceArea: "Abuja", window: 24, cancellationFee: 5_000_00 });
    const guestParticipant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000311", now: NOW });
    const guest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: guestParticipant.id });
    const request = await requestInspection(db, guest, { listingId: listing.id, agentId: agent.id, scope: "Full check", sourceEventId: "request-1", traceId: "trace:1", now: NOW });
    const confirmed = await confirmInspectionBooking(db, guest, { requestId: request.id, slotId: slots[0]!.id, expectedQuoteVersion: request.quote!.quoteVersion, sourceEventId: "confirm-1", traceId: "trace:2", now: NOW });

    const moved = await rescheduleInspectionBooking(db, guest, { bookingId: confirmed.booking.id, slotId: slots[1]!.id, sourceEventId: "reschedule-1", traceId: "trace:3", now: "2026-08-03T11:00:00.000Z" });
    assert.equal(moved.status, "rescheduled");
    assert.equal(moved.slotId, slots[1]!.id);
    const released = await db.queryOne<{ status: string }>("SELECT status FROM homes_inspection_agent_slots WHERE id = $1", [slots[0]!.id]);
    assert.equal(released?.status, "open");

    const cancelled = await cancelInspectionBooking(db, guest, { bookingId: confirmed.booking.id, expectedCancellationFeeMinorUnits: 5_000_00, reason: "Plans changed", sourceEventId: "cancel-1", traceId: "trace:4", now: "2026-08-11T08:00:00.000Z" });
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.cancellationFeeAppliedMinorUnits, 5_000_00, "late cancellation uses the quoted fee");

    const request2 = await requestInspection(db, guest, { listingId: listing.id, agentId: agent.id, scope: "Full check", sourceEventId: "request-2", traceId: "trace:5", now: "2026-08-03T12:00:00.000Z" });
    const confirmed2 = await confirmInspectionBooking(db, guest, { requestId: request2.id, slotId: slots[2]!.id, expectedQuoteVersion: request2.quote!.quoteVersion, sourceEventId: "confirm-2", traceId: "trace:6", now: "2026-08-03T12:00:00.000Z" });
    const late = await cancelInspectionBooking(db, guest, { bookingId: confirmed2.booking.id, expectedCancellationFeeMinorUnits: 0, sourceEventId: "cancel-2", traceId: "trace:7", now: "2026-08-09T10:00:00.000Z" });
    assert.equal(late.cancellationFeeAppliedMinorUnits, 0, "cancelling before the deadline is free");
  } finally {
    await db.close();
  }
});

test("an inspection never verifies the listing on its own", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000401", "Gwarinpa, Abuja");
    const { agent, slots, participant: agentParticipant } = await seedAgent(db, { phone: "+2348000000410", name: "Ada Inspector", city: "Abuja", serviceArea: "Abuja" });
    const guestParticipant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000411", now: NOW });
    const guest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: guestParticipant.id });
    const inspector = await resolveInspectionActor(db, { tenantId: TENANT, participantId: agentParticipant.id });
    assert.ok(inspector.roles.includes("inspection_agent"));
    assert.ok(!guest.roles.includes("inspection_agent"));

    const request = await requestInspection(db, guest, { listingId: listing.id, agentId: agent.id, scope: "Full check", sourceEventId: "request-1", traceId: "trace:1", now: NOW });
    const confirmed = await confirmInspectionBooking(db, guest, { requestId: request.id, slotId: slots[0]!.id, expectedQuoteVersion: request.quote!.quoteVersion, sourceEventId: "confirm-1", traceId: "trace:2", now: NOW });

    const media = await db.queryOne<{ id: string }>("SELECT id FROM homes_listing_media WHERE tenant_id = $1 AND listing_id = $2 LIMIT 1", [TENANT, listing.id]);
    await submitInspectionEvidence(db, inspector, {
      bookingId: confirmed.booking.id, kind: "photo", listingMediaId: media!.id, notes: "Kitchen tap", visibility: "requester",
      sourceEventId: "evidence-1", traceId: "trace:3", now: "2026-08-10T11:00:00.000Z",
    });
    await submitInspectionEvidence(db, inspector, {
      bookingId: confirmed.booking.id, kind: "checklist", checklist: { water: "running", power: "stable" }, visibility: "requester",
      sourceEventId: "evidence-2", traceId: "trace:4", now: "2026-08-10T11:05:00.000Z",
    });

    const guestEvidence = await listInspectionEvidence(db, guest, request.id);
    assert.equal(guestEvidence.length, 2);

    const report = await submitInspectionReport(db, inspector, {
      bookingId: confirmed.booking.id, summary: "The apartment matches the listing.", findings: "Water and power were checked and work.",
      checklist: { water: "running", power: "stable" }, sourceEventId: "report-1", traceId: "trace:5", now: "2026-08-10T12:00:00.000Z",
    });
    assert.equal(report.status, "submitted");

    const pendingTrust = await getListingTrustSummary(db, { tenantId: TENANT, listingId: listing.id, now: "2026-08-10T13:00:00.000Z" });
    assert.equal(pendingTrust.verification.state, "pending_review", "a finished inspection waits for a staff decision");
    assert.equal(pendingTrust.inspections.completed, 1);

    const staff = await resolveInspectionActor(db, { tenantId: TENANT, staffRole: "operations" });
    const queue = await listOperationsReviewQueue(db, staff);
    assert.equal(queue.pendingVerifications.length, 1);
    assert.equal(queue.pendingVerifications[0]?.listingId, listing.id);

    const verified = await reviewListingVerification(db, staff, {
      reviewId: queue.pendingVerifications[0]!.id, decision: "verified", note: "Evidence checked", validUntil: "2027-02-01T00:00:00.000Z", sourceEventId: "review-1", now: "2026-08-10T14:00:00.000Z",
    });
    assert.equal(verified.status, "verified");
    assert.ok(verified.expiresAt);

    const verifiedTrust = await getListingTrustSummary(db, { tenantId: TENANT, listingId: listing.id, now: "2026-08-10T15:00:00.000Z" });
    assert.equal(verifiedTrust.verification.state, "verified");
    assert.ok(verifiedTrust.verification.expiresAt);

    const expiredTrust = await getListingTrustSummary(db, { tenantId: TENANT, listingId: listing.id, now: "2027-09-01T00:00:00.000Z" });
    assert.equal(expiredTrust.verification.state, "expired", "a verification needs a live expiry");

    await assert.rejects(
      () => reviewListingVerification(db, guest, { reviewId: queue.pendingVerifications[0]!.id, decision: "verified", sourceEventId: "review-2", now: NOW }),
      /limited to Homes staff/,
    );
  } finally {
    await db.close();
  }
});

test("a guest can dispute a finished inspection and staff see it as a report", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000501", "Gwarinpa, Abuja");
    const { agent, slots, participant: agentParticipant } = await seedAgent(db, { phone: "+2348000000510", name: "Efe Inspector", city: "Abuja", serviceArea: "Abuja" });
    const guestParticipant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000511", now: NOW });
    const guest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: guestParticipant.id });
    const inspector = await resolveInspectionActor(db, { tenantId: TENANT, participantId: agentParticipant.id });
    const request = await requestInspection(db, guest, { listingId: listing.id, agentId: agent.id, scope: "Full check", sourceEventId: "request-1", traceId: "trace:1", now: NOW });
    const confirmed = await confirmInspectionBooking(db, guest, { requestId: request.id, slotId: slots[0]!.id, expectedQuoteVersion: request.quote!.quoteVersion, sourceEventId: "confirm-1", traceId: "trace:2", now: NOW });
    await submitInspectionReport(db, inspector, {
      bookingId: confirmed.booking.id, summary: "Checked", findings: "All good", checklist: {}, sourceEventId: "report-1", traceId: "trace:3", now: "2026-08-10T12:00:00.000Z",
    });

    const dispute = await disputeInspection(db, guest, {
      bookingId: confirmed.booking.id, reason: "the_report_was_wrong", details: "The bathroom is not as described.",
      sourceEventId: "dispute-1", traceId: "trace:4", now: "2026-08-10T13:00:00.000Z",
    });
    assert.equal(dispute.status, "open");
    const report = await db.queryOne<{ reason: string; status: string }>("SELECT reason, status FROM homes_listing_reports WHERE id = $1", [dispute.reportId]);
    assert.equal(report?.status, "open");
    assert.match(report?.reason ?? "", /inspection_dispute/);

    const staff = await createUser(db, { phoneNumber: "+2348000000513", roles: ["ops_admin"], name: "Emeka Nwosu" });
    const staffActor = { userId: staff.id, role: "ops_admin" as const, tenantId: TENANT, phoneNumber: staff.phoneNumber, sessionId: "staff-dispute-follow-up" };
    const reason = "Rehearsal only. Please clarify water reliability; no property approval.";
    const escalatedAt = new Date().toISOString();
    const escalation = { actor: staffActor, reportId: dispute.reportId, outcome: "escalated" as const, outcomeReason: reason,
      sourceEventId: "staff-escalates-dispute", traceId: "dispute-follow-up", now: escalatedAt };
    await assert.rejects(() => resolveAbuseReport(db, escalation), /Review and agree to share/);
    assert.equal((await listAbuseReports(db, staffActor)).find(row => row.id === dispute.reportId)?.escalation, undefined);
    const shared = await stageStaffOperation(db, staffActor, { actionType: "resolve_abuse_report", subjectId: dispute.reportId, reason,
      options: { outcome: "escalated", shareFollowup: "true" }, now: escalatedAt, expiresAt: new Date(Date.parse(escalatedAt) + 600_000).toISOString() });
    await confirmStaffOperation(db, staffActor, { actionType: "resolve_abuse_report", subjectId: dispute.reportId, token: shared.token,
      sourceEventId: "staff-escalates-dispute", traceId: "dispute-follow-up", now: escalatedAt });
    assert.equal((await listAbuseReports(db, staffActor)).find(row => row.id === dispute.reportId)?.inspectionDispute?.requestId, request.id);
    const support = await createUser(db, { phoneNumber: "+2348000000514", roles: ["support_admin"], name: "Zainab Yusuf" });
    const supportReports = await listAbuseReports(db, { userId: support.id, role: "support_admin", tenantId: TENANT, phoneNumber: support.phoneNumber, sessionId: "support-dispute-follow-up" });
    assert.deepEqual(supportReports.find(row => row.id === dispute.reportId)?.inspectionDispute, {}, "support must not be offered an unauthorised private-inspection action");
    for (const participant of [guest, inspector]) {
      const saved = await getInspectionRequest(db, participant, request.id);
      assert.deepEqual(saved.disputeReview, { status: "reviewing", reason, escalatedAt, updatedAt: escalatedAt });
      assert.equal("actorUserId" in saved.disputeReview!, false);
    }
    await resolveAbuseReport(db, { actor: staffActor, reportId: dispute.reportId, outcome: "resolved", outcomeReason: "Private staff investigation note.",
      sourceEventId: "staff-final-dispute", traceId: "dispute-follow-up", now: new Date(Date.parse(escalatedAt) + 60_000).toISOString() });
    const decided = await getInspectionRequest(db, guest, request.id);
    assert.equal(decided.disputeReview?.status, "resolved");
    assert.equal(decided.disputeReview?.reason, undefined, "internal staff decision notes must not become a participant message");

    const otherParticipant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000512", now: NOW });
    const otherGuest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: otherParticipant.id });
    await assert.rejects(() => listInspectionEvidence(db, otherGuest, request.id), /cannot see this inspection evidence/);
    await assert.rejects(() => getInspectionRequest(db, otherGuest, request.id), /cannot see this inspection request/);
    const seen = await listInspectionRequests(db, otherGuest);
    assert.deepEqual(seen, []);
  } finally {
    await db.close();
  }
});

test("duplicate and identity signals need a person and never ban a listing", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const first = await seedListing(db, "+2348000000601", "Gwarinpa, Abuja");
    const second = await seedListing(db, "+2348000000602", "Gwarinpa, Abuja");
    const { staff } = await seedAgent(db, { phone: "+2348000000610", name: "Femi Inspector", city: "Abuja", serviceArea: "Abuja" });

    const signals = await evaluateListingRiskSignals(db, { tenantId: TENANT, listingId: second.id, now: NOW });
    const kinds = signals.map((signal) => signal.kind);
    assert.ok(kinds.includes("duplicate_listing"), "the same rent and area in one place is a signal to review");
    assert.ok(kinds.includes("identity_unverified"), "an owner with no identity check is a signal to review");

    const stillPublished = await db.queryOne<{ status: string }>("SELECT status FROM homes_listings WHERE id = $1", [second.id]);
    assert.equal(stillPublished?.status, "published", "a signal never withdraws a listing by itself");

    const guestParticipant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000611", now: NOW });
    const guest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: guestParticipant.id });
    await assert.rejects(
      () => reviewListingRiskSignal(db, guest, { signalId: signals[0]!.id, decision: "dismissed", sourceEventId: "dismiss-1" }),
      /limited to Homes staff/,
    );

    const dismissed = await reviewListingRiskSignal(db, staff, { signalId: signals[0]!.id, decision: "dismissed", note: "Different flats", sourceEventId: "dismiss-1", now: NOW });
    assert.equal(dismissed.status, "dismissed");

    const queue = await listOperationsReviewQueue(db, staff);
    assert.ok(queue.openSignals.every((signal) => signal.id !== dismissed.id));

    const check = await recordIdentityCheck(db, staff, {
      participantId: guestParticipant.id, level: "phone_linked", method: "whatsapp_link", evidenceReference: "ops-ticket-88",
      status: "verified", sourceEventId: "identity-1", now: NOW,
    });
    assert.equal(check.status, "verified");
    assert.equal(check.evidenceReference, "ops-ticket-88", "only a staff reference is kept, never an identity document");
    const stored = await db.queryOne<Record<string, unknown>>("SELECT * FROM homes_identity_checks WHERE id = $1", [check.id]);
    assert.equal(Object.keys(stored ?? {}).some((column) => /document_number|passport|nin|secret/i.test(column)), false);

    const trust = await getListingTrustSummary(db, { tenantId: TENANT, listingId: first.id, now: NOW, includeReview: true });
    assert.equal(trust.verification.state, "unverified");
    assert.equal(trust.reputation.publishedListings, 1);
    assert.ok((trust.review?.openSignals ?? 0) >= 0);
  } finally {
    await db.close();
  }
});

test("the feature route surface keeps tenants and guests apart", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, "+2348000000701", "Gwarinpa, Abuja");
    const { agent } = await seedAgent(db, { phone: "+2348000000710", name: "Grace Inspector", city: "Abuja", serviceArea: "Abuja" });
    const guestParticipant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000000711", now: NOW });

    const agents = await handleInspectionTrustRequest(db, new Request(`http://local/api/homes/inspection-trust/listings/${listing.id}/agents`), {
      actor: { tenantId: TENANT, participantId: guestParticipant.id },
    });
    assert.equal(agents?.status, 200);
    const body = (await agents!.json()) as { agents: { id: string }[] };
    assert.equal(body.agents[0]?.id, agent.id);

    const other = await handleInspectionTrustRequest(db, new Request("http://local/api/homes/inspection-trust/listings/00000000-0000-0000-0000-000000000000/agents"), {
      actor: { tenantId: TENANT, participantId: guestParticipant.id },
    });
    assert.equal(other?.status, 404);

    const notMine = await handleInspectionTrustRequest(db, new Request("http://local/api/homes/inspection-trust/operations/queue"), {
      actor: { tenantId: TENANT, participantId: guestParticipant.id },
    });
    assert.equal(notMine?.status, 403);

    const otherTenant = await handleInspectionTrustRequest(db, new Request(`http://local/api/homes/inspection-trust/listings/${listing.id}/agents`), {
      actor: { tenantId: "another-tenant", participantId: guestParticipant.id },
    });
    assert.equal(otherTenant?.status, 401, "a participant from another tenant is not signed in for this tenant");

    const untouched = await handleInspectionTrustRequest(db, new Request("http://local/api/homes/inspection-trust/requests"), {
      actor: { tenantId: TENANT, participantId: guestParticipant.id },
    });
    assert.equal(untouched?.status, 200);
  } finally {
    await db.close();
  }
});
