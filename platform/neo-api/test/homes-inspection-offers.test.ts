import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { getOrCreateHomesParticipant } from "../src/homes/homes-listings";
import { registerInspectionAgent, publishInspectionAgentSlots } from "../src/homes/mobile-inspection-trust/agents";
import { resolveInspectionActor } from "../src/homes/mobile-inspection-trust/authorization";
import { applyToInspect, inspectionProviderProfile, saveProviderPreferences, reviewInspectionApplication } from "../src/homes/mobile-inspection-trust/providers";
import { inspectionAlertRecipients, nearbyInspectionRequests, requireInspectionOpportunity, submitInspectionOffer, selectInspectionOffer, listInspectionOffers, withdrawInspectionOffer } from "../src/homes/mobile-inspection-trust/offers";
import { getInspectionRequest, requestInspection, cancelInspectionBooking, inspectionAssignmentDetails, rescheduleInspectionBooking } from "../src/homes/mobile-inspection-trust/requests";
import { inspectionListingContext, saveInspectionArrangement } from "../src/homes/mobile-inspection-trust/arrangements";
import { confirmInspectionBank, resolveInspectionBank, inspectionBankDetails } from "../src/homes/mobile-inspection-trust/banking";
import { startInspectionSandboxPayment, simulateInspectionCallback, applyInspectionSandboxCallback, inspectionPaymentSummary } from "../src/homes/mobile-inspection-trust/payments";
import { queueInspectionOpportunityAlerts } from "../src/homes/mobile-inspection-trust/alerts";
import { authorizeHomesNotificationTarget } from "../src/homes/mobile-privacy-notifications/targets";
import { createHomesSandboxPushProvider, deliverHomesDeviceNotifications, updateHomesNotificationPreference } from "../src/homes/mobile-privacy-notifications/notifications";
import { seedAgent, seedListing, TENANT } from "./homes-mobile-inspection-trust-fixture";

process.env.APP_ENV = "test";
process.env.DATABASE_URL = process.env.NEO_TEST_POSTGRES_URL ?? process.env.POSTGRES_DATABASE_URL;
process.env.MOCK_PAYMENT_PROVIDER = "true";
process.env.HOMES_INSPECTION_SANDBOX_SECRET = "controlled-inspection-test-secret-at-least-32";
const key = (value: string) => ({ sourceEventId: value, traceId: value });
const future = (days: number, hours = 12) => { const date = new Date(); date.setUTCDate(date.getUTCDate() + days); date.setUTCHours(hours, 0, 0, 0); return date.toISOString(); };

async function fixture() {
  const db = openTestDatabase();
  await runMigrations(db);
  const listing = await seedListing(db, "+2348000008801", "Gwarinpa, Abuja");
  await db.execute("UPDATE homes_listings SET expires_at=$1 WHERE id=$2", [future(30), listing.id]);
  const person = await getOrCreateHomesParticipant(db, { tenantId: TENANT, phoneNumber: "+2348000008802" });
  const renter = await resolveInspectionActor(db, { tenantId: TENANT, participantId: person.id });
  const a = await seedAgent(db, { phone: "+2348000008803", name: "Amina Test Inspector", city: "Abuja", serviceArea: "Gwarinpa, Abuja" });
  const b = await seedAgent(db, { phone: "+2348000008804", name: "Bola Test Inspector", city: "Abuja", serviceArea: "Gwarinpa, Abuja" });
  const providerA = await resolveInspectionActor(db, { tenantId: TENANT, participantId: a.participant.id });
  const providerB = await resolveInspectionActor(db, { tenantId: TENANT, participantId: b.participant.id });
  for (const actor of [providerA, providerB]) await saveProviderPreferences(db, actor, { available: true, alerts: true, areas: ["Gwarinpa, Abuja"], version: 0, ...key(`settings:${actor.participantId}`) });
  const request = await requestInspection(db, renter, { listingId: listing.id, scope: "Check water and damp", note: "Private access note, never broadcast", preferredStart: future(1, 8), preferredEnd: future(2, 20), ...key("request") });
  const offer = (requestId: string, fee: number, day = 1) => ({ requestId, expectedVersion: 0, feeMinorUnits: fee, includes: "Room condition, water and dated photos", startsAt: future(day, 10), endsAt: future(day, 12), reportDueAt: future(day, 18),
    expenseMinorUnits: 0, expenseDescription: "None", cancellationWindowHours: 24, cancellationFeeMinorUnits: 0, refundTerms: "No cancellation fee. Payment/refund handling needs approved recipient terms.", expiresAt: future(1, 7), confirmed: true });
  return { db, listing, renter, providerA, providerB, a, b, request, offer };
}

