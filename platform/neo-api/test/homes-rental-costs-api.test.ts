import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { createOrResumeHomesListingDraft, replaceHomesListingFee, updateHomesListingDetails } from "../src/homes/homes-listings";
import { createRentalCostsHandler, type RentalCostsRouteContext } from "../src/homes/homes-rental-costs-mobile";
import { extractRentalCosts, listRentalFeeTypes, type RentalCostsInput } from "../src/homes/homes-rental-costs";
import { removeHomesMobileListingFee, setHomesMobileListingRole } from "../src/homes/mobile-listings/index";

const description = "Rent is 3m\nService charge is 100k\nA/L is 25%\nInspection fee is 15K\nTotal package is 3,850,000\nPrivate owner contact +2348000000999";
async function owner(db: AppDatabase, phone: string) {
  const created = await createOrResumeHomesListingDraft(db, {
    tenantId: "neo-homes", actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`,
    sourceRouteId: "homes-primary", sourceEventId: `start:${phone}`, traceId: `start:${phone}`,
  });
  return { listing: created.listing, session: {
    sessionId: `session:${phone}`, tenantId: "neo-homes", routeId: "homes-primary", participantId: created.participant.id,
    canonicalPhone: phone, conversationIdentity: created.listing.conversationIdentity, displayName: null, isStaff: false,
  } };
}
function client(db: AppDatabase, session: Awaited<ReturnType<typeof owner>>["session"], staff = false) {
  const handler = createRentalCostsHandler();
  return async (method: string, path: string, body: unknown = {}) => {
    let status = 0; let data: Record<string, any> = {};
    const ctx: RentalCostsRouteContext = {
      db, method, url: new URL(`http://local/api/homes/rental-costs/${path}`),
      requireSession: async () => session,
      requireStaffSession: async () => { if (!staff) throw new Error("forbidden"); return { ...session, staffRole: "reviewer" }; },
      readJsonBody: async <T>() => body as T, sendJson: (code, value) => { status = code; data = value as typeof data; },
    };
    assert.equal(await handler(ctx), true);
    return { status, data };
  };
}

test("cost drafts survive a new connection and confirmation restores the latest accepted input privately", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const reopened = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const { listing, session } = await owner(db, "+2348000000311");
    const call = client(db, session);
    const path = `listings/${listing.id}`;
    const input = { ...extractRentalCosts(description, await listRentalFeeTypes(db)).input, rentPeriod: "annual", rentPeriods: 1, otherChargesConfirmed: true } as RentalCostsInput;
    assert.equal((await call("PUT", `${path}/draft`, { expectedVersion: 1, costs: input })).status, 200);
    const resumed = await client(reopened, session)("GET", path);
    assert.deepEqual(resumed.data.input, input);
    for (const malformed of [{}, { ...input, charges: null }, { ...input, enteredTotalPackage: 3850000 }, { ...input, charges: [{ ...input.charges[0], inclusion: ["included"] }] }]) {
      assert.equal((await call("PUT", `${path}/draft`, { expectedVersion: 1, costs: malformed })).status, 400);
      assert.deepEqual((await call("GET", path)).data.input, input, "An invalid draft cannot replace recoverable fields");
    }
    assert.equal((await call("POST", `${path}/preview`, { costs: { ...input, enteredTotalPackage: {} } })).status, 400);
    const changed = { ...input, rent: "4m", enteredTotalPackage: "5.1m" };
    const reviewed = await call("POST", `${path}/review`, { expectedVersion: 1, requestKey: "new-costs", costs: changed });
    assert.equal(reviewed.status, 200);
    await call("POST", `${path}/review`, { expectedVersion: 1, requestKey: "abandoned-costs", costs: { ...input, enteredTotalPackage: "3m" } });
    assert.equal((await call("POST", `${path}/confirm`, { reviewId: reviewed.data.review.id, digest: reviewed.data.review.digest, confirmed: false })).status, 400);
    const confirmed = await call("POST", `${path}/confirm`, { reviewId: reviewed.data.review.id, digest: reviewed.data.review.digest, confirmed: true });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.data.review.confirmedListingVersion, 2);
    const latest = await client(reopened, session)("GET", path);
    assert.deepEqual(latest.data.input, changed);
    assert.equal(latest.data.costs.totalPackageMinorUnits, 510000000);
    assert.equal(latest.data.costs.originalDescription, description);
    assert.equal((await call("PUT", `${path}/draft`, { expectedVersion: 1, costs: input })).status, 409);
    await updateHomesListingDetails(db, { tenantId: session.tenantId, actorId: session.participantId, ownerParticipantId: session.participantId,
      conversationIdentity: session.conversationIdentity, listingId: listing.id, expectedVersion: 2, apartmentType: "one bedroom", sourceEventId: "type-edit", traceId: "type-edit" });
    assert.deepEqual((await call("GET", path)).data.input, changed, "Non-cost listing edits must preserve the accepted cost input");
    const staff = await client(db, session, true)("GET", `staff/${listing.id}`);
    assert.equal(staff.status, 200);
    assert.equal(staff.data.costs.originalDescription, undefined);
    assert.doesNotMatch(JSON.stringify(staff.data), /2348000000999/);
    await assert.rejects(call("GET", `staff/${listing.id}`), /forbidden/);
    assert.equal((await client(db, { ...session, participantId: "another-owner" })("GET", path)).status, 404);
    assert.equal((await client(db, { ...session, tenantId: "another-tenant" })("GET", path)).status, 404);
    const policyReview = await call("POST", `${path}/review`, { expectedVersion: 3, requestKey: "policy-review", costs: changed });
    await db.execute("UPDATE homes_rental_fee_types SET active=FALSE WHERE id='agreement'");
    assert.equal((await call("POST", `${path}/confirm`, { reviewId: policyReview.data.review.id, digest: policyReview.data.review.digest, confirmed: true })).status, 400);
    assert.equal((await call("GET", path)).data.listingVersion, 3);
    assert.equal((await call("GET", "fee-types")).data.feeTypes.some((p: { id: string }) => p.id === "agreement"), false);
  } finally { await reopened.close(); await db.close(); }
});

