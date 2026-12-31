import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import { createUser } from "../src/commerce/commerce";
import {
  checkDeliveryQuote, closeDelivery, confirmDeliveryQuoteTerms, DeliveryUnavailableError, eraseParticipantDeliveries,
  openDelivery, proposeDeliveryTerms, purgeAbandonedDeliveries, requestDeliveryQuotes, reviewDeliveryQuoteTerms,
  saveDeliveryPoint, viewDelivery,
  type DeliveryActor, type DeliveryDeps, type DeliveryTerms, type ReadDeliveryExchange, type TestCourier,
} from "../src/commerce/personal-delivery";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { approvePersonalItem } from "./personal-approval-fixture";

const schema = "neo_test_" + randomUUID().replaceAll("-", "");
const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
let peer: typeof db;
let buyer: DeliveryActor, owner: DeliveryActor, stranger: DeliveryActor;
let reference: string;
const exchangeId = "exchange-1";
let exchange: Awaited<ReturnType<ReadDeliveryExchange>>;
// Stands in for #960: only the two participants of an open conversation get an answer.
const readExchange: ReadDeliveryExchange = async (_tx, input) => input.exchangeId === exchangeId && exchange
  && [exchange.buyerUserId, exchange.ownerUserId].includes(input.actorUserId) ? { ...exchange } : undefined;

const calls: Parameters<TestCourier["quote"]>[0][] = [];
type Answer = Awaited<ReturnType<TestCourier["quote"]>>;
const answer = (amountKobo: number | null, extra: Partial<Answer> = {}): Answer => ({
  quoteReference: randomUUID(), currency: "NGN", charges: [{ label: "Delivery", amountKobo }],
  window: "Tomorrow", validUntil: new Date(Date.now() + 3_600_000).toISOString(), ...extra,
});
const courier = (id: string, make: () => Answer | Promise<Answer>): TestCourier =>
  ({ id, quote: async (input) => { calls.push(input); return make(); } });
let fast: () => Answer | Promise<Answer>, slow: () => Answer | Promise<Answer>;
const deps: DeliveryDeps = { readExchange, couriers: [courier("fast", () => fast()), courier("slow", () => slow())] };

const terms = (patch: Partial<DeliveryTerms> = {}): DeliveryTerms => ({
  quantity: 1, itemSubtotalKobo: 40_000_000, payer: "buyer",
  package: { lengthCm: 20, widthCm: 10, heightCm: 8, weightGrams: 600 },
  collectAfter: new Date(Date.now() + 3_600_000).toISOString(),
  collectBefore: new Date(Date.now() + 7_200_000).toISOString(),
  couriers: ["fast", "slow"], ...patch,
});
const pickup = { area: "Wuse", contact: "Owner 0800-OWNER", address: "1 Owner Street", directions: "Blue owner gate" };
const destination = { area: "Gwarinpa", contact: "Buyer 0800-BUYER", address: "2 Buyer Close", directions: "Green buyer door" };

before(async () => {
  await runMigrations(db);
  // Opened after the schema exists; two connections creating it at once collide.
  peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  const make = async (phoneNumber: string) => ({ tenantId: "neo", userId: (await createUser(db, { phoneNumber, roles: ["buyer"] })).id });
  owner = await make("+2348095967001");
  buyer = await make("+2348095967002");
  stranger = await make("+2348095967003");
});
after(async () => { await peer.close(); await db.close(); });
beforeEach(async () => {
  calls.length = 0;
  fast = () => answer(250_000);
  slow = () => answer(400_000);
  await db.execute("DELETE FROM personal_delivery_arrangements");
  await db.execute("DELETE FROM neo_personal_items");
  reference = randomUUID();
  const facts = { name: "iPhone 12", condition: "used", area: "Wuse", priceKobo: 40_000_000, quantity: 1,
    acceptsOffers: false, fulfilment: "delivery", durationDays: 30, faults: [] };
  await db.execute(`INSERT INTO neo_personal_items(reference, participant_id, version, state, facts, web_facts, expires_at)
    VALUES ($1,$2,3,'published',$3,$3,clock_timestamp()+interval '30 days')`, [reference, owner.userId, JSON.stringify(facts)]);
  await approvePersonalItem(db, reference, facts, "neo", 3);
  exchange = { buyerUserId: buyer.userId, ownerUserId: owner.userId, itemReference: reference, listingVersion: 3, conversationRevision: 1 };
});