test("two providers quote different immutable fees; atomic selection books one inspector and private offers remain owned", async () => {
  const f = await fixture();
  const concurrent = openDatabase(testPostgresDatabaseUrl(), { schema: (await f.db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name });
  try {
    const opportunities = await nearbyInspectionRequests(f.db, f.providerA);
    assert.equal(opportunities.length, 1);
    assert.deepEqual(Object.keys(opportunities[0]!).sort(), ["apartmentType", "area", "budgetMinorUnits", "checks", "id", "listingId", "preferredEnd", "preferredStart", "service", "version"]);
    assert.ok(!JSON.stringify(opportunities).includes("Private access"));
    const first = await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2_000_000), ...key("offer-a") });
    const second = await submitInspectionOffer(f.db, f.providerB, { ...f.offer(f.request.id, 3_000_000, 2), ...key("offer-b") });
    const offers = await listInspectionOffers(f.db, f.renter, f.request.id);
    assert.deepEqual(offers.map(o => o.fee_minor_units).sort(), [2_000_000, 3_000_000]);
    assert.ok(offers.every(o => o.approved && o.rating.count === 0 && o.rating.average === null));
    await registerInspectionAgent(f.db, f.a.staff, { participantId: f.a.participant.id, displayName: "Amina Test Inspector", city: "Abuja", serviceArea: "Gwarinpa, Abuja", services: ["listing_inspection"], inspectionFeeMinorUnits: 9_000_000, cancellationWindowHours: 48,
      scopeSummary: "Changed profile price", approvalReference: "controlled-review", approvedAt: "2026-08-01T00:00:00.000Z", approvalExpiresAt: "2027-08-01T00:00:00.000Z" });
    assert.equal((await listInspectionOffers(f.db, f.renter, f.request.id)).find(o => o.id === first.offerId)?.fee_minor_units, 2_000_000);
    await assert.rejects(() => f.db.execute("UPDATE homes_inspection_offers SET fee_minor_units=1 WHERE id=$1", [first.offerId]), /immutable/);
    const selections = await Promise.allSettled([first, second].map((o, index) => selectInspectionOffer(index ? concurrent : f.db, f.renter, { requestId: f.request.id, offerId: o.offerId, expectedOfferVersion: 1, expectedRequestVersion: 1, confirmed: true, ...key(`select:${index}`) })));
    assert.equal(selections.filter(r => r.status === "fulfilled").length, 1);
    const selected = (await getInspectionRequest(f.db, f.renter, f.request.id));
    assert.equal(selected.status, "confirmed");
    assert.equal((await f.db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_inspection_bookings WHERE request_id=$1", [f.request.id]))?.count, 1);
    const states = await listInspectionOffers(f.db, f.renter, f.request.id);
    assert.deepEqual(states.map(o => o.status).sort(), ["not_selected", "selected"]);
    await assert.rejects(() => listInspectionOffers(f.db, f.providerA, f.request.id), /cannot see|Only the renter/);
    const paused = await inspectionProviderProfile(f.db, f.providerA);
    await saveProviderPreferences(f.db, f.providerA, { ...paused.preferences, available: false, alerts: false, ...key("pause") });
    assert.deepEqual(await nearbyInspectionRequests(f.db, f.providerA), []);
    assert.equal((await listInspectionOffers(f.db, f.providerA)).length, 1, "pausing does not remove offer or outcome");
    const booking = await f.db.queryOne<{ id: string }>("SELECT id FROM homes_inspection_bookings WHERE request_id=$1", [f.request.id]);
    await cancelInspectionBooking(f.db,f.renter,{ bookingId: booking!.id, expectedCancellationFeeMinorUnits: 0, ...key("cancel-unpaid-booking") });
    const closedPayment = await inspectionPaymentSummary(f.db,f.renter,f.request.id);
    assert.deepEqual(closedPayment.actions,{ startPayment:false,confirmPayment:false,refundPayment:false });
    assert.match(closedPayment.blockedReason!,/booking cannot be paid/);
  } finally { await concurrent.close(); await f.db.close(); }
});