test("first structured editing imports legacy fees and preserves an itemised old disclosure", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { listing, session } = await owner(db, "+2348000000371");
    const scope = { tenantId: session.tenantId, listingId: listing.id, actorId: session.participantId, ownerParticipantId: session.participantId, conversationIdentity: session.conversationIdentity };
    let legacy = await updateHomesListingDetails(db, { ...scope, expectedVersion: 1, rentMinorUnits: 300000000, rentPeriod: "annual", rentPeriodsDueUpfront: 1, sourceEventId: "legacy-rent", traceId: "legacy-rent" });
    legacy = await replaceHomesListingFee(db, { ...scope, expectedVersion: legacy.version, label: "Service charge", amountMinorUnits: 10000000,
      cadence: "annual", dueTiming: "upfront", periodsDueUpfront: 1, refundable: false, sourceEventId: "legacy-service", traceId: "legacy-service" });
    legacy = await updateHomesListingDetails(db, { ...scope, expectedVersion: legacy.version, feesConfirmed: true, sourceEventId: "legacy-fees-confirmed", traceId: "legacy-fees-confirmed" });
    const call = client(db, session); const path = `listings/${listing.id}`;
    const loaded = await call("GET", path);
    assert.equal(loaded.data.input.charges.length, 1);
    assert.equal(loaded.data.input.charges[0].feeTypeId, "service");
    assert.equal(loaded.data.input.charges[0].amount, "₦100,000");
    const costs = { ...loaded.data.input, rent: "4m", enteredTotalPackage: "4.1m" };
    const reviewed = await call("POST", `${path}/review`, { expectedVersion: legacy.version, requestKey: "imported-fees", costs });
    assert.equal(reviewed.status, 200);
    assert.match(reviewed.data.review.previousLegacy.lines.join("\n"), /Service charge: ₦100,000/);
    assert.equal(reviewed.data.review.previousLegacy.knownMinorUnits, 310000000);
    const removal = await call("POST", `${path}/review`, { expectedVersion: legacy.version, requestKey: "explicit-removal", costs: { ...costs, charges: [], enteredTotalPackage: "4m" } });
    assert.match(removal.data.review.previousLegacy.lines.join("\n"), /Service charge: ₦100,000/);
    assert.equal((await call("POST", `${path}/confirm`, { reviewId: reviewed.data.review.id, digest: reviewed.data.review.digest, confirmed: true })).status, 200);
    assert.equal((await call("GET", path)).data.costs.totalPackageMinorUnits, 410000000);
    const history = await db.queryOne<{ previous_legacy_json: string }>("SELECT previous_legacy_json FROM homes_rental_cost_reviews WHERE id=$1", [reviewed.data.review.id]);
    assert.equal(JSON.parse(history!.previous_legacy_json).knownMinorUnits, 310000000);
    assert.equal((await db.queryOne("SELECT amount_minor_units FROM homes_listing_fees WHERE listing_id=$1", [listing.id]))!.amount_minor_units, 10000000);
    const fee = await db.queryOne<{ id: string }>("SELECT id FROM homes_listing_fees WHERE listing_id=$1", [listing.id]);
    await assert.rejects(removeHomesMobileListingFee(db, session, { listingId: listing.id, feeId: fee!.id }), /Review the complete rental costs/);
    assert.equal((await call("GET", path)).data.listingVersion, legacy.version + 1);
  } finally { await db.close(); }
});

