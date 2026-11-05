import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import {
  cancelInspectionBooking, confirmInspectionBooking, requestInspection, rescheduleInspectionBooking,
  resolveInspectionActor, submitInspectionEvidence, submitInspectionReport, recordIdentityCheck,
  publishInspectionAgentSlots, getListingTrustSummary, createInspectionTrustStaffPort,
  getInspectionRequest, getInspectionBooking, listInspectionRequests,
  evaluateListingRiskSignals, reviewListingRiskSignal,
} from "../src/homes/mobile-inspection-trust/index";
import { NOW, seedAgent, seedListing, TENANT } from "./homes-mobile-inspection-trust-fixture";

async function setup() {
  const db = openTestDatabase();
  await runMigrations(db);
  const listing = await seedListing(db, "+2348000010001", "Gwarinpa, Abuja");
  const supply = await seedAgent(db, { phone: "+2348000010010", name: "Test inspector", city: "Abuja", serviceArea: "Abuja" });
  const participant = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000010011", now: NOW });
  const guest = await resolveInspectionActor(db, { tenantId: TENANT, participantId: participant.id });
  const inspector = await resolveInspectionActor(db, { tenantId: TENANT, participantId: supply.participant.id });
  const request = await requestInspection(db, guest, { listingId: listing.id, agentId: supply.agent.id, scope: "Check condition", sourceEventId: "request-1", traceId: "test", now: NOW });
  const confirmation = { requestId: request.id, slotId: supply.slots[0]!.id, expectedQuoteVersion: 1, sourceEventId: "confirm-1", traceId: "test", now: NOW };
  return { db, listing, ...supply, guest, inspector, request, confirmation };
}

test("confirmation rechecks current supply and visit approval, and safely replays", async () => {
  const s = await setup();
  const { db, agent, listing, guest, confirmation } = s;
  try {
    for (const mutation of [
      "status = 'paused'", "approved_at = '2027-01-01T00:00:00.000Z'",
      "approval_expires_at = '2026-08-01T00:00:00.000Z'", "approval_expires_at = '2026-08-09T00:00:00.000Z'",
      "city = 'Kano', service_area = 'Kano'",
    ]) {
      await db.execute(`UPDATE homes_inspection_agents SET ${mutation} WHERE id = $1`, [agent.id]);
      await assert.rejects(() => confirmInspectionBooking(db, guest, confirmation), /agent.*(eligible|approval)/i);
      await db.execute("UPDATE homes_inspection_agents SET status = 'active', approved_at = '2026-08-01T09:00:00.000Z', approval_expires_at = '2027-08-01T09:00:00.000Z', city = 'Abuja', service_area = 'Abuja' WHERE id = $1", [agent.id]);
    }
    await db.execute("UPDATE homes_listings SET status = 'withdrawn' WHERE id = $1", [listing.id]);
    await assert.rejects(() => confirmInspectionBooking(db, guest, confirmation), /listing.*available/i);
    await db.execute("UPDATE homes_listings SET status = 'published' WHERE id = $1", [listing.id]);
    const confirmed = await confirmInspectionBooking(db, guest, confirmation);
    const retry = await confirmInspectionBooking(db, guest, confirmation);
    assert.deepEqual(retry, confirmed);
    await assert.rejects(() => confirmInspectionBooking(db, guest, { ...confirmation, slotId: s.slots[1]!.id }), /key.*different/i);

    const move = { bookingId: confirmed.booking.id, slotId: s.slots[1]!.id, sourceEventId: "move-1", traceId: "test", now: NOW };
    const moved = await rescheduleInspectionBooking(db, guest, move);
    await rescheduleInspectionBooking(db, guest, { ...move, slotId: s.slots[2]!.id, sourceEventId: "move-2" });
    assert.deepEqual(await rescheduleInspectionBooking(db, guest, move), moved, "retry returns original outcome");
    assert.equal((await db.queryOne<{ slot_id: string }>("SELECT slot_id FROM homes_inspection_bookings WHERE id = $1", [confirmed.booking.id]))!.slot_id, s.slots[2]!.id, "old retry cannot undo a newer move");
    const cancellation = { bookingId: confirmed.booking.id, expectedCancellationFeeMinorUnits: 0, sourceEventId: "cancel-1", traceId: "test", now: NOW };
    const cancelled = await cancelInspectionBooking(db, guest, cancellation);
    assert.deepEqual(await cancelInspectionBooking(db, guest, cancellation), cancelled);
    assert.equal(cancelled.cancellationFeeAppliedMinorUnits, 0);
  } finally { await db.close(); }
});