test("approval, areas, revisions, expiry, self dealing and withdrawal guard new work", async () => {
  const f = await fixture();
  try {
    const profile = await inspectionProviderProfile(f.db, f.providerA);
    await saveProviderPreferences(f.db, f.providerA, { ...profile.preferences, areas: [], ...key("no-areas") });
    assert.deepEqual(await nearbyInspectionRequests(f.db, f.providerA), []);
    await assert.rejects(() => submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 1), ...key("out-of-area") }), /not open/);
    await saveProviderPreferences(f.db, f.providerA, { ...profile.preferences, version: 2, ...key("restore-area") });
    const a = await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 1), ...key("initial") });
    await assert.rejects(() => submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2), ...key("duplicate") }), /changed/);
    const revised = await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2), expectedVersion: a.version, ...key("revised") });
    assert.deepEqual((await listInspectionOffers(f.db, f.providerA)).map(o => o.status).sort(), ["revised", "submitted"]);
    await assert.rejects(() => selectInspectionOffer(f.db, f.renter, { requestId: f.request.id, offerId: a.offerId, expectedOfferVersion: 1, expectedRequestVersion: 1, confirmed: true, ...key("old-offer") }), /changed|expired/);
    await withdrawInspectionOffer(f.db, f.providerA, { offerId: revised.offerId, confirmed: true, ...key("withdraw") });
    await f.db.execute("UPDATE homes_inspection_agents SET approval_expires_at=$1 WHERE id=$2", [new Date().toISOString(), f.b.agent.id]);
    assert.deepEqual(await nearbyInspectionRequests(f.db, f.providerB), []);
    const self = await requestInspection(f.db, f.providerA, { listingId: f.listing.id, scope: "Self request", ...key("self-request") });
    await assert.rejects(() => submitInspectionOffer(f.db, f.providerA, { ...f.offer(self.id, 100), ...key("self-offer") }), /not open/);
    const applicant = await getOrCreateHomesParticipant(f.db, { tenantId: TENANT, phoneNumber: "+2348000008805" });
    const actor = await resolveInspectionActor(f.db, { tenantId: TENANT, participantId: applicant.id });
    const applied = await applyToInspect(f.db, actor, { displayName: "Chidi Controlled Applicant", experience: "Supplied test experience", ...key("apply") });
    assert.equal(applied.approved, false); assert.equal(applied.application?.status, "awaiting_approval");
    await assert.rejects(() => reviewInspectionApplication(f.db, actor, { applicationId: applied.application!.id, decision: "approve", approvalReference: "fake", approvalExpiresAt: future(30), ...key("self-approve") }), /limited to Homes staff/);
    await saveProviderPreferences(f.db, actor, { available: true, alerts: false, areas: ["Gwarinpa, Abuja"], version: 0, ...key("applicant-areas") });
    await reviewInspectionApplication(f.db, f.a.staff, { applicationId: applied.application!.id, decision: "approve", approvalReference: "controlled-review", approvalExpiresAt: future(30), ...key("staff-approve") });
    assert.ok((await inspectionProviderProfile(f.db, actor)).approved);
    const newAgent = await f.db.queryOne<{ id: string }>("SELECT id FROM homes_inspection_agents WHERE participant_id=$1", [actor.participantId]);
    await assert.rejects(() => requestInspection(f.db, f.renter, { listingId: f.listing.id, agentId: newAgent!.id, scope: "Check water", ...key("no-zero-profile-quote") }), /quotes each request/);
    await assert.rejects(() => inspectionAssignmentDetails(f.db, f.a.staff, f.request.id, newAgent!.id), /submitted provider offer/);
  } finally { await f.db.close(); }
});

test("a disclosed viewing fee remains separate and an included fee cannot become a second collection", async () => {
  const f = await fixture();
  try {
    const owner = await resolveInspectionActor(f.db, { tenantId: TENANT, participantId: f.listing.ownerParticipantId });
    const stored = await f.db.queryOne<{ rental_costs_json: string }>("SELECT rental_costs_json FROM homes_listings WHERE id=$1", [f.listing.id]);
    const costs = JSON.parse(stored!.rental_costs_json);
    const viewingPolicy = await f.db.queryOne<{ id: string; version: number; display_name: string }>("SELECT id,version,display_name FROM homes_rental_fee_types WHERE inspection_access=TRUE AND active=TRUE LIMIT 1");
    const otherPolicy = await f.db.queryOne<{ id: string; version: number; display_name: string }>("SELECT id,version,display_name FROM homes_rental_fee_types WHERE inspection_access=FALSE AND active=TRUE ORDER BY id LIMIT 1");
    costs.charges.push({ feeTypeId: otherPolicy!.id, feePolicyVersion: otherPolicy!.version, label: otherPolicy!.display_name, amountMinorUnits: 50_000, inclusion: "included", refundable: false });
    const wrongIndex = costs.charges.length - 1;
    costs.charges.push({ feeTypeId: viewingPolicy!.id, feePolicyVersion: viewingPolicy!.version, label: viewingPolicy!.display_name, amountMinorUnits: 500_000, inclusion: "included", refundable: false });
    await f.db.execute("UPDATE homes_listings SET rental_costs_json=$1 WHERE id=$2", [JSON.stringify(costs), f.listing.id]);
    const context = await inspectionListingContext(f.db, owner, f.listing.id);
    await assert.rejects(() => saveInspectionArrangement(f.db, owner, { listingId: f.listing.id, expectedVersion: 0, expectedListingVersion: context.listingVersion, available: true, accessNote: "Private access instruction", viewingChargeIndex: wrongIndex, confirmed: true, ...key("not-a-viewing-fee") }), /viewing fee/);
    await saveInspectionArrangement(f.db, owner, { listingId: f.listing.id, expectedVersion: 0, expectedListingVersion: context.listingVersion, available: true, accessNote: "Private access instruction", viewingChargeIndex: costs.charges.length - 1, confirmed: true, ...key("viewing-arrangement") });
    const renterView = await inspectionListingContext(f.db, f.renter, f.listing.id);
    assert.equal(renterView.viewingFee?.amountMinorUnits, 500_000);
    assert.equal(renterView.viewingFee?.dueNowMinorUnits, 0);
    assert.equal(renterView.viewingFee?.collectionEnabled, false);
    assert.match(renterView.viewingFee!.reason, /included in Total package/);
    assert.ok(!JSON.stringify(renterView).includes("Private access instruction"));
    await f.db.execute("UPDATE homes_listings SET version=version+1 WHERE id=$1", [f.listing.id]);
    const stale = await inspectionListingContext(f.db, f.renter, f.listing.id);
    assert.equal(stale.arrangements?.available, false);
    assert.equal(stale.viewingFee, null, "changed rental costs cannot silently relabel the old viewing fee");
  } finally { await f.db.close(); }
});

