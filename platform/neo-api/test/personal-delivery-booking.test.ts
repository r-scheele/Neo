import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import { createUser } from "../src/commerce/commerce";
import {
  confirmDeliveryQuoteTerms, DeliveryUnavailableError, eraseParticipantDeliveries, openDelivery, proposeDeliveryTerms,
  requestDeliveryQuotes, reviewDeliveryQuoteTerms, saveDeliveryPoint,
  type DeliveryActor, type DeliveryTerms, type ReadDeliveryExchange,
} from "../src/commerce/personal-delivery";
import {
  cancelTestBooking, confirmDeliveryBooking, confirmTestBooking, recordDeliveryEvent, reviewDeliveryBooking,
  reviewTestBooking, runDeliveryBooking, unresolvedDeliveryBookings, viewDeliveryBooking,
  type BookingDeps, type SandboxCourier,
} from "../src/commerce/personal-delivery-booking";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { approvePersonalItem } from "./personal-approval-fixture";

const schema = "neo_test_" + randomUUID().replaceAll("-", "");
const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
let peer: typeof db;
let buyer: DeliveryActor, rival: DeliveryActor, owner: DeliveryActor, stranger: DeliveryActor;
let reference: string;
const exchanges = new Map<string, NonNullable<Awaited<ReturnType<ReadDeliveryExchange>>>>();
const readExchange: ReadDeliveryExchange = async (_tx, input) => {
  const found = exchanges.get(input.exchangeId);
  return found && [found.buyerUserId, found.ownerUserId].includes(input.actorUserId) ? { ...found } : undefined;
};

// A sandbox courier that remembers what it accepted, as a real one would across a restart.
const accepted = new Map<string, string>();
let bookCalls: string[] = [];
let cancelCalls: string[] = [];
let book: (reference: string) => Promise<{ booked: true; courierReference: string } | { booked: false }>;
let lookup: SandboxCourier["lookup"];
let cancel: SandboxCourier["cancel"];
const sandbox: SandboxCourier = {
  id: "sandbox",
  quote: async () => ({ quoteReference: randomUUID(), currency: "NGN", charges: [{ label: "Delivery", amountKobo: 250_000 }],
    window: "Tomorrow", validUntil: new Date(Date.now() + 3_600_000).toISOString() }),
  book: async (input) => { bookCalls.push(input.reference); return book(input.reference); },
  lookup: (input) => lookup(input),
  cancel: async (input) => { cancelCalls.push(input.courierReference); return cancel(input); },
  readEvent: (body, signature) => {
    if (signature !== "signed:" + body) throw new Error("Bad signature.");
    return JSON.parse(body) as ReturnType<SandboxCourier["readEvent"]>;
  },
};
const deps: BookingDeps = { readExchange, couriers: [sandbox] };

before(async () => {
  await runMigrations(db);
  peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  const make = async (phoneNumber: string) => ({ tenantId: "neo", userId: (await createUser(db, { phoneNumber, roles: ["buyer"] })).id });
  owner = await make("+2348095967101");
  buyer = await make("+2348095967102");
  rival = await make("+2348095967103");
  stranger = await make("+2348095967104");
});
after(async () => { await peer.close(); await db.close(); });
beforeEach(async () => {
  accepted.clear();
  bookCalls = [];
  cancelCalls = [];
  book = async (ref) => { accepted.set(ref, "TEST-" + ref.slice(0, 8)); return { booked: true, courierReference: accepted.get(ref)! }; };
  lookup = async ({ reference: ref }) => accepted.has(ref)
    ? { status: "booked", courierReference: accepted.get(ref)! } : { status: "unknown" };
  cancel = async () => ({ cancelled: true });
  await db.execute("DELETE FROM personal_delivery_events");
  await db.execute("DELETE FROM personal_delivery_attempts");
  await db.execute("DELETE FROM personal_delivery_arrangements");
  await db.execute("DELETE FROM neo_personal_items");
  reference = randomUUID();
  const facts = { name: "iPhone 13", condition: "used", area: "Tanke", priceKobo: 35_000_000, quantity: 1,
    acceptsOffers: false, fulfilment: "delivery", durationDays: 30, faults: [] };
  await db.execute(`INSERT INTO neo_personal_items(reference, participant_id, version, state, facts, web_facts, expires_at)
    VALUES ($1,$2,3,'published',$3,$3,clock_timestamp()+interval '30 days')`, [reference, owner.userId, JSON.stringify(facts)]);
  await approvePersonalItem(db, reference, facts, "neo", 3);
  exchanges.clear();
  for (const [id, person] of [["first", buyer], ["second", rival]] as const) {
    exchanges.set(id, { buyerUserId: person.userId, ownerUserId: owner.userId, itemReference: reference, listingVersion: 3, conversationRevision: 1 });
  }
});