async function approve(actor: DeliveryActor, id: string) {
  const session = "session-" + actor.userId;
  const review = await reviewDeliveryQuoteTerms(db, deps, actor, id, session);
  return confirmDeliveryQuoteTerms(db, deps, actor, id, session, review.token, randomUUID());
}
async function ready(patch: Partial<DeliveryTerms> = {}) {
  const { id } = await openDelivery(db, deps, buyer, exchangeId);
  await proposeDeliveryTerms(db, deps, buyer, id, terms(patch));
  await saveDeliveryPoint(db, deps, owner, id, pickup);
  await saveDeliveryPoint(db, deps, buyer, id, destination);
  return id;
}
async function quoted(patch: Partial<DeliveryTerms> = {}) {
  const id = await ready(patch);
  await approve(buyer, id);
  await approve(owner, id);
  return { id, view: await requestDeliveryQuotes(db, deps, buyer, id) };
}
const count = async (table: string) => (await db.queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))!.n;

test("each person sees only their own private details", async () => {
  const { id, view } = await quoted();
  const seller = await viewDelivery(db, deps, owner, id);
  assert.equal(view.role, "buyer");
  assert.deepEqual(view.myPoint, destination);
  assert.deepEqual(seller.myPoint, pickup);
  assert.deepEqual(view.areas, { pickup: "Wuse", destination: "Gwarinpa" });
  assert.doesNotMatch(JSON.stringify(view), /Owner|owner gate/);
  assert.doesNotMatch(JSON.stringify(seller), /Buyer|buyer door/);
  // Addresses reach the courier and nothing else that is stored or logged.
  const stored = JSON.stringify([
    await db.query("SELECT * FROM audit_logs"), await db.query("SELECT * FROM platform_pending_confirmations"),
    await db.query("SELECT * FROM personal_delivery_quotes"), await db.query("SELECT * FROM personal_delivery_decisions"),
    await db.query("SELECT * FROM outbox_commands"),
  ]);
  assert.doesNotMatch(stored, /Owner Street|Buyer Close|0800-(?:OWNER|BUYER)|234809596700[1-3]|gate|door/);
  assert.equal(calls[0].pickup.address, pickup.address);
  assert.equal(await count("outbox_commands"), 0);
});

test("strangers, other tenants, closed conversations and missing dependencies get the same refusal", async () => {
  const id = await ready();
  for (const [actor, injected] of [[stranger, deps], [{ ...buyer, tenantId: "other" }, deps], [buyer, {}]] as const) {
    await assert.rejects(viewDelivery(db, injected, actor, id), DeliveryUnavailableError);
    await assert.rejects(saveDeliveryPoint(db, injected, actor, id, destination), DeliveryUnavailableError);
    await assert.rejects(openDelivery(db, injected, actor, exchangeId), DeliveryUnavailableError);
  }
  exchange = undefined;
  await assert.rejects(viewDelivery(db, deps, buyer, id), DeliveryUnavailableError);
});