test("matching opportunity discovery continues past a full page of unsuitable requests", async () => {
  const f = await fixture();
  try {
    await f.db.execute(`INSERT INTO homes_inspection_requests(id,tenant_id,listing_id,listing_version,requester_participant_id,status,scope,source_event_id,created_at,updated_at)
      SELECT 'unsuitable-'||n,tenant_id,listing_id,listing_version,$2,'pending_assignment',scope,'unsuitable-'||n,$3,$3
      FROM homes_inspection_requests CROSS JOIN generate_series(1,101) n WHERE id=$1`, [f.request.id,f.providerA.participantId,new Date(Date.now()+1000).toISOString()]);
    assert.deepEqual((await nearbyInspectionRequests(f.db, f.providerA)).map(request => request.id), [f.request.id]);
  } finally { await f.db.close(); }
});

test("offer time revisions release only their own unused slots and preserve all historical times", async () => {
  const f = await fixture();
  try {
    const first = await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2_000_000), ...key("slot-first") });
    const revised = await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2_100_000), startsAt: future(1,11), endsAt: future(1,13), expectedVersion: first.version, ...key("slot-overlap-revision") });
    const duration = await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2_200_000), startsAt: future(1,11), endsAt: future(1,14), expectedVersion: revised.version, ...key("slot-duration-revision") });
    await withdrawInspectionOffer(f.db, f.providerA, { offerId: duration.offerId, confirmed: true, ...key("slot-withdraw") });
    await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2_300_000), startsAt: future(1,12), endsAt: future(1,15), expectedVersion: duration.version, ...key("slot-after-withdrawal") });
    const history = await listInspectionOffers(f.db, f.providerA);
    assert.deepEqual(history.slice().sort((a,b) => a.version-b.version).map(o => [o.starts_at,o.ends_at]), [
      [future(1,10),future(1,12)],[future(1,11),future(1,13)],[future(1,11),future(1,14)],[future(1,12),future(1,15)],
    ]);
    const staffSlot = (await publishInspectionAgentSlots(f.db, f.a.staff, { agentId: f.b.agent.id, slots: [{ startsAt: future(1,16), endsAt: future(1,17) }] }))[0]!;
    const usingStaffSlot = await submitInspectionOffer(f.db, f.providerB, { ...f.offer(f.request.id, 1_000_000), startsAt: future(1,16), endsAt: future(1,17), ...key("staff-slot-offer") });
    await withdrawInspectionOffer(f.db, f.providerB, { offerId: usingStaffSlot.offerId, confirmed: true, ...key("staff-slot-withdraw") });
    assert.equal((await f.db.queryOne<{ status: string }>("SELECT status FROM homes_inspection_agent_slots WHERE id=$1", [staffSlot.id]))?.status, "open", "withdrawing an offer never removes staff-published availability");
  } finally { await f.db.close(); }
});

test("offer-backed rescheduling preserves the report deadline and remains payable in sandbox", async () => {
  const f = await fixture();
  try {
    const offered = await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2_000_000), ...key("reschedule-offer") });
    const selected = await selectInspectionOffer(f.db, f.renter, { requestId: f.request.id, offerId: offered.offerId, expectedOfferVersion: 1, expectedRequestVersion: 1, confirmed: true, ...key("reschedule-select") });
    const slots = await publishInspectionAgentSlots(f.db, f.a.staff, { agentId: f.a.agent.id, slots: [
      { startsAt: future(1,13), endsAt: future(1,15) },{ startsAt: future(2,10), endsAt: future(2,12) },
    ] });
    await assert.rejects(() => rescheduleInspectionBooking(f.db, f.renter, { bookingId: selected.booking.id, slotId: slots[1]!.id, ...key("break-report-deadline") }), /agreed time window or report deadline/);
    const moved = await rescheduleInspectionBooking(f.db, f.renter, { bookingId: selected.booking.id, slotId: slots[0]!.id, ...key("compatible-reschedule") });
    assert.equal(moved.status,"rescheduled");
    const bank = await resolveInspectionBank(f.db, f.providerA, { bankCode: "058", accountNumber: "0000001234", expectedDestinationId: null, ...key("reschedule-bank") });
    await confirmInspectionBank(f.db, f.providerA, { destinationId: bank.destination!.id, expectedVersion: 1, confirmed: true, ...key("reschedule-bank-confirm") });
    const payment = await startInspectionSandboxPayment(f.db, f.renter, { requestId: f.request.id, expectedAmountMinorUnits: moved.feeMinorUnits, confirmed: true, ...key("reschedule-payment") });
    assert.equal(payment.attempts[0]?.status,"pending");
    assert.equal((await listInspectionOffers(f.db,f.renter,f.request.id))[0]!.report_due_at,future(1,18));
  } finally { await f.db.close(); }
});