test("reports require a started visit, live authority and unchanged captured listing evidence", async () => {
  const s = await setup();
  const { db, guest, inspector, confirmation, listing, staff } = s;
  try {
    const { booking } = await confirmInspectionBooking(db, guest, confirmation);
    const report = { bookingId: booking.id, summary: "Inspected", findings: "Condition checked", checklist: { water: "checked" }, sourceEventId: "report-1", traceId: "test", now: NOW };
    await assert.rejects(() => submitInspectionReport(db, inspector, report), /not started/);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_verification_reviews"))!.count), 0);
    const media = await db.queryOne<{ id: string }>("SELECT id FROM homes_listing_media WHERE listing_id = $1 LIMIT 1", [listing.id]);
    const evidence = { bookingId: booking.id, kind: "photo" as const, listingMediaId: media!.id, sourceEventId: "photo-1", traceId: "test", now: "2026-08-10T10:00:00.000Z" };
    await db.execute("UPDATE homes_inspection_agents SET status = 'paused' WHERE id = $1", [s.agent.id]);
    await assert.rejects(() => getInspectionRequest(db, inspector, s.request.id), /approval.*active/);
    await assert.rejects(() => getInspectionBooking(db, inspector, booking.id), /approval.*active/);
    await assert.rejects(() => listInspectionRequests(db, inspector), /approval.*active/);
    await assert.rejects(() => submitInspectionEvidence(db, inspector, evidence), /approval.*active/);
    await db.execute("UPDATE homes_inspection_agents SET status = 'active', approval_expires_at = '2026-08-09T00:00:00.000Z' WHERE id = $1", [s.agent.id]);
    await assert.rejects(() => submitInspectionReport(db, inspector, { ...report, now: evidence.now }), /approval.*active/);
    await db.execute("UPDATE homes_inspection_agents SET approval_expires_at = '2027-08-01T09:00:00.000Z' WHERE id = $1", [s.agent.id]);
    await submitInspectionEvidence(db, inspector, evidence);
    await db.execute("UPDATE homes_listings SET version = version + 1 WHERE id = $1", [listing.id]);
    await assert.rejects(() => submitInspectionReport(db, inspector, { ...report, now: evidence.now }), /listing changed/i);
    await db.execute("UPDATE homes_listings SET version = version - 1 WHERE id = $1", [listing.id]);
    await submitInspectionReport(db, inspector, { ...report, now: "2026-08-10T11:00:00.000Z" });
    await assert.rejects(() => submitInspectionEvidence(db, inspector, { ...evidence, sourceEventId: "photo-after-report" }), /closed/);
    const port = createInspectionTrustStaffPort(db);
    const pending = await port.getListingTrustEvidence({ tenantId: TENANT, listingId: listing.id, listingVersion: listing.version });
    assert.equal(pending!.verifiedBadgeStatus, "pending_review");
    assert.equal(pending!.evidenceMediaCount, 1);
    await assert.rejects(() => port.reviewVerifiedBadge({ tenantId: TENANT, listingId: listing.id, listingVersion: listing.version, actorUserId: "test-staff", decision: "approve_verified", reason: "Missing expiry", sourceEventId: "review-without-expiry", traceId: "test", now: "2026-08-10T12:00:00.000Z" }), /expiry.*future/);
    const reviewed = await port.reviewVerifiedBadge({ tenantId: TENANT, listingId: listing.id, listingVersion: listing.version, actorUserId: "test-staff", decision: "approve_verified", reason: "Evidence checked", sourceEventId: "review-1", traceId: "test", expiresAt: "2027-01-01T00:00:00.000Z", now: "2026-08-10T12:00:00.000Z" });
    assert.equal(reviewed.verifiedBadgeStatus, "verified");
    await db.execute("UPDATE homes_listings SET version = version + 1 WHERE id = $1", [listing.id]);
    assert.equal((await getListingTrustSummary(db, { tenantId: TENANT, listingId: listing.id, now: "2026-08-10T13:00:00.000Z" })).verification.state, "expired");
    await assert.rejects(() => port.reviewVerifiedBadge({ tenantId: TENANT, listingId: listing.id, listingVersion: listing.version, actorUserId: "test-staff", decision: "approve_verified", reason: "stale", sourceEventId: "review-2", traceId: "test" }), /listing changed/i);

    const identity = { participantId: s.participant.id, level: "phone_linked" as const, method: "staff_review", evidenceReference: "staff-case-1", status: "verified" as const, sourceEventId: "identity-1", now: NOW };
    const first = await recordIdentityCheck(db, staff, identity);
    const revoked = await recordIdentityCheck(db, staff, { ...identity, expectedVersion: first.version, status: "revoked", sourceEventId: "identity-2" });
    assert.equal(revoked.version, 2);
    assert.deepEqual(await recordIdentityCheck(db, staff, identity), first);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM homes_identity_checks WHERE id = $1", [first.id]))!.status, "revoked");
    await assert.rejects(() => recordIdentityCheck(db, staff, { ...identity, expectedVersion: 1, sourceEventId: "identity-3" }), /identity check changed/);
  } finally { await db.close(); }
});