const terms = (): DeliveryTerms => ({
  quantity: 1, itemSubtotalKobo: 35_000_000, payer: "buyer",
  package: { lengthCm: 20, widthCm: 10, heightCm: 8, weightGrams: 600 },
  collectAfter: new Date(Date.now() + 3_600_000).toISOString(),
  collectBefore: new Date(Date.now() + 7_200_000).toISOString(), couriers: ["sandbox"],
});
const session = (actor: DeliveryActor) => "session-" + actor.userId;

async function quoted(exchangeId = "first", who = buyer) {
  const { id } = await openDelivery(db, deps, who, exchangeId);
  await proposeDeliveryTerms(db, deps, who, id, terms());
  await saveDeliveryPoint(db, deps, owner, id, { area: "Tanke", contact: "Owner 0800-OWNER", address: "1 Owner Street", directions: "Owner gate" });
  await saveDeliveryPoint(db, deps, who, id, { area: "Fate", contact: "Buyer 0800-BUYER", address: "2 Buyer Close", directions: "Buyer door" });
  for (const actor of [who, owner]) {
    const review = await reviewDeliveryQuoteTerms(db, deps, actor, id, session(actor));
    await confirmDeliveryQuoteTerms(db, deps, actor, id, session(actor), review.token, randomUUID());
  }
  const view = await requestDeliveryQuotes(db, deps, who, id);
  return { id, quoteId: view.quotes[0].id };
}
async function approve(actor: DeliveryActor, id: string, quoteId: string) {
  const review = await reviewDeliveryBooking(db, deps, actor, id, quoteId, session(actor));
  return confirmDeliveryBooking(db, deps, actor, id, session(actor), review.token, randomUUID());
}
async function agreed(exchangeId = "first", who = buyer) {
  const made = await quoted(exchangeId, who);
  await approve(who, made.id, made.quoteId);
  await approve(owner, made.id, made.quoteId);
  return made;
}
async function confirmed(exchangeId = "first", who = buyer) {
  const made = await agreed(exchangeId, who);
  const review = await reviewTestBooking(db, deps, owner, made.id, made.quoteId, session(owner));
  const result = await confirmTestBooking(db, deps, owner, made.id, session(owner), review.token, randomUUID());
  return { ...made, token: review.token, booking: result.reference };
}
const state = async (ref: string) => (await viewDeliveryBooking(db, owner, ref)).state;
const event = (ref: string, status: string, eventId: string = randomUUID()) => {
  const body = JSON.stringify({ eventId, courierReference: accepted.get(ref), status });
  return { courier: "sandbox", body, signature: "signed:" + body };
};

test("the payer chooses, both approve, and only the owner can confirm the test booking", async () => {
  const { id, quoteId } = await quoted();
  await assert.rejects(approve(owner, id, quoteId), /payer chooses/);
  await assert.rejects(reviewTestBooking(db, deps, owner, id, quoteId, session(owner)), /both of you/i);
  await approve(buyer, id, quoteId);
  await assert.rejects(reviewTestBooking(db, deps, owner, id, quoteId, session(owner)), /both of you/i);
  await approve(owner, id, quoteId);
  await assert.rejects(reviewTestBooking(db, deps, buyer, id, quoteId, session(buyer)), DeliveryUnavailableError);
  await assert.rejects(reviewTestBooking(db, deps, stranger, id, quoteId, session(stranger)), DeliveryUnavailableError);
  const review = await reviewTestBooking(db, deps, owner, id, quoteId, session(owner));
  assert.match(review.notice, /Test only.*no courier.*no payment/i);
  assert.equal(bookCalls.length, 0);
});