test("a sold, pickup-only or unapproved item cannot be arranged", async () => {
  const id = await ready();
  await db.execute("UPDATE neo_personal_items SET state='sold', version=4");
  await assert.rejects(viewDelivery(db, deps, buyer, id), DeliveryUnavailableError);
  const relist = async (version: number, fulfilment: string, approved: boolean) => {
    await db.execute(`UPDATE neo_personal_items SET state='published', version=$1::int,
      web_facts=web_facts || jsonb_build_object('fulfilment', $2::text, 'name', 'Relisted ' || $1::int::text)`, [version, fulfilment]);
    const item = await db.queryOne<{ web_facts: object }>("SELECT web_facts FROM neo_personal_items");
    if (approved) await approvePersonalItem(db, reference, item!.web_facts, "neo", version);
    exchange = { ...exchange!, listingVersion: version };
  };
  await relist(5, "pickup", true);
  await assert.rejects(openDelivery(db, deps, buyer, exchangeId), DeliveryUnavailableError);
  await relist(6, "delivery", false);
  await assert.rejects(openDelivery(db, deps, buyer, exchangeId), DeliveryUnavailableError);
  await relist(7, "either", true);
  assert.equal((await openDelivery(db, deps, buyer, exchangeId)).revision, 1);
});

test("a pending deletion on either side stops both people", async () => {
  const id = await ready();
  await db.execute(`INSERT INTO privacy_requests(id,user_id,phone_number,request_type,status,confirmation_code,requested_at)
    VALUES ($1,$2,'+2348095967002','deletion','pending',$1,$3)`, [randomUUID(), buyer.userId, new Date().toISOString()]);
  await assert.rejects(viewDelivery(db, deps, owner, id), DeliveryUnavailableError);
  await assert.rejects(viewDelivery(db, deps, buyer, id), DeliveryUnavailableError);
  await db.execute("DELETE FROM privacy_requests");
});

test("terms are checked field by field", async () => {
  const { id } = await openDelivery(db, deps, buyer, exchangeId);
  for (const bad of [{ quantity: 2 }, { quantity: 0 }, { itemSubtotalKobo: 1.5 }, { itemSubtotalKobo: -1 },
    { payer: "neo" }, { couriers: [] }, { couriers: ["unknown"] }, { extra: true },
    { package: { lengthCm: 1, widthCm: 1, heightCm: 1, weightGrams: 0 } }, { collectBefore: new Date(0).toISOString() }]) {
    await assert.rejects(proposeDeliveryTerms(db, deps, buyer, id, { ...terms(), ...bad } as DeliveryTerms), JSON.stringify(bad));
  }
  await assert.rejects(saveDeliveryPoint(db, deps, buyer, id, { ...destination, side: "pickup" } as never));
});

test("no courier is called until both approve the same terms", async () => {
  const id = await ready();
  await assert.rejects(requestDeliveryQuotes(db, deps, buyer, id), /approve/);
  await approve(buyer, id);
  await assert.rejects(requestDeliveryQuotes(db, deps, buyer, id), /approve/);
  assert.equal(calls.length, 0);
});

test("a changed term or address voids approvals, open reviews and prices", async () => {
  const { id, view } = await quoted();
  assert.equal(view.quotes.length, 2);
  const open = await reviewDeliveryQuoteTerms(db, deps, buyer, id, "s");
  await proposeDeliveryTerms(db, deps, owner, id, terms({ payer: "owner" }));
  let now = await viewDelivery(db, deps, buyer, id);
  assert.equal(now.approvedByBoth, false);
  assert.deepEqual(now.quotes, []);
  await assert.rejects(confirmDeliveryQuoteTerms(db, deps, buyer, id, "s", open.token, randomUUID()), /changed/);
  await approve(buyer, id);
  await approve(owner, id);
  await saveDeliveryPoint(db, deps, buyer, id, { ...destination, address: "3 New Close" });
  now = await viewDelivery(db, deps, buyer, id);
  assert.equal(now.approvedByBoth, false);
  // Saving the same details again changes nothing.
  assert.equal((await saveDeliveryPoint(db, deps, buyer, id, { ...destination, address: "3 New Close" })).revision, now.revision);
});