test("overlapping slots and racing evidence closure are serialized", async () => {
  const s = await setup();
  try {
    await assert.rejects(() => publishInspectionAgentSlots(s.db, s.staff, { agentId: s.agent.id, slots: [{ startsAt: "2026-08-10T10:00:00.000Z", endsAt: "2026-08-10T12:00:00.000Z" }], now: NOW }), /overlaps/);
    const { booking } = await confirmInspectionBooking(s.db, s.guest, s.confirmation);
    const outcomes = await Promise.allSettled([
      submitInspectionEvidence(s.db, s.inspector, { bookingId: booking.id, kind: "note", notes: "Condition checked", sourceEventId: "race-evidence", traceId: "test", now: "2026-08-10T11:00:00.000Z" }),
      submitInspectionReport(s.db, s.inspector, { bookingId: booking.id, summary: "Inspected", findings: "Condition checked", checklist: { water: "checked" }, sourceEventId: "race-report", traceId: "test", now: "2026-08-10T11:00:00.000Z" }),
    ]);
    assert.equal(outcomes[1]!.status, "fulfilled");
    if (outcomes[0]!.status === "rejected") assert.match(String(outcomes[0]!.reason), /closed/);
    await assert.rejects(() => submitInspectionEvidence(s.db, s.inspector, { bookingId: booking.id, kind: "note", notes: "After closure", sourceEventId: "late-evidence", traceId: "test", now: "2026-08-10T11:00:01.000Z" }), /closed/);
  } finally { await s.db.close(); }
});

test("trust signals match actual apartment types, identity expiry and replayed staff decisions", async () => {
  const s = await setup();
  try {
    const other = await seedListing(s.db, "+2348000010020", "Gwarinpa, Abuja");
    await s.db.execute("UPDATE homes_listings SET apartment_type = 'Studio apartment' WHERE id = $1", [other.id]);
    const different = await evaluateListingRiskSignals(s.db, { tenantId: TENANT, listingId: other.id, now: NOW });
    assert.ok(!different.some(signal => signal.kind === "duplicate_listing"), "different types must not be described as the same type");
    const media = different.find(signal => signal.kind === "duplicate_media")!;
    assert.ok(media, "shared fixture bytes are a real media-review signal");
    const decision = { signalId: media.id, decision: "confirmed" as const, sourceEventId: "signal-A", now: NOW };
    const original = await reviewListingRiskSignal(s.db, s.staff, decision);
    await reviewListingRiskSignal(s.db, s.staff, { ...decision, decision: "dismissed", sourceEventId: "signal-B" });
    assert.deepEqual(await reviewListingRiskSignal(s.db, s.staff, decision), original);
    assert.equal((await s.db.queryOne<{ status: string }>("SELECT status FROM homes_listing_risk_signals WHERE id = $1", [media.id]))!.status, "dismissed");
    await recordIdentityCheck(s.db, s.staff, { participantId: s.listing.ownerParticipantId, level: "phone_linked", method: "staff_review", evidenceReference: "test-reference", status: "verified", expiresAt: "2026-08-04T10:00:00.000Z", sourceEventId: "identity-expiry", now: NOW });
    const at = "2026-08-05T10:00:00.000Z";
    const signals = await evaluateListingRiskSignals(s.db, { tenantId: TENANT, listingId: s.listing.id, now: at });
    assert.ok(signals.some(signal => signal.kind === "identity_unverified"));
    const trust = await getListingTrustSummary(s.db, { tenantId: TENANT, listingId: s.listing.id, now: at });
    assert.equal(trust.identity.status, "expired");
    assert.ok(!("upheldReports" in trust.reputation), "a resolved complaint cannot be advertised as upheld");
  } finally { await s.db.close(); }
});