test("bank confirmation gates sandbox payment; signed callbacks and reversal are idempotent and balanced", async () => {
  const f = await fixture();
  try {
    const offered = await submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 2_000_000), ...key("offer") });
    const selected = await selectInspectionOffer(f.db, f.renter, { requestId: f.request.id, offerId: offered.offerId, expectedOfferVersion: 1, expectedRequestVersion: 1, confirmed: true, ...key("select") });
    const payment = { requestId: f.request.id, expectedAmountMinorUnits: 2_000_000, confirmed: true, ...key("payment") };
    await assert.rejects(() => startInspectionSandboxPayment(f.db, f.renter, payment), /bank details/);
    assert.equal((await inspectionPaymentSummary(f.db,f.renter,f.request.id)).actions.startPayment,false);
    const bank = await resolveInspectionBank(f.db, f.providerA, { bankCode: "058", accountNumber: "0000001234", expectedDestinationId: null, ...key("resolve") });
    assert.equal(bank.destination?.status, "pending_confirmation");
    assert.ok(!JSON.stringify(bank).includes("0000001234"));
    await assert.rejects(() => startInspectionSandboxPayment(f.db, f.renter, payment), /bank details/);
    await confirmInspectionBank(f.db, f.providerA, { destinationId: bank.destination!.id, expectedVersion: 1, confirmed: true, ...key("bank-confirm") });
    assert.equal((await inspectionPaymentSummary(f.db,f.renter,f.request.id)).actions.startPayment,true);
    for (const reader of [f.providerA,f.a.staff]) assert.deepEqual((await inspectionPaymentSummary(f.db,reader,f.request.id)).actions,{ startPayment:false,confirmPayment:false,refundPayment:false },"providers and staff cannot initiate the renter's payment");
    const pending = await startInspectionSandboxPayment(f.db, f.renter, payment);
    assert.equal(pending.attempts[0]?.status, "pending"); assert.equal(pending.liveCollectionEnabled, false);
    assert.equal(pending.actions.confirmPayment,true);
    assert.equal((await inspectionPaymentSummary(f.db,f.providerA,f.request.id)).actions.confirmPayment,false);
    await assert.rejects(() => applyInspectionSandboxCallback(f.db, { tenantId: TENANT, rawBody: "{}", signature: "invalid" }), /Invalid sandbox/);
    const paid = await simulateInspectionCallback(f.db, f.renter, { requestId: f.request.id, confirmed: true, ...key("callback") });
    assert.equal(paid.attempts[0]?.status, "sandbox_confirmed"); assert.equal(paid.payoutStatus, "disabled");
    await simulateInspectionCallback(f.db, f.renter, { requestId: f.request.id, confirmed: true, ...key("duplicate-callback") });
    assert.equal((await f.db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE source_type='homes_inspection_sandbox'"))?.count, 1);
    const rawBody = JSON.stringify({ event: "charge.success", data: { id: "wrong-amount", reference: (await f.db.queryOne<{ provider_reference: string }>("SELECT provider_reference FROM homes_inspection_payment_attempts WHERE booking_id=$1", [selected.booking.id]))!.provider_reference, status: "success", amount: 1, currency: "NGN", metadata: { orderId: "wrong", orderNumber: "wrong" } } });
    const signature = createHmac("sha512", `sk_test_${process.env.HOMES_INSPECTION_SANDBOX_SECRET}`).update(rawBody).digest("hex");
    await assert.rejects(() => applyInspectionSandboxCallback(f.db, { tenantId: TENANT, rawBody, signature }), /does not match/);
    await cancelInspectionBooking(f.db, f.renter, { bookingId: selected.booking.id, expectedCancellationFeeMinorUnits: 0, ...key("cancel") });
    assert.deepEqual((await inspectionPaymentSummary(f.db,f.renter,f.request.id)).actions,{ startPayment:false,confirmPayment:false,refundPayment:false });
    assert.equal((await inspectionPaymentSummary(f.db,f.a.staff,f.request.id)).actions.refundPayment,true);
    await assert.rejects(() => simulateInspectionCallback(f.db,f.renter,{ requestId:f.request.id,confirmed:true,...key("closed-capture-control") }),/staff review/);
    const refunded = await simulateInspectionCallback(f.db, f.a.staff, { requestId: f.request.id, refund: true, confirmed: true, ...key("refund") });
    assert.equal(refunded.attempts[0]?.status, "sandbox_refunded");
    assert.equal(refunded.refundStatus,"sandbox_refunded");
    assert.equal(refunded.actions.refundPayment,false);
    const journals = await f.db.query<{ debit_total: number | string; credit_total: number | string }>("SELECT debit_total,credit_total FROM financial_journal_transactions WHERE source_type='homes_inspection_sandbox'");
    assert.equal(journals.length, 2); assert.ok(journals.every(j => Number(j.debit_total) === Number(j.credit_total)));
    const wrong = { ...f.renter, tenantId: "unrelated" };
    await assert.rejects(() => inspectionPaymentSummary(f.db, wrong, f.request.id), /not found/);
    const stored = await f.db.queryOne<{ account_number_encrypted: string }>("SELECT account_number_encrypted FROM homes_inspection_payment_destinations WHERE id=$1", [bank.destination!.id]);
    assert.ok(!stored!.account_number_encrypted.includes("0000001234"));
    const replacement = await resolveInspectionBank(f.db, f.providerA, { bankCode: "044", accountNumber: "0000005678", expectedDestinationId: bank.destination!.id, ...key("replacement-resolve") });
    assert.equal(replacement.activeDestination?.id, bank.destination!.id, "resolution keeps the previously confirmed account active");
    assert.equal(replacement.destination?.status, "pending_confirmation");
    await assert.rejects(() => confirmInspectionBank(f.db, f.providerB, { destinationId: replacement.destination!.id, expectedVersion: 1, confirmed: true, ...key("wrong-bank-owner") }), /changed/);
    await confirmInspectionBank(f.db, f.providerA, { destinationId: replacement.destination!.id, expectedVersion: 1, confirmed: true, ...key("replacement-confirm") });
    assert.equal((await inspectionBankDetails(f.db, f.providerA)).activeDestination?.id, replacement.destination!.id);
    await confirmInspectionBank(f.db, f.providerA, { destinationId: replacement.destination!.id, expectedVersion: 2, remove: true, confirmed: true, ...key("remove-bank") });
    assert.equal((await inspectionBankDetails(f.db, f.providerA)).destination, null);
  } finally { await f.db.close(); }
});