test("an expired cost review can be replaced without mutating its historical receipt", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T10:00:00.000Z") });
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { listing, session } = await owner(db, "+2348000000372");
    const call = client(db, session); const path = `listings/${listing.id}`;
    const costs = { rent: "3m", rentPeriod: "annual", rentPeriods: 1, charges: [], otherChargesConfirmed: true, enteredTotalPackage: "3m" };
    const first = await call("POST", `${path}/review`, { expectedVersion: 1, requestKey: "original-review", costs });
    context.mock.timers.setTime(Date.parse("2026-08-03T10:31:00.000Z"));
    const expired = await call("POST", `${path}/review`, { expectedVersion: 1, requestKey: "original-review", costs });
    assert.equal(expired.status, 409); assert.equal(expired.data.field, "Review");
    const replacement = await call("POST", `${path}/review`, { expectedVersion: 1, requestKey: "fresh-review", costs });
    assert.equal(replacement.status, 200);
    assert.notEqual(replacement.data.review.id, first.data.review.id);
    assert.equal((await call("POST", `${path}/confirm`, { reviewId: replacement.data.review.id, digest: replacement.data.review.digest, confirmed: true })).status, 200);
    const old = await db.queryOne<{ expires_at: string; confirmed_at: string | null }>("SELECT expires_at,confirmed_at FROM homes_rental_cost_reviews WHERE id=$1", [first.data.review.id]);
    assert.equal(old!.expires_at, first.data.review.expiresAt); assert.equal(old!.confirmed_at, null);
  } finally { await db.close(); }
});

test("percentage-only policies calculate safely and changed policy reviews require a fresh receipt", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const { listing, session } = await owner(db, "+2348000000373");
    await db.execute("UPDATE homes_rental_fee_types SET accepts_fixed=FALSE WHERE id='agreement'");
    const call = client(db, session); const path = `listings/${listing.id}`;
    const costs = { rent: "3m", rentPeriod: "annual", rentPeriods: 1, charges: [{ feeTypeId: "agreement", feePolicyVersion: 1,
      percentage: "25%", calculationBase: "rent", inclusion: "included", paymentStage: "before_move_in" }], otherChargesConfirmed: true, enteredTotalPackage: "3.75m" };
    const first = await call("POST", `${path}/review`, { expectedVersion: 1, requestKey: "policy-before", costs });
    assert.equal(first.status, 200);
    assert.equal(first.data.review.breakdown.charges[0].amountMinorUnits, 75000000);
    await db.execute("UPDATE homes_rental_fee_types SET display_name='Agreement and Legal revised' WHERE id='agreement'");
    const stale = await call("POST", `${path}/review`, { expectedVersion: 1, requestKey: "policy-before", costs });
    assert.equal(stale.status, 409); assert.equal(stale.data.field, "Review");
    const fresh = await call("POST", `${path}/review`, { expectedVersion: 1, requestKey: "policy-after", costs });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.data.review.breakdown.charges[0].label, "Agreement and Legal revised");
    assert.equal((await call("POST", `${path}/confirm`, { reviewId: fresh.data.review.id, digest: fresh.data.review.digest, confirmed: true })).status, 200);
    assert.equal((await call("GET", path)).data.costs.totalPackageMinorUnits, 375000000);
  } finally { await db.close(); }
});

test("outgoing occupants, landlords and agents retain their own cost entry and only agents require an agency", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    for (const [index, role] of (["moving_out", "landlord", "agent"] as const).entries()) {
      const { listing, session } = await owner(db, `+234800000032${index}`);
      if (role === "agent") await assert.rejects(setHomesMobileListingRole(db, session, { listingId: listing.id, listerRole: role }), /agency name/);
      const saved = await setHomesMobileListingRole(db, session, { listingId: listing.id, listerRole: role, ...(role === "agent" ? { agencyName: "Disclosed property agency" } : {}) });
      assert.equal(saved.listerRole, role);
      const call = client(db, session);
      const charges = role === "agent" ? [{ feeTypeId: "agency", feePolicyVersion: 1, amount: "100k", inclusion: "included", paymentStage: "before_move_in" }] : [];
      const review = await call("POST", `listings/${listing.id}/review`, { expectedVersion: saved.version, requestKey: `costs:${role}`,
        costs: { rent: "3m", rentPeriod: "annual", rentPeriods: 1, charges, otherChargesConfirmed: true, enteredTotalPackage: role === "agent" ? "3.1m" : "3m" } });
      assert.equal(review.status, 200);
      assert.equal((await call("POST", `listings/${listing.id}/confirm`, { reviewId: review.data.review.id, digest: review.data.review.digest, confirmed: true })).status, 200);
      const persisted = await call("GET", `listings/${listing.id}`);
      assert.equal(persisted.data.costs.charges.length, role === "agent" ? 1 : 0);
      assert.equal(persisted.data.costs.totalPackageMinorUnits, role === "agent" ? 310000000 : 300000000);
    }
  } finally { await db.close(); }
});