test("approving, confirming and running twice books once", async () => {
  const { id, token, booking } = await confirmed();
  const again = await confirmTestBooking(db, deps, owner, id, session(owner), token, randomUUID());
  assert.equal(again.reference, booking);
  await Promise.all([runDeliveryBooking(db, deps, booking), runDeliveryBooking(peer, deps, booking)]);
  await runDeliveryBooking(db, deps, booking);
  assert.deepEqual(bookCalls, [booking]);
  const view = await viewDeliveryBooking(db, buyer, booking);
  assert.equal(view.state, "booked");
  assert.equal(view.trackingStatus, "booked");
  assert.equal(view.simulated, true);
  assert.equal(view.feeKobo, 250_000);
  assert.doesNotMatch(JSON.stringify(view), /Street|Close|0800-(?:OWNER|BUYER)|234809596710[1-4]|gate|door/);
  await assert.rejects(viewDeliveryBooking(db, stranger, booking), DeliveryUnavailableError);
  const stored = JSON.stringify([await db.query("SELECT * FROM personal_delivery_attempts"), await db.query("SELECT * FROM audit_logs")]);
  assert.doesNotMatch(stored, /Owner Street|Buyer Close|0800-(?:OWNER|BUYER)|234809596710[1-4]|gate|door/);
});

test("a lost reply stays counted and is reconciled by the same reference, never rebooked", async () => {
  book = async (ref) => { accepted.set(ref, "TEST-LOST"); throw new Error("connection reset"); };
  const { booking } = await confirmed();
  await runDeliveryBooking(db, deps, booking);
  assert.equal(await state(booking), "unknown");
  assert.deepEqual(await unresolvedDeliveryBookings(db), [booking]);
  await assert.rejects(cancelTestBooking(db, deps, owner, booking), /still checking/);
  // Another buyer cannot take the same unit while the first result is unknown.
  await assert.rejects(confirmed("second", rival), /already being delivered/);
  await runDeliveryBooking(db, deps, booking);
  assert.equal(await state(booking), "booked");
  assert.deepEqual(bookCalls, [booking]);
});

test("an unknown result is released only by a courier that says it refused", async () => {
  book = async () => { throw new Error("timeout"); };
  const { booking } = await confirmed();
  await runDeliveryBooking(db, deps, booking);
  await runDeliveryBooking(db, deps, booking);
  assert.equal(await state(booking), "unknown");
  lookup = async () => ({ status: "refused" });
  await runDeliveryBooking(db, deps, booking);
  assert.equal(await state(booking), "not_booked");
});