test("opportunity alerts reuse one private inbox and recheck approval, opt out and availability at send/open time", async () => {
  const f = await fixture();
  try {
    await queueInspectionOpportunityAlerts(f.db, TENANT, f.request.id, f.request.version);
    await queueInspectionOpportunityAlerts(f.db, TENANT, f.request.id, f.request.version);
    const alerts = await f.db.query<{ title: string; body: string; participant_id: string; payload_json: string }>("SELECT title,body,participant_id,payload_json FROM homes_mobile_notifications WHERE kind='inspection_opportunity'");
    assert.equal(alerts.length, 2, "one alert per eligible provider, no duplicate enqueue");
    assert.ok(alerts.every(row => row.payload_json === "{}" && !/Private access|234800000/.test(row.body + row.title)));
    const target = await authorizeHomesNotificationTarget(f.db, { tenantId: TENANT, participantId: f.providerA.participantId!, targetType: "inspection_request", targetId: f.request.id });
    assert.equal(target.headline, "Gwarinpa, Abuja");
    await assert.rejects(() => authorizeHomesNotificationTarget(f.db, { tenantId: TENANT, participantId: f.renter.participantId!, targetType: "inspection_request", targetId: f.request.id }), /not open/);
    await updateHomesNotificationPreference(f.db, { tenantId: TENANT, participantId: f.providerA.participantId!, kind: "inspection_opportunity", enabled: false });
    assert.equal((await inspectionProviderProfile(f.db, f.providerA)).preferences.alerts, false);
    assert.equal((await nearbyInspectionRequests(f.db, f.providerA)).length, 1, "alerts off still allows in-app discovery");
    await assert.rejects(() => authorizeHomesNotificationTarget(f.db, { tenantId: TENANT, participantId: f.providerA.participantId!, targetType: "inspection_request", targetId: f.request.id }), /not open/);
    const push = createHomesSandboxPushProvider();
    await deliverHomesDeviceNotifications(f.db, { tenantId: TENANT, participantId: f.providerA.participantId!, provider: push });
    assert.equal(push.sent.length, 0);
    const statuses = await f.db.query<{ status: string }>("SELECT status FROM homes_mobile_notifications WHERE participant_id=$1 AND kind='inspection_opportunity'", [f.providerA.participantId]);
    assert.equal(statuses[0]?.status, "suppressed");
    const preferences = (await inspectionProviderProfile(f.db, f.providerB)).preferences;
    await saveProviderPreferences(f.db, f.providerB, { ...preferences, available: false, ...key("pause-before-send") });
    await deliverHomesDeviceNotifications(f.db, { tenantId: TENANT, participantId: f.providerB.participantId!, provider: push });
    assert.equal(push.sent.length, 0);
    assert.deepEqual(await nearbyInspectionRequests(f.db, f.providerB), []);
  } finally { await f.db.close(); }
});

