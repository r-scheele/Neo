import "../../../platform/neo-api/test/support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase, runMigrations } from "../../../platform/neo-api/src/shared/db";
import { processHomesConversation } from "../src/homes-conversation";
import { mockWhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import { homesListingMissingFields, stageHomesListingPublication } from "../../../platform/neo-api/src/homes/homes-listings";
import { extractRentalCosts, validateRentalCostDraft } from "../../../platform/neo-api/src/homes/homes-rental-costs";

test("Paragraph intake preserves alternative rent amounts for clarification", () => {
  for (const description of ["Rent is 3m. Or 4m a year.", "Rent is 3m; Or 4m a year.", "Rent is 3m;or 4m a year.", "Rent is 3m. Alternatively 4m a year.", "Rent is 3m. Actually 4m a year.", "Rent is 3m; Correction is 4m a year.", "Rent is 3m\nActually 4m a year.", "Rent is 3m. Actually 4,000,000.", "Rent is 3m. Available immediately. Actually 4000000."]) {
    const extracted = extractRentalCosts(description, []);
    assert.equal(extracted.clarification?.field, "rent");
    assert.match(extracted.input.rent!, /3m.*(?:4m|4,000,000|4000000)/);
  }
  const bare = extractRentalCosts("Rent is 3000. Actually 4000.", []);
  assert.equal(bare.clarification?.field, "rent");
  assert.match(bare.input.rent!, /3000.*4000/);
  const dated = extractRentalCosts("Rent is 3000 a month. Available 5 November 2026.", []);
  assert.equal(dated.input.rent, "3000");
  assert.equal(dated.clarification, undefined);
});

test("A forwarded listing keeps its facts private, uses one participant and allows a corrected relationship", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const phone = "+2348000000061";
  const now = "2026-11-05T12:00:00.000Z";
  const description = "Forwarded rental listing. 2 bedroom flat for rent in Gwarinpa, Abuja. Rent: ₦3m a year. Service charge: ₦100k. A/L: 25%. Inspection fee: ₦15k. Total package: ₦3.85m. Available immediately.";
  const invoke = (body: string, event: string, forwarded = false) => processHomesConversation(db, { tenantId: "neo-homes", conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: event, traceId: event,
    event: { eventId: event, providerMessageId: event, fromPhoneNumber: phone, messageType: "text", body, forwarded, rawPayload: {} }, provider: mockWhatsAppProvider, now });
  try {
    const first = await invoke(description, "forward-1", true);
    assert.match(first.message.body!, /provisionally.*renting agent/i);
    assert.match(first.message.body!, /not a verified identity or an account role/i);
    const listing = await db.queryOne("SELECT * FROM homes_listings WHERE id=$1", [first.listingId]);
    assert.equal(listing?.status, "draft");
    assert.equal(Number(listing?.rent_minor_units), 300_000_000);
    assert.equal(listing?.area_label, "Gwarinpa, Abuja");
    assert.equal(listing?.availability_date, "2026-11-05");
    const draft = await db.queryOne<{ input_json: string }>("SELECT input_json FROM homes_rental_cost_drafts WHERE listing_id=$1", [first.listingId]);
    assert.equal(JSON.parse(draft!.input_json).originalDescription, description);
    assert.doesNotThrow(() => validateRentalCostDraft(JSON.parse(draft!.input_json)));
    assert.equal(JSON.parse(draft!.input_json).rentPeriods, 0);
    assert.equal(JSON.parse(draft!.input_json).otherChargesConfirmed, false);
    await invoke(description, "forward-1", true);
    assert.equal((await db.queryOne<{ count: string }>("SELECT count(*) FROM homes_participants"))?.count, 1);
    assert.equal((await db.queryOne<{ count: string }>("SELECT count(*) FROM homes_listings"))?.count, 1);
    const list = first.message.interactive;
    assert.equal(list?.type, "list");
    if (list?.type !== "list") throw new Error("relationship choices missing");
    const landlord = list.sections.flatMap(section => section.rows).find(row => row.title === "Landlord")!;
    assert.ok(landlord);
    const corrected = await invoke(landlord.id, "relationship-1");
    assert.equal(corrected.outcome, "homes_listing_relationship_saved");
    const declared = await db.queryOne("SELECT relationship_code,status FROM homes_mover_declarations WHERE listing_id=$1", [first.listingId]);
    assert.equal(declared?.relationship_code, "landlord");
    assert.equal(declared?.status, "declared");
    assert.equal((await db.queryOne<{ count: string }>("SELECT count(*) FROM users"))?.count, 0);
    const scope = { tenantId: "neo-homes", actorId: phone, ownerParticipantId: String(listing!.owner_participant_id), listingId: first.listingId!, conversationIdentity: `homes-primary:${phone}` };
    assert.ok((await homesListingMissingFields(db, scope)).length > 0);
    await assert.rejects(() => stageHomesListingPublication(db, { ...scope, expectedVersion: Number(listing!.version), sourceEventId: "review", traceId: "review", expiresAt: "2026-11-05T12:15:00.000Z", now }), /incomplete/);
    assert.equal((await db.queryOne("SELECT status FROM homes_listings WHERE id=$1", [first.listingId]))?.status, "draft");
  } finally { await db.close(); }
});