test("a repeated approval answers once, and a proof belongs to one person and session", async () => {
  const id = await ready();
  const review = await reviewDeliveryQuoteTerms(db, deps, buyer, id, "s1");
  await assert.rejects(confirmDeliveryQuoteTerms(db, deps, owner, id, "s1", review.token, "e"));
  await assert.rejects(confirmDeliveryQuoteTerms(db, deps, buyer, id, "s2", review.token, "e"));
  const press = () => confirmDeliveryQuoteTerms(db, deps, buyer, id, "s1", review.token, "e");
  // Two presses at once: a loser may be told to retry, but only one approval is ever recorded.
  const results = await Promise.allSettled([press(), press()]);
  for (const result of results) if (result.status === "rejected") assert.match(String(result.reason), /Please retry/);
  const first = await press();
  assert.equal(await count("personal_delivery_decisions"), 1);
  exchange = undefined;
  // The recorded answer survives the conversation closing and returns no private data.
  assert.deepEqual(await confirmDeliveryQuoteTerms(db, deps, buyer, id, "s1", review.token, "e"),
    { status: "approved", revision: first.revision });
});

test("a row held elsewhere ends in a plain request to retry, with nothing recorded", async () => {
  const id = await ready();
  const review = await reviewDeliveryQuoteTerms(db, deps, buyer, id, "s1");
  let release!: () => void, holding!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const held = new Promise<void>((resolve) => { holding = resolve; });
  const blocker = peer.transaction(async (tx) => {
    await tx.queryOne("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner.userId]);
    holding();
    await released;
  });
  await held;
  try {
    await assert.rejects(confirmDeliveryQuoteTerms(db, deps, buyer, id, "s1", review.token, "e"), /Please retry/);
    assert.equal(await count("personal_delivery_decisions"), 0);
  } finally {
    release();
    await blocker;
  }
  await confirmDeliveryQuoteTerms(db, deps, buyer, id, "s1", review.token, "e");
  assert.equal(await count("personal_delivery_decisions"), 1);
});

test("the delivery fee is added once, to whoever pays it", async () => {
  const buyerPays = await quoted();
  assert.deepEqual(buyerPays.view.quotes.map((q) => [q.courier, q.feeKobo, q.buyerKobo, q.ownerKobo]),
    [["fast", 250_000, 40_250_000, 0], ["slow", 400_000, 40_400_000, 0]]);
  await db.execute("DELETE FROM personal_delivery_arrangements");
  const ownerPays = await quoted({ payer: "owner" });
  assert.deepEqual(ownerPays.view.quotes.map((q) => [q.buyerKobo, q.ownerKobo]), [[40_000_000, 250_000], [40_000_000, 400_000]]);
});

test("incomplete, stale or failing quotes are left out, and none means arrange it yourselves", async () => {
  fast = () => answer(null);
  slow = () => answer(400_000);
  assert.deepEqual((await quoted()).view.quotes.map((q) => q.courier), ["slow"]);
  for (const broken of [
    () => answer(250_000, { currency: "USD" }), () => answer(1.5), () => answer(-1), () => answer(Number.MAX_SAFE_INTEGER),
    () => answer(250_000, { charges: [] }), () => answer(250_000, { validUntil: new Date(0).toISOString() }),
    () => answer(250_000, { window: " " }), () => { throw new Error("courier down"); },
  ]) {
    await db.execute("DELETE FROM personal_delivery_arrangements");
    fast = broken; slow = broken;
    const { view } = await quoted();
    assert.equal(view.outcome, "manual_handoff");
    assert.deepEqual(view.quotes, []);
  }
});

test("a silent courier is given up on, and its late price is ignored", async () => {
  const id = await ready();
  await approve(buyer, id);
  await approve(owner, id);
  let late!: (value: Answer) => void;
  fast = () => new Promise<Answer>((resolve) => { late = resolve; });
  const view = await requestDeliveryQuotes(db, { ...deps, quoteTimeoutMs: 100 }, buyer, id);
  assert.deepEqual(view.quotes.map((q) => q.courier), ["slow"]);
  assert.equal(calls.length, 2);
  late(answer(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await count("personal_delivery_quotes"), 1);
  fast = slow = () => new Promise<Answer>(() => {});
  await db.execute("DELETE FROM personal_delivery_quotes");
  assert.equal((await requestDeliveryQuotes(db, { ...deps, quoteTimeoutMs: 100 }, buyer, id)).outcome, "manual_handoff");
});

test("prices that arrive after an address changed are dropped", async () => {
  const id = await ready();
  await approve(buyer, id);
  await approve(owner, id);
  fast = async () => { await saveDeliveryPoint(db, deps, buyer, id, { ...destination, address: "9 Moved" }); return answer(1); };
  assert.deepEqual((await requestDeliveryQuotes(db, deps, buyer, id)).quotes, []);
  assert.equal(await count("personal_delivery_quotes"), 0);
});

test("the saved-request check needs the exact agreed quote and a real guarantee", async () => {
  const latestAt = new Date(Date.now() + 86_400_000).toISOString();
  fast = () => answer(250_000, { window: "Guaranteed by tonight" });
  slow = () => answer(400_000, { guaranteedArrival: { latestAt, proof: "test-proof" } });
  const { view } = await quoted();
  const [unproven, proven] = view.quotes;
  const input = { tenantId: "neo", buyerUserId: buyer.userId, exchangeId, itemReference: reference, listingVersion: 3,
    quoteId: unproven.id, destinationRevision: unproven.destinationRevision, quantity: 1, itemSubtotalKobo: 40_000_000,
    payer: "buyer" as const };
  const check = (patch: object = {}) => db.transaction((tx) => checkDeliveryQuote(tx, deps, { ...input, ...patch }));
  assert.deepEqual(await check(), { eligible: true, buyerTotalKobo: 40_250_000 });
  assert.deepEqual(await check({ arriveBy: latestAt }), { eligible: false });
  assert.deepEqual(await check({ quoteId: proven.id, arriveBy: latestAt }), { eligible: true, buyerTotalKobo: 40_400_000 });
  assert.deepEqual(await check({ quoteId: proven.id, arriveBy: new Date(0).toISOString() }), { eligible: false });
  for (const patch of [{ buyerUserId: owner.userId }, { tenantId: "other" }, { listingVersion: 2 }, { quantity: 2 },
    { itemSubtotalKobo: 1 }, { payer: "owner" }, { destinationRevision: 1 }, { quoteId: "x" }, { itemReference: "x" }]) {
    assert.deepEqual(await check(patch), { eligible: false }, JSON.stringify(patch));
  }
  await db.execute("UPDATE personal_delivery_quotes SET valid_until = clock_timestamp()");
  assert.deepEqual(await check(), { eligible: false });
});

test("an arrival before now or before pickup is not proof of arrival", async () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  // Collection opens in one hour.
  fast = () => answer(250_000, { guaranteedArrival: { latestAt: at(-60_000), proof: "test-proof" } });
  slow = () => answer(400_000, { guaranteedArrival: { latestAt: at(1_800_000), proof: "test-proof" } });
  const { view } = await quoted();
  assert.deepEqual(view.quotes.map((q) => q.guaranteedLatestArrival), [null, null]);
  for (const quote of view.quotes) {
    const result = await db.transaction((tx) => checkDeliveryQuote(tx, deps, { tenantId: "neo", buyerUserId: buyer.userId,
      exchangeId, itemReference: reference, listingVersion: 3, quoteId: quote.id, destinationRevision: quote.destinationRevision,
      quantity: 1, itemSubtotalKobo: 40_000_000, payer: "buyer", arriveBy: at(86_400_000) }));
    assert.deepEqual(result, { eligible: false });
  }
});

test("once the pickup window closes, prices neither count nor get requested", async () => {
  const closing = () => ({ collectAfter: new Date(Date.now() - 1000).toISOString(), collectBefore: new Date(Date.now() + 1500).toISOString() });
  const passed = () => new Promise((resolve) => setTimeout(resolve, 1600));
  const { id, view } = await quoted(closing());
  const [quote] = view.quotes;
  const check = () => db.transaction((tx) => checkDeliveryQuote(tx, deps, { tenantId: "neo", buyerUserId: buyer.userId,
    exchangeId, itemReference: reference, listingVersion: 3, quoteId: quote.id, destinationRevision: quote.destinationRevision,
    quantity: 1, itemSubtotalKobo: 40_000_000, payer: "buyer" }));
  assert.equal((await check()).eligible, true);
  await passed();
  calls.length = 0;
  assert.deepEqual((await viewDelivery(db, deps, buyer, id)).quotes, []);
  assert.deepEqual(await check(), { eligible: false });
  assert.equal((await requestDeliveryQuotes(db, deps, buyer, id)).outcome, "manual_handoff");
  assert.equal(calls.length, 0);
});

test("a price that arrives after the pickup window closed is not saved", async () => {
  const id = await ready({ collectAfter: new Date(Date.now() - 1000).toISOString(),
    collectBefore: new Date(Date.now() + 1500).toISOString() });
  await approve(buyer, id);
  await approve(owner, id);
  fast = slow = async () => { await new Promise((resolve) => setTimeout(resolve, 1700)); return answer(1); };
  assert.equal((await requestDeliveryQuotes(db, deps, buyer, id)).outcome, "manual_handoff");
  assert.equal(await count("personal_delivery_quotes"), 0);
});

test("the saved-request check refuses a conversation whose owner differs", async () => {
  const { view } = await quoted();
  const [quote] = view.quotes;
  exchange = { ...exchange!, ownerUserId: stranger.userId };
  const result = await db.transaction((tx) => checkDeliveryQuote(tx, deps, { tenantId: "neo", buyerUserId: buyer.userId,
    exchangeId, itemReference: reference, listingVersion: 3, quoteId: quote.id, destinationRevision: quote.destinationRevision,
    quantity: 1, itemSubtotalKobo: 40_000_000, payer: "buyer" }));
  assert.deepEqual(result, { eligible: false });
});

test("closing, expiry and erasure remove the private details", async () => {
  const tables = ["personal_delivery_points", "personal_delivery_decisions", "personal_delivery_quotes"];
  const empty = async () => { for (const table of tables) assert.equal(await count(table), 0, table); };
  const first = await quoted();
  assert.equal(await closeDelivery(db, stranger, first.id), false);
  exchange = undefined;
  assert.equal(await closeDelivery(db, owner, first.id), true);
  await empty();

  exchange = { buyerUserId: buyer.userId, ownerUserId: owner.userId, itemReference: reference, listingVersion: 3, conversationRevision: 1 };
  await quoted();
  assert.equal(await purgeAbandonedDeliveries(db), 0);
  await db.execute("UPDATE personal_delivery_arrangements SET updated_at = updated_at - interval '25 hours'");
  assert.equal(await purgeAbandonedDeliveries(db), 1);
  await empty();

  await quoted();
  await db.transaction((tx) => eraseParticipantDeliveries(tx, buyer.userId));
  await empty();
  assert.equal(await count("personal_delivery_arrangements"), 0);
  assert.equal((await db.queryOne<{ n: number }>(
    "SELECT count(*)::int AS n FROM platform_pending_confirmations WHERE domain='personal-delivery' AND actor_id=$1", [buyer.userId]))!.n, 0);
});

test("a new listing version or conversation revision discards the old arrangement", async () => {
  const first = await quoted();
  exchange = { ...exchange!, conversationRevision: 2 };
  await assert.rejects(viewDelivery(db, deps, buyer, first.id), DeliveryUnavailableError);
  const next = await openDelivery(db, deps, buyer, exchangeId);
  assert.notEqual(next.id, first.id);
  assert.equal(await count("personal_delivery_points"), 0);
});