test("each refusal reason closes the list, the single check and the alert together", async () => {
  const f = await fixture();
  try {
    const me = f.providerA.participantId!;
    const agent = (sql: string, ...values: unknown[]) => f.db.execute(`UPDATE homes_inspection_agents SET ${sql} WHERE participant_id=$1`, [me, ...values]);
    const request = (sql: string, ...values: unknown[]) => f.db.execute(`UPDATE homes_inspection_requests SET ${sql} WHERE id=$1`, [f.request.id, ...values]);
    const listing = (sql: string, ...values: unknown[]) => f.db.execute(`UPDATE homes_listings SET ${sql} WHERE id=$1`, [f.listing.id, ...values]);
    const settings = (sql: string, ...values: unknown[]) => f.db.execute(`UPDATE homes_inspection_provider_preferences SET ${sql} WHERE participant_id=$1`, [me, ...values]);
    const arrangement = (available: boolean, ahead: number) => f.db.execute(`INSERT INTO homes_inspection_arrangements(tenant_id,listing_id,available,access_note,listing_version,updated_at)
      SELECT tenant_id,id,$2,'Private access instruction',version+$3,updated_at FROM homes_listings WHERE id=$1`, [f.listing.id, available, ahead]);
    const declaration = (status: string, participantId = me) => f.db.execute(`INSERT INTO homes_mover_declarations(tenant_id,listing_id,participant_id,relationship_code,declaration_accepted,listing_version,status,updated_at)
      SELECT tenant_id,id,$2,(SELECT MIN(code) FROM homes_listing_relationships),TRUE,version,$3,updated_at FROM homes_listings WHERE id=$1`, [f.listing.id, participantId, status]);
    const past = "2026-01-01T00:00:00.000Z";
    type Seen = { list: boolean; single: boolean; alert: boolean };
    const closed: Seen = { list: false, single: false, alert: false }, open: Seen = { list: true, single: true, alert: true };
    const cases: [string, () => Promise<unknown>, Seen][] = [
      ["nothing changed", async () => {}, open],
      ["not an approved inspector", () => f.db.execute("UPDATE homes_inspection_agents SET participant_id=$2 WHERE participant_id=$1", [me, f.renter.participantId]), closed],
      ["approval not started", () => agent("approved_at=$2", future(1)), closed],
      ["approval expired", () => agent("approval_expires_at=$2", past), closed],
      ["suspended", () => agent("status='paused'"), closed],
      ["retired", () => agent("status='retired'"), closed],
      ["other service only", () => agent("services=$2", JSON.stringify(["fraud_screening"])), closed],
      ["unavailable", () => settings("available=FALSE"), closed],
      ["alerts off", () => settings("alerts=FALSE"), { list: true, single: true, alert: false }],
      ["wrong area", () => settings("areas_json=$2", JSON.stringify(["Yaba, Lagos"])), closed],
      ["no areas", () => settings("areas_json='[]'"), closed],
      ["whole city", () => settings("areas_json=$2", JSON.stringify(["Abuja"])), open],
      ["listing without an area", () => listing("area_label=NULL"), closed],
      ["own listing", () => listing("owner_participant_id=$2", me), closed],
      ["own request", () => request("requester_participant_id=$2", me), closed],
      ["declared as this listing's mover", () => declaration("declared"), closed],
      ["verified as this listing's mover", () => declaration("rejected").then(() => f.db.execute("UPDATE homes_mover_declarations SET status='verified',verification_reference='r',property_identity='p',verified_by='staff'")), closed],
      ["declaration rejected", () => declaration("rejected"), open],
      ["somebody else declared", () => declaration("declared", f.providerB.participantId!), open],
      ["access declined", () => arrangement(false, 0), closed],
      ["access agreed for an older listing", () => arrangement(true, 1), closed],
      ["access agreed", () => arrangement(true, 0), open],
      ["already arranged", () => request("status='confirmed'"), closed],
      ["request withdrawn", () => request("status='cancelled'"), closed],
      ["preferred time passed", () => request("preferred_end=$2", past), closed],
      ["listing version changed", () => listing("version=version+1"), closed],
      ["listing withdrawn", () => listing("status='withdrawn'"), closed],
      ["listing expired", () => listing("expires_at=$2", past), closed],
      ["request and listing of another tenant", () => request("tenant_id='unrelated'").then(() => listing("tenant_id='unrelated'")), closed],
      ["listing of another tenant", () => listing("tenant_id='unrelated'"), closed],
      ["approved only in another tenant", () => agent("tenant_id='unrelated'"), closed],
      ["settings only in another tenant", () => settings("tenant_id='unrelated'"), closed],
      ["access declined in another tenant only", () => arrangement(false, 0).then(() => f.db.execute("UPDATE homes_inspection_arrangements SET tenant_id='unrelated'")), open],
      ["mover in another tenant only", () => declaration("declared").then(() => f.db.execute("UPDATE homes_mover_declarations SET tenant_id='unrelated'")), open],
    ];
    for (const [name, change, expected] of cases) {
      await assert.rejects(f.db.transaction(async () => {
        await change();
        const listed = await nearbyInspectionRequests(f.db, f.providerA);
        const check = (alerts: boolean) => requireInspectionOpportunity(f.db, f.providerA, f.request.id, alerts).then(() => true, (error: { status?: number }) => { assert.equal(error.status, 403, name); return false; });
        const single = await check(false);
        const alerted = await inspectionAlertRecipients(f.db, TENANT, f.request.id);
        assert.deepEqual({ list: listed.length === 1, single, alert: alerted.includes(me) }, expected, name);
        assert.equal(await check(true), expected.alert, `${name}: opening the alert`);
        throw new Error("undo");
      }), /^Error: undo$/, name);
    }
    assert.deepEqual(await nearbyInspectionRequests(f.db, { tenantId: TENANT, staffRole: "operations", roles: ["staff_operations"] }), [], "staff without a Homes account see an empty list");
    assert.deepEqual(await nearbyInspectionRequests(f.db, { ...f.providerA, tenantId: "unrelated" }), []);
    assert.deepEqual(await inspectionAlertRecipients(f.db, "unrelated", f.request.id), []);
    assert.deepEqual(await inspectionAlertRecipients(f.db, TENANT, "missing"), []);
  } finally { await f.db.close(); }
});