test("two buyers confirming the last unit at once: one booking", async () => {
  const first = await agreed("first", buyer);
  const second = await agreed("second", rival);
  const reviews = [];
  for (const made of [first, second]) {
    reviews.push(await reviewTestBooking(db, deps, owner, made.id, made.quoteId, "s-" + made.id));
  }
  const results = await Promise.allSettled([
    confirmTestBooking(db, deps, owner, first.id, "s-" + first.id, reviews[0].token, randomUUID()),
    confirmTestBooking(peer, deps, owner, second.id, "s-" + second.id, reviews[1].token, randomUUID()),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal((await db.query("SELECT * FROM personal_delivery_attempts")).length, 1);
});

test("withdrawn or sold before dispatch: the courier is never called and the unit is free", async () => {
  const withdrawn = await confirmed();
  const conversation = exchanges.get("first")!;
  exchanges.delete("first");
  await runDeliveryBooking(db, deps, withdrawn.booking);
  assert.equal(await state(withdrawn.booking), "not_booked");
  exchanges.set("first", conversation);
  const sold = await confirmed();
  await db.execute("UPDATE neo_personal_items SET state='sold', version=4");
  await runDeliveryBooking(db, deps, sold.booking);
  assert.equal(await state(sold.booking), "not_booked");
  assert.equal(bookCalls.length, 0);
});

test("an operations block refuses before the courier and releases the unit", async () => {
  const { booking } = await confirmed();
  await db.execute(`INSERT INTO operations_convergence_cases (id, detector, source_type, source_id, severity, status, owner_admin_id,
    dependent_effect, scope_type, scope_id, occurrence_count, summary, evidence_json, first_seen_at, last_seen_at, created_at, updated_at)
    VALUES ($1,'partial_effect','test',$1,'critical','open',$2,'logistics_booking','personal_item',$3,1,'held','{}',$4,$4,$4,$4)`,
  [randomUUID(), owner.userId, reference, new Date().toISOString()]);
  await db.execute(`INSERT INTO operations_effect_blocks (case_id, effect_type, scope_type, scope_id, status, activated_at, updated_at)
    SELECT id, dependent_effect, scope_type, scope_id, 'active', created_at, created_at FROM operations_convergence_cases
    WHERE scope_id=$1`, [reference]);
  await runDeliveryBooking(db, deps, booking);
  assert.equal(await state(booking), "not_booked");
  assert.equal(bookCalls.length, 0);
});

test("cancellation: before dispatch, accepted, refused, unanswered and after pickup", async () => {
  const pending = await confirmed();
  assert.equal((await cancelTestBooking(db, deps, buyer, pending.booking)).state, "cancelled");
  await runDeliveryBooking(db, deps, pending.booking);
  assert.equal(bookCalls.length, 0);

  const live = await confirmed();
  await runDeliveryBooking(db, deps, live.booking);
  cancel = async () => ({ cancelled: false });
  assert.equal((await cancelTestBooking(db, deps, buyer, live.booking)).state, "booked");
  cancel = async () => { throw new Error("timeout"); };
  assert.equal((await cancelTestBooking(db, deps, buyer, live.booking)).state, "cancel_requested");
  cancel = async () => ({ cancelled: true });
  assert.equal((await cancelTestBooking(db, deps, owner, live.booking)).state, "cancelled");
  assert.equal((await cancelTestBooking(db, deps, owner, live.booking)).state, "cancelled");

  const moving = await confirmed();
  await runDeliveryBooking(db, deps, moving.booking);
  await recordDeliveryEvent(db, deps, event(moving.booking, "picked_up"));
  await assert.rejects(cancelTestBooking(db, deps, buyer, moving.booking), /already collected/);
  await assert.rejects(cancelTestBooking(db, deps, stranger, moving.booking), DeliveryUnavailableError);
});

test("tracking accepts signed events once, forwards only, and survives the sale", async () => {
  const { booking } = await confirmed();
  await runDeliveryBooking(db, deps, booking);
  const forged = { ...event(booking, "delivered"), signature: "nope" };
  await assert.rejects(recordDeliveryEvent(db, deps, forged), /signature/);
  await assert.rejects(recordDeliveryEvent(db, deps, { ...event(booking, "delivered"), courier: "other" }), DeliveryUnavailableError);
  const moved = event(booking, "in_transit", "e-1");
  assert.equal(await recordDeliveryEvent(db, deps, moved), "applied");
  assert.equal(await recordDeliveryEvent(db, deps, moved), "duplicate");
  assert.equal(await recordDeliveryEvent(db, deps, event(booking, "picked_up")), "ignored");
  await db.execute("UPDATE neo_personal_items SET state='sold', version=4");
  exchanges.clear();
  assert.equal(await recordDeliveryEvent(db, deps, event(booking, "failed")), "applied");
  assert.equal((await viewDeliveryBooking(db, buyer, booking)).trackingStatus, "failed");
});

test("erasing a person keeps only an unresolved booking, with no private details", async () => {
  const done = await confirmed();
  await cancelTestBooking(db, deps, buyer, done.booking);
  book = async () => { throw new Error("timeout"); };
  const open = await confirmed();
  await runDeliveryBooking(db, deps, open.booking);
  await db.transaction((tx) => eraseParticipantDeliveries(tx, buyer.userId));
  const rows = await db.query<{ reference: string }>("SELECT reference FROM personal_delivery_attempts");
  assert.deepEqual(rows.map((row) => row.reference), [open.booking]);
});

test("an unfinished review never blocks the same person's next delivery", async () => {
  const first = await quoted("first", buyer);
  const second = await quoted("second", rival);
  await reviewDeliveryQuoteTerms(db, deps, owner, first.id, session(owner));
  await reviewDeliveryQuoteTerms(db, deps, owner, second.id, session(owner));
  await approve(buyer, first.id, first.quoteId);
  await approve(rival, second.id, second.quoteId);
  await reviewDeliveryBooking(db, deps, owner, first.id, first.quoteId, session(owner));
  await reviewDeliveryBooking(db, deps, owner, second.id, second.quoteId, session(owner));
});