test("an inspector suspended while their offer is being checked is refused", { timeout: 120_000 }, async () => {
  const f = await fixture();
  const schema = (await f.db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  const staff = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    let offered: Promise<string> | undefined;
    await staff.transaction(async tx => {
      await tx.execute("UPDATE homes_inspection_agents SET status='paused' WHERE id=$1", [f.a.agent.id]);
      offered = submitInspectionOffer(f.db, f.providerA, { ...f.offer(f.request.id, 1_000), ...key("while-suspended") }).then(() => "accepted", (error: Error) => error.message);
      const waiting = `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE NOT l.granted AND a.datname=current_database() AND a.query LIKE '%homes_inspection_agents%'
        AND EXISTS (SELECT 1 FROM pg_locks t WHERE t.pid=a.pid AND t.relation='homes_inspection_agents'::regclass)`;
      while (!await f.db.queryOne(waiting)) await new Promise(resolve => setTimeout(resolve, 20));
    });
    assert.match(await offered!, /not open/);
    assert.deepEqual(await listInspectionOffers(f.db, f.providerA), []);
  } finally { await staff.close(); await f.db.close(); }
});

test("open requests and alerts read each table a fixed number of times and never load private details", async () => {
  const f = await fixture();
  try {
    await f.db.execute(`INSERT INTO homes_inspection_requests(id,tenant_id,listing_id,listing_version,requester_participant_id,status,scope,note,source_event_id,created_at,updated_at)
      SELECT 'more-'||n,tenant_id,listing_id,listing_version,requester_participant_id,'pending_assignment',scope,note,'more-'||n,created_at,updated_at
      FROM homes_inspection_requests CROSS JOIN generate_series(1,40) n WHERE id=$1`, [f.request.id]);
    let reads = 0;
    const counted = new Proxy(f.db, { get(target, name) {
      const member = Reflect.get(target, name, target) as unknown;
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => { if (name === "query" || name === "queryOne") reads += 1; return member.apply(target, args); };
    } });
    const reading = async <T>(action: () => Promise<T>) => { reads = 0; const value = await action(); return { value, reads }; };
    const inspector = await reading(() => nearbyInspectionRequests(counted, f.providerA));
    assert.equal(inspector.value.length, 41);
    assert.ok(inspector.reads <= 4, `inspector list took ${inspector.reads} reads`);
    const visitor = await reading(() => nearbyInspectionRequests(counted, f.renter));
    assert.deepEqual(visitor.value, []);
    assert.ok(visitor.reads <= 3, `empty list took ${visitor.reads} reads`);
    const alerted = await reading(() => inspectionAlertRecipients(counted, TENANT, f.request.id));
    assert.deepEqual(alerted.value.sort(), [f.providerA.participantId, f.providerB.participantId].sort());
    assert.ok(alerted.reads <= 3, `alert recipients took ${alerted.reads} reads`);
    const { row } = await requireInspectionOpportunity(f.db, f.providerA, f.request.id);
    assert.ok(!/Private access|latitude|longitude|address|phone/i.test(JSON.stringify([row, inspector.value])));
  } finally { await f.db.close(); }
});
