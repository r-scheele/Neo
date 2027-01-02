import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser, getMerchant, getUser } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { processPaymentAdjustmentEvent } from "../src/commerce/payment-adjustments";
import { executeSellerOrderFulfilmentAction } from "../src/commerce/seller-conversation-actions";
import { applySellerOrderAction } from "../src/commerce/seller-orders";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, getOutboxCommand, receiveInboxEvent, replayInboxEvent, replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce, type OutboxCommand } from "../src/shared/durable-queue";
import { runOperationsConvergenceScan } from "../src/shared/operations/convergence-scanner";
import { getPayment, initiatePayment, mockPaymentProvider, processPaymentWebhook, type PaymentRecord } from "../src/shared/payments";
import { createRuntimeWorkerHandlers, reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";
import { confirmShipmentQuote, latestPendingShipmentQuote, mockLogisticsProvider, processTrackingWebhook, queueShipmentBooking, shipmentForOrder, type LogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const system = { actorType: "system" as const, actorId: "courier-booking-hold" };
const ALL = 11_000_00;
const PART = 5_000_00;
const WAIT = 11 * 60_000;
let db: AppDatabase;
let peer: AppDatabase;
let shop: { buyerId: string; ownerId: string; adminId: string; merchantId: string; storeId: string; pickupAddressId: string; deliveryAddressId: string };

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  const buyer = await createUser(db, { phoneNumber: "+2348011111111", roles: ["buyer"] });
  const owner = await createUser(db, { phoneNumber: "+2348022222222", roles: ["merchant_owner"] });
  const admin = await createUser(db, { phoneNumber: "+2348033333333", roles: ["ops_admin"] });
  const address = { recipientName: "Ada", phoneNumber: owner.phoneNumber, line1: "12 Market Road", city: "Ikeja", state: "Lagos" };
  const pickup = await createAddress(db, { ...address, userId: owner.id });
  const delivery = await createAddress(db, { ...address, userId: buyer.id });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Hold Store", category: "fashion", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id });
  const store = await createStore(db, { merchantId: merchant.id, name: "Hold Store", slug: "hold-store" });
  shop = { buyerId: buyer.id, ownerId: owner.id, adminId: admin.id, merchantId: merchant.id, storeId: store.id, pickupAddressId: pickup.id, deliveryAddressId: delivery.id };
});
after(async () => { await peer?.close(); await db?.close(); });
// A failed test must not leave a command that the next test's worker would run.
afterEach(async () => { await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE status IN ('pending', 'retry', 'processing', 'dead_letter', 'reconciling')"); });

type Ask = () => ReturnType<LogisticsProvider["createShipment"]>;
type Sale = { orderId: string; payment: PaymentRecord; quoteId: string; asked: string[]; courier: (answer?: (ask: Ask) => ReturnType<Ask>) => LogisticsProvider };
type Booking = Sale & { id: string };

/** An order that is ready for the courier, with a price that the seller asked for. */
async function readyOrder(): Promise<Sale> {
  const product = await createProduct(db, { storeId: shop.storeId, title: "Hold Shoe", category: "fashion", basePrice: 10_000_00 });
  const variant = await createProductVariant(db, { productId: product.id, sku: `HOLD-${randomUUID()}`, name: "Default", price: 10_000_00, initialStock: 5 });
  await publishProduct(db, product.id);
  const order = await createOrderFromVariant(db, { ...shop, productVariantId: variant.id, quantity: 1, deliveryFee: 1_000_00, actor: system });
  const { providerReference } = await initiatePayment(db, { orderId: order.id, actor: system });
  const { payment } = await processPaymentWebhook(db, { payload: { eventId: randomUUID(), providerReference, status: "confirmed" } });
  assert.equal(payment.amount, ALL);
  for (const next of ["accepted", "preparing", "ready_for_dispatch"] as const) await transitionOrderStatus(db, order.id, next, system);
  const asked: string[] = [];
  const courier: Sale["courier"] = (answer) => ({ ...mockLogisticsProvider, async createShipment(request) {
    asked.push(request.idempotencyKey ?? "direct");
    const ask: Ask = () => mockLogisticsProvider.createShipment(request);
    return await (answer ? answer(ask) : ask());
  } });
  await sellerDoes("request_dispatch", order.id, courier());
  return { orderId: order.id, payment, quoteId: (await latestPendingShipmentQuote(db, order.id))!.id, asked, courier };
}

async function sellerDoes(intent: "request_dispatch" | "confirm_dispatch", orderId: string, logisticsProvider: LogisticsProvider, logisticsDeliveryMode: "outbox" | "direct" = "outbox") {
  return await applySellerOrderAction(db, { merchant: await getMerchant(db, shop.merchantId), user: await getUser(db, shop.ownerId), order: await getOrder(db, orderId), intent, logisticsProvider, logisticsDeliveryMode });
}

/** The seller confirmed the courier, and the booking is in the queue. */
async function queuedBooking(): Promise<Booking> {
  const sale = await readyOrder();
  await sellerDoes("confirm_dispatch", sale.orderId, sale.courier());
  return { ...sale, id: (await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE idempotency_key = $1", [`logistics_book:${sale.quoteId}`]))!.id };
}

type Report = { status: "opened" | "won" | "lost"; amount?: number };
const eventOf = (sale: Sale, { status, amount = ALL }: Report) => ({
  kind: "adjustment" as const, eventId: randomUUID(), providerReference: sale.payment.providerReference!, providerCaseReference: `case-${sale.payment.id}`, adjustmentType: "chargeback" as const,
  status, amount, currency: "NGN" as const, occurredAt: new Date().toISOString(), rawPayload: { synthetic: true } });
/** The message as the web receives it. The worker reads it later. */
async function receive(sale: Sale, what: Report) {
  const event = eventOf(sale, what);
  return (await receiveInboxEvent(db, { provider: "mock", eventType: "payment_adjustment_callback", providerEventId: event.eventId, conversationKey: event.providerReference, payload: event })).event.id;
}
const report = async (sale: Sale, status: Report["status"], amount?: number, on = db) => await processPaymentAdjustmentEvent(on, { provider: "mock", event: eventOf(sale, { status, amount }) });

const runtimeOn = (on: AppDatabase, logisticsProvider: LogisticsProvider) => createRuntimeWorkerHandlers(on, {
  whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider, logisticsProvider, conversationPlanner: mockConversationPlanner,
  whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true });

/** Turns of the real worker until it has nothing left, or put the booking off. Returns the booking as the queue holds it then. */
async function work(booking: Booking, options: { answer?: (ask: Ask) => ReturnType<Ask>; on?: AppDatabase; in?: number; afterClaim?: () => Promise<unknown> } = {}): Promise<OutboxCommand> {
  const on = options.on ?? db;
  const runtime = runtimeOn(on, booking.courier(options.answer));
  const now = options.in === undefined ? undefined : new Date(Date.now() + options.in).toISOString();
  const putOff = new Set<string>();
  for (let turn = 0; turn < 20; turn++) {
    const done = await runDurableWorkerOnce(on, { ...runtime, async outbox(command) {
      if (command.id === booking.id) await options.afterClaim?.();
      return await runtime.outbox(command);
    } }, { workerId: `courier-${randomUUID()}`, now });
    // The clock of a later turn is ahead of the real one, so a booking that waits would be due again at once.
    if ((!done.inbox && !done.outbox) || (done.outbox && putOff.has(done.outbox.id))) return await getOutboxCommand(db, booking.id);
    if (done.outbox?.status === "pending") putOff.add(done.outbox.id);
  }
  throw new Error("The worker did not come to an end.");
}

/** Until this many workers wait for the payment lock that `peer` holds. */
async function waitUntil(workers: number) {
  for (const deadline = Date.now() + 10_000; ;) {
    const row = await peer.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))");
    if (Number(row!.count) >= workers) return;
    assert.ok(Date.now() < deadline, "the worker must wait for the payment lock");
    await delay(5);
  }
}

/** The courier answers, and Neo cannot save the shipment. */
async function withoutShipments(action: () => Promise<unknown>) {
  await db.execute("CREATE FUNCTION no_shipment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$");
  await db.execute("CREATE TRIGGER no_shipment BEFORE INSERT ON shipments FOR EACH ROW EXECUTE FUNCTION no_shipment()");
  try { await action(); } finally { await db.execute("DROP TRIGGER no_shipment ON shipments"); await db.execute("DROP FUNCTION no_shipment()"); }
}

const stateOf = async (booking: Booking) => {
  const command = await getOutboxCommand(db, booking.id);
  return { command: command.status, attempts: command.attempts, asked: booking.asked.length, isBooked: Boolean(await shipmentForOrder(db, booking.orderId)), order: (await getOrder(db, booking.orderId)).status };
};
/** The seller lets the first price expire, takes a new one and confirms it. */
async function newPrice(first: Booking): Promise<Booking> {
  await db.execute("UPDATE shipment_quotes SET expires_at = created_at WHERE id = $1", [first.quoteId]);
  for (const intent of ["request_dispatch", "confirm_dispatch"] as const) await sellerDoes(intent, first.orderId, first.courier());
  const quoteId = (await latestPendingShipmentQuote(db, first.orderId))!.id;
  assert.notEqual(quoteId, first.quoteId);
  return { ...first, quoteId, id: (await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE idempotency_key = $1", [`logistics_book:${quoteId}`]))!.id };
}
/** A query of the runbook as staff run it, in a session that cannot write. */
const staffQuery = async (name: string) => await db.transaction(async (session) => {
  await session.execute("SET TRANSACTION READ ONLY");
  return await session.query<Record<string, string | null>>(readFileSync(new URL(`../scripts/${name}.sql`, import.meta.url), "utf8").replace(/;\s*$/, ""));
});
const waiting = { command: "pending", attempts: 0, asked: 0, isBooked: false, order: "ready_for_dispatch" };
const booked = { command: "completed", attempts: 1, asked: 1, isBooked: true, order: "ready_for_dispatch" };
const unclear = { command: "reconciling", attempts: 1, asked: 1, isBooked: false, order: "ready_for_dispatch" };

for (const result of [{ status: "won" }, { status: "lost", amount: PART }, { status: "lost" }] as Report[]) {
  const name = result.status === "won" ? "won" : result.amount ? "lost for a part" : "lost";
  test(`a courier that was ordered before a chargeback opened is booked after its end, if the order goes on: ${name}`, async () => {
    const booking = await queuedBooking();
    await receive(booking, { status: "opened", amount: result.amount });
    // The booking tries more often than a failing command may, and keeps waiting.
    for (let round = 0; round < 10; round++) await work(booking, { in: round * WAIT });
    assert.deepEqual(await stateOf(booking), waiting);
    await report(booking, result.status, result.amount);
    await work(booking, { in: 10 * WAIT });
    await work(booking, { in: 11 * WAIT });
    const isOver = result.status === "lost" && !result.amount;
    assert.deepEqual(await stateOf(booking), isOver ? { ...waiting, command: "dead_letter", attempts: 1, order: "refunded" } : booked);
  });
}

test("a chargeback that waits in the queue behind other messages stops the booking too", async () => {
  const booking = await queuedBooking();
  for (const other of [await readyOrder(), await readyOrder(), booking]) await receive(other, { status: "opened", amount: PART });
  await work(booking);
  assert.deepEqual(await stateOf(booking), waiting);
  await receive(booking, { status: "won", amount: PART });
  await work(booking, { in: WAIT });
  await work(booking, { in: 2 * WAIT });
  assert.deepEqual(await stateOf(booking), booked);
});

test("a chargeback that opens after the seller's check, after the claim or in front of the courier call stops the booking", async () => {
  const checked = await readyOrder();
  await report(checked, "opened", PART);
  // What the web does when its check ran just before the chargeback.
  const { id } = await queueShipmentBooking(db, { quoteId: checked.quoteId, orderId: checked.orderId, provider: checked.courier(), actor: system, traceId: "late" });
  await work({ ...checked, id });
  assert.deepEqual(await stateOf({ ...checked, id }), waiting);

  const claimed = await queuedBooking();
  await work(claimed, { afterClaim: async () => await report(claimed, "opened", PART, peer) });
  assert.deepEqual(await stateOf(claimed), waiting);

  const last = await queuedBooking();
  let turn!: Promise<unknown>;
  await peer.withAdvisoryLock(`payment-adjustment:${last.payment.id}`, async () => {
    turn = work(last);
    await waitUntil(1);
    await report(last, "opened", PART, peer);
  });
  await turn;
  assert.deepEqual(await stateOf(last), waiting);
  for (const booking of [{ ...checked, id }, claimed, last]) {
    await report(booking, "won", PART);
    await work(booking, { in: WAIT });
    assert.deepEqual(await stateOf(booking), booked);
  }
});

test("a courier that was asked before the chargeback opened stays booked once, and its tracking goes on", async () => {
  for (const result of ["won", "lost"] as const) {
    const booking = await queuedBooking();
    await work(booking, { answer: async (ask) => { await report(booking, "opened", PART, peer); return await ask(); } });
    await work(booking, { in: WAIT });
    assert.deepEqual(await stateOf(booking), booked);
    const { trackingNumber } = (await shipmentForOrder(db, booking.orderId))!;
    for (const status of ["picked_up", "in_transit", "delivered"] as const) await processTrackingWebhook(db, { payload: { eventId: randomUUID(), trackingNumber, status } });
    assert.equal((await getOrder(db, booking.orderId)).status, "delivered", "tracking does not wait for the money");
    await report(booking, result, PART);
    assert.deepEqual([(await getOrder(db, booking.orderId)).status, (await getPayment(db, booking.payment.id)).status], ["delivered", result === "won" ? "confirmed" : "partially_refunded"]);
  }
});

test("an order that lost all of its money gets no new courier, and one that was already asked is saved and tracked", async () => {
  const early = await queuedBooking();
  let turn!: Promise<unknown>;
  await peer.withAdvisoryLock(`payment-adjustment:${early.payment.id}`, async () => {
    turn = work(early);
    await waitUntil(1);
    await report(early, "opened", ALL, peer);
    await report(early, "lost", ALL, peer);
  });
  await turn;
  assert.deepEqual(await stateOf(early), { ...waiting, command: "dead_letter", attempts: 1, order: "refunded" });

  for (const isSaved of [true, false]) {
    const booking = await queuedBooking();
    const lose = async () => { await report(booking, "opened", ALL, peer); await report(booking, "lost", ALL, peer); };
    if (isSaved) await work(booking, { answer: async (ask) => { await lose(); return await ask(); } });
    else {
      await withoutShipments(async () => await work(booking));
      await lose();
      await reconcileProviderCommandSucceeded(db, booking.id, { actor: { actorType: "admin", actorId: shop.adminId }, note: "Seen at the courier." });
    }
    assert.deepEqual(await stateOf(booking), { ...booked, order: "refunded" });
    const { id, trackingNumber } = (await shipmentForOrder(db, booking.orderId))!;
    for (const status of ["picked_up", "delivered"] as const) await processTrackingWebhook(db, { payload: { eventId: randomUUID(), trackingNumber, status } });
    const order = await getOrder(db, booking.orderId);
    assert.deepEqual([order.status, order.shipmentId, (await shipmentForOrder(db, booking.orderId))!.status], ["refunded", id, "delivered"]);
  }
});

test("a worker that takes over during the courier call never asks again, and the late answer still counts", async () => {
  for (const answered of [true, false]) {
    const booking = await queuedBooking();
    let answer!: () => void, isAsked!: () => void;
    const asked = new Promise<void>((resolve) => { isAsked = resolve; }), gate = new Promise<void>((resolve) => { answer = resolve; });
    const slow = work(booking, { on: peer, answer: async (ask) => { isAsked(); await gate; if (!answered) throw new Error("socket hang up"); return await ask(); } });
    const ended = slow.then(() => undefined, (error: Error) => error.message);
    await asked;
    await report(booking, "opened", PART);
    const taken = await work(booking, { in: 31_000 });
    assert.match(taken.errorMessage ?? "", new RegExp(`did not see the answer.*logistics_book:${booking.quoteId}`));
    assert.deepEqual(await stateOf(booking), { ...unclear, attempts: 2 });
    answer();
    await ended;
    assert.deepEqual(await stateOf(booking), answered ? { ...booked, attempts: 2 } : { ...unclear, attempts: 2 });
  }
});

test("two workers that both wait to ask the courier book it once", async () => {
  const booking = await queuedBooking();
  const turns: Array<Promise<unknown>> = [];
  await peer.withAdvisoryLock(`payment-adjustment:${booking.payment.id}`, async () => {
    for (const later of [0, 31_000]) {
      turns.push(work(booking, { in: later }).catch(() => undefined));
      await waitUntil(turns.length);
    }
  });
  await Promise.all(turns);
  assert.ok(booking.asked.length <= 1);
  await work(booking, { in: WAIT });
  await work(booking, { in: 2 * WAIT });
  const { command, asked, isBooked } = await stateOf(booking);
  assert.deepEqual([command, asked, isBooked], ["completed", 1, true]);
});

test("only a clear refusal by the courier lets a booking go out again", async () => {
  const failed = (message: string, status?: number) => async () => { throw Object.assign(new Error(message), { status }); };
  for (const answer of [failed("Sendbox request failed (503).", 503), failed("Unexpected token < in JSON"), failed("Sendbox booking fee does not match the accepted quote."), failed("Conflict", 409)]) {
    const booking = await queuedBooking();
    for (const later of [0, WAIT, 60 * WAIT]) await work(booking, { answer, in: later });
    assert.deepEqual(await stateOf(booking), unclear);
  }
  const busy = await queuedBooking();
  await work(busy, { answer: failed("Slow down", 429) });
  assert.equal((await stateOf(busy)).command, "retry");
  await report(busy, "opened", PART);
  await work(busy, { in: WAIT });
  assert.deepEqual(await stateOf(busy), { ...waiting, attempts: 1, asked: 1 }, "a hold stops the repeat as well");
  await report(busy, "won", PART);
  await work(busy, { in: 2 * WAIT });
  assert.deepEqual(await stateOf(busy), { ...booked, attempts: 2, asked: 2 });

  const refused = await queuedBooking();
  await work(refused, { answer: failed("Invalid address", 400), in: 0 });
  await work(refused, { in: WAIT });
  assert.deepEqual(await stateOf(refused), { ...unclear, command: "dead_letter" });
});

test("staff can finish an unclear booking during the hold, and one that they send again waits for its end", async () => {
  const admin = { actorType: "admin" as const, actorId: shop.adminId };
  const lost = await queuedBooking();
  await withoutShipments(async () => await work(lost));
  assert.deepEqual(await stateOf(lost), unclear);
  await report(lost, "opened", PART);
  await reconcileProviderCommandSucceeded(db, lost.id, { actor: admin, note: "Seen at the courier." });
  assert.deepEqual(await stateOf(lost), booked);

  const absent = await queuedBooking();
  await work(absent, { answer: async () => { throw new Error("The operation timed out"); } });
  assert.deepEqual(await stateOf(absent), unclear);
  await report(absent, "opened", PART);
  await replayOutboxCommand(db, absent.id, admin);
  await work(absent);
  assert.deepEqual(await stateOf(absent), { ...waiting, asked: 1 });
  await report(absent, "won", PART);
  await work(absent, { in: WAIT });
  assert.deepEqual(await stateOf(absent), { ...booked, asked: 2 });
});

test("the operations scan does not lose a booking that waits", async () => {
  const booking = await queuedBooking();
  const scan = async (later: number) => await runOperationsConvergenceScan(db, { idempotencyKey: randomUUID(), ownerAdminId: shop.adminId, mode: "blocking", now: new Date(Date.now() + later).toISOString() });
  const blocks = async () => Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM operations_effect_blocks WHERE status = 'active' AND scope_id = $1", [booking.quoteId]))!.count);
  await report(booking, "opened", PART);
  await work(booking);
  await scan(9 * 60_000);
  assert.equal(await blocks(), 0, "a booking that waits for a chargeback is not a stuck one");
  // The worker was off for an hour, so the scan blocks the booking.
  await scan(6 * WAIT);
  assert.equal(await blocks(), 1);
  await report(booking, "won", PART);
  for (let round = 6; round < 16; round++) await work(booking, { in: round * WAIT });
  assert.deepEqual(await stateOf(booking), waiting, "the block keeps it waiting, however often it tries");
  await scan(15 * WAIT + 1_000);
  assert.equal(await blocks(), 0);
  await work(booking, { in: 16 * WAIT });
  assert.deepEqual(await stateOf(booking), booked);
});

test("a courier that is booked without the queue waits for the chargeback too", async () => {
  const sale = await readyOrder();
  const book = async () => await confirmShipmentQuote(db, { quoteId: sale.quoteId, orderId: sale.orderId, provider: sale.courier(), actor: system });
  await report(sale, "opened", PART);
  await assert.rejects(book(), /on hold/);
  assert.deepEqual([sale.asked.length, await shipmentForOrder(db, sale.orderId)], [0, undefined]);
  await report(sale, "won", PART);
  assert.equal((await book()).status, "booked");
  assert.equal(sale.asked.length, 1);
});

test("a booking that an older release took and did not finish is never asked again by itself", async () => {
  const admin = { actorType: "admin" as const, actorId: shop.adminId };
  // An older release stores nothing before it asks. It stopped during the call, it got a 503 and wanted to repeat, or it took a booking that this release had kept waiting.
  for (const left of ["stopped", "retry", "waited before"] as const) {
    const booking = await queuedBooking();
    if (left === "waited before") { await report(booking, "opened", PART); await work(booking); await report(booking, "won", PART); }
    assert.equal((await claimNextOutboxCommand(db, "older-release", { now: new Date(Date.now() + WAIT).toISOString() }))?.id, booking.id);
    if (left === "retry") await db.execute("UPDATE outbox_commands SET status = 'retry', next_attempt_at = created_at WHERE id = $1", [booking.id]);
    for (const later of [2, 3, 20]) await work(booking, { in: later * WAIT });
    assert.deepEqual(await stateOf(booking), { ...unclear, attempts: 2, asked: 0 }, left);
    assert.match((await getOutboxCommand(db, booking.id)).errorMessage ?? "", /may have asked the courier.*Look at the courier for logistics_book:/);
    await assert.rejects(reconcileProviderCommandSucceeded(db, booking.id, { actor: admin, providerReference: "seen-there", note: "Seen at the courier." }), /Stored courier response/, "Neo has no answer to save");
    // Staff looked, and the courier does not have it.
    await replayOutboxCommand(db, booking.id, admin);
    await work(booking);
    assert.deepEqual(await stateOf(booking), booked, left);
  }
});

test("a chargeback message that failed for good keeps the booking waiting until staff replay it", async () => {
  for (const result of [{ status: "won" }, { status: "lost", amount: PART }] as Report[]) {
    const booking = await queuedBooking();
    const id = await receive(booking, { status: "opened", amount: result.amount });
    await db.execute("UPDATE inbox_events SET status = 'dead_letter' WHERE id = $1", [id]);
    for (const later of [0, 1, 50]) await work(booking, { in: later * WAIT });
    assert.deepEqual(await stateOf(booking), waiting);
    await replayInboxEvent(db, id, { actorType: "admin", actorId: shop.adminId });
    for (const later of [51, 52]) await work(booking, { in: later * WAIT });
    assert.deepEqual(await stateOf(booking), waiting, "now the hold keeps it");
    await report(booking, result.status, result.amount);
    await work(booking, { in: 53 * WAIT });
    assert.deepEqual(await stateOf(booking), booked);
  }
});

test("a new price does not bring a second courier while the first booking is unclear", async () => {
  const admin = { actorType: "admin" as const, actorId: shop.adminId };
  for (const isThere of [true, false]) {
    const first = await queuedBooking();
    if (isThere) await withoutShipments(async () => await work(first));
    else await work(first, { answer: async () => { throw new Error("The operation timed out"); } });
    assert.deepEqual(await stateOf(first), unclear);
    const second = await newPrice(first);
    for (const later of [0, 1, 50]) await work(second, { in: later * WAIT });
    assert.deepEqual(await stateOf(second), { ...waiting, asked: 1 });
    if (isThere) await reconcileProviderCommandSucceeded(db, first.id, { actor: admin, note: "Seen at the courier." });
    else await resolveOutboxReconciliation(db, first.id, { outcome: "failed", actor: admin, note: "The courier does not have it." });
    await work(second, { in: 51 * WAIT });
    assert.deepEqual(await stateOf(second), { ...booked, asked: isThere ? 1 : 2 });
    assert.equal((await getOutboxCommand(db, first.id)).status, isThere ? "completed" : "dead_letter");
  }
});

test("a booking waits while a part is refunded and a chargeback takes another part, and goes out only when money is left", async () => {
  for (const refunded of [3_000_00, 6_000_00]) for (const when of ["before", "during"] as const) {
    const booking = await queuedBooking();
    const refund = async () => await processPaymentAdjustmentEvent(db, { provider: "mock", event: { ...eventOf(booking, { status: "opened", amount: refunded }), providerCaseReference: `refund-${booking.payment.id}`, adjustmentType: "refund", status: "succeeded" } });
    if (when === "before") await refund();
    await receive(booking, { status: "opened", amount: PART });
    await work(booking);
    if (when === "during") await refund();
    for (const later of [1, 2]) await work(booking, { in: later * WAIT });
    assert.deepEqual([(await stateOf(booking)).command, booking.asked.length], ["pending", 0], `${refunded} ${when}`);
    await report(booking, "lost", PART);
    for (const later of [3, 4]) await work(booking, { in: later * WAIT });
    const { command, asked } = await stateOf(booking);
    console.log(`## refund ${refunded / 100} ${when} the chargeback, 5000 of 11000 lost: ${JSON.stringify({ ...await stateOf(booking), payment: (await getPayment(db, booking.payment.id)).status })}`);
    assert.deepEqual([command, asked], refunded + PART < ALL ? ["completed", 1] : ["dead_letter", 0], `${refunded} ${when}`);
  }
});

test("a booking that an older release ended keeps a new price waiting until staff looked, unless the courier certainly has nothing", async () => {
  const admin = { actorType: "admin" as const, actorId: shop.adminId };
  const wasDisputed = "Cannot create shipment for order in disputed status.";
  const cases: Array<[string, "may have it" | "not asked", { attempts?: number; isReplayed?: boolean; note?: string }?]> = [
    ["Sendbox booking fee does not match the accepted quote.", "may have it"], ["Unexpected token '<' is not valid JSON", "may have it"], ["Invalid address", "may have it"],
    ["Sendbox request failed (503).", "may have it", { attempts: 8 }], ["Sendbox request failed (409).", "may have it"], ["Kwik request failed (200).", "may have it"],
    [wasDisputed, "may have it", { attempts: 2 }], [wasDisputed, "may have it", { isReplayed: true }], [`The courier says: ${wasDisputed}`, "may have it"],
    [wasDisputed, "not asked"], ["Logistics command provider kwik is not configured.", "not asked"], [`Address not found: ${randomUUID()}`, "not asked"],
    ["Sendbox booking requires a catalogue weight for every ordered variant.", "not asked"], ["Kwik request failed (400).", "not asked"], ["Invalid address", "not asked", { attempts: 3, note: '{"notAskedIn":3}' }],
  ];
  for (const [error, courier, { attempts = 1, isReplayed = false, note = null } = {}] of cases) {
    const name = `${error} ${attempts} ${isReplayed}`, first = await queuedBooking();
    const end = async () => await db.execute("UPDATE outbox_commands SET status = 'dead_letter', attempts = $2, error_message = $3, response_json = $4 WHERE id = $1", [first.id, attempts, error, note]);
    await end();
    if (isReplayed) { await replayOutboxCommand(db, first.id, admin); await end(); }
    const second = await newPrice(first), mayHaveIt = courier === "may have it";
    for (const later of [0, 1, 50]) await work(second, { in: later * WAIT });
    assert.deepEqual(await stateOf(second), mayHaveIt ? waiting : booked, name);
    if (!mayHaveIt) continue;
    const line = async (query: string, booking: Booking) => (await staffQuery(query)).find((row) => row.command_id === booking.id || row.id === booking.id);
    assert.deepEqual([(await line("courier-bookings", first))?.courier, (await line("courier-bookings", second))?.waits_for], [courier, "another booking"], name);
    assert.ok(await line("rollback-check", first), "the older release would book the new price beside it");
    // Staff looked, and the courier does not have it. Nothing is sent, and the new price goes on.
    await resolveOutboxReconciliation(db, first.id, { outcome: "failed", actor: admin, note: "The courier does not have it." });
    await assert.rejects(resolveOutboxReconciliation(db, first.id, { outcome: "failed", actor: admin, note: "Again." }), /Only reconciling/);
    assert.equal(first.asked.length, 0);
    await work(second, { in: 51 * WAIT });
    assert.deepEqual(await stateOf(second), booked, name);
    assert.equal(await line("rollback-check", first), undefined);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_id = $1 AND action = 'outbox.reconciliation_failed' AND actor_id = $2", [first.id, shop.adminId]))!.count), 1);
  }
  // The other way out: staff send the old booking again, and the new price ends with the same shipment.
  const first = await queuedBooking();
  await db.execute("UPDATE outbox_commands SET status = 'dead_letter', attempts = 1, error_message = 'Invalid address' WHERE id = $1", [first.id]);
  const second = await newPrice(first);
  await work(second);
  await replayOutboxCommand(db, first.id, admin);
  await work(first, { in: WAIT });
  await work(second, { in: 2 * WAIT });
  assert.deepEqual([await stateOf(first), await stateOf(second)], [booked, booked]);
  await assert.rejects(resolveOutboxReconciliation(db, first.id, { outcome: "failed", actor: admin, note: "Too late." }), /Only reconciling/);
});

test("the rollback check has a line while the older release would go wrong, and none after a valid end", async () => {
  const lines = async (sale: Sale) => { const { orderNumber } = await getOrder(db, sale.orderId); return (await staffQuery("rollback-check")).filter((row) => row.order_number === orderNumber).map((row) => row.reason); };
  for (const result of [{ status: "won" }, { status: "lost", amount: PART }] as Report[]) {
    const booking = await queuedBooking();
    assert.deepEqual(await lines(booking), [], "a new booking is normal work");
    const id = await receive(booking, { status: "opened", amount: result.amount });
    assert.deepEqual(await lines(booking), ["refund or chargeback message not processed"]);
    await db.execute("UPDATE inbox_events SET status = 'dead_letter' WHERE id = $1", [id]);
    assert.deepEqual(await lines(booking), ["refund or chargeback message not processed"]);
    await replayInboxEvent(db, id, { actorType: "admin", actorId: shop.adminId });
    for (const later of [0, 1]) await work(booking, { in: later * WAIT });
    assert.deepEqual(await lines(booking), ["courier booking not clear", "money on hold, and the order goes on"]);
    await report(booking, result.status, result.amount);
    await work(booking, { in: 3 * WAIT });
    assert.deepEqual([await stateOf(booking), await lines(booking)], [booked, []]);
  }
});

test("the direct check names an order whose direct booking got no answer, also when a repeat is in the queue", async () => {
  const admin = { actorType: "admin" as const, actorId: shop.adminId };
  const line = async (sale: Sale, query = "direct-bookings") => { const { orderNumber } = await getOrder(db, sale.orderId); return (await staffQuery(query)).filter((row) => row.order_number === orderNumber); };
  const next = async (sale: Sale) => (await line(sale)).map((row) => /^(DANGER|Look for order_number and|The seller can|Neo books no)/.exec(row.next_step!)?.[1]);
  /** The courier has the booking, and the older release does not see the answer. */
  const lost = async () => { const sale = await readyOrder(); await assert.rejects(sellerDoes("confirm_dispatch", sale.orderId, sale.courier(() => { throw new Error("timed out"); }), "direct")); assert.deepEqual(sale.asked, ["direct"]); return sale; };
  const queued = async (sale: Sale, isNewPrice: boolean): Promise<Booking> => {
    if (isNewPrice) return await newPrice({ ...sale, id: "" });
    await sellerDoes("confirm_dispatch", sale.orderId, sale.courier());
    return { ...sale, id: (await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE idempotency_key = $1", [`logistics_book:${sale.quoteId}`]))!.id };
  };
  for (const isNewPrice of [false, true]) {
    const sale = await lost();
    assert.deepEqual(await next(sale), ["The seller can"]);
    const booking = await queued(sale, isNewPrice);
    // The other two queries see only a new booking, so this one has to stop the start.
    assert.deepEqual([(await line(booking, "courier-bookings"))[0]?.courier, await line(booking, "rollback-check")], ["not asked", []]);
    for (const [status, step] of [["pending", "DANGER"], ["retry", "DANGER"], ["processing", "DANGER"], ["reconciling", "Look for order_number and"], ["dead_letter", "Look for order_number and"], ["pending", "DANGER"]]) {
      await db.execute("UPDATE outbox_commands SET status = $2 WHERE id = $1", [booking.id, status]);
      assert.deepEqual(await next(booking), [step], status);
    }
    const [row] = await line(booking);
    assert.deepEqual([row!.queued_bookings, row!.queued_references], [`${booking.id} pending`, `logistics_book:${booking.quoteId}`]);
    await assert.rejects(resolveOutboxReconciliation(db, booking.id, { outcome: "failed", actor: admin, note: "Stop it." }), /Only reconciling/);
    await assert.rejects(replayOutboxCommand(db, booking.id, admin), /Only dead-letter or reconciling/);
    // The courier's booking stays, so a developer saves it. The queued one ends with it and asks nobody.
    await db.execute(`INSERT INTO shipments (id, order_id, provider, status, pickup_address_id, delivery_address_id, tracking_number, quoted_fee, promised_delivery_window, provider_reference, provider_payload, created_at, updated_at)
      SELECT $2, order_id, provider, 'booked', pickup_address_id, delivery_address_id, $3, fee, 'Today', $3, '{}', created_at, created_at FROM shipment_quotes WHERE id = $1`, [sale.quoteId, randomUUID(), `found-${sale.orderId}`]);
    assert.deepEqual(await line(booking), []);
    assert.equal((await work(booking)).status, "completed");
    assert.deepEqual(booking.asked, ["direct"]);
  }
  const over = await queued(await lost(), true);
  await db.execute("UPDATE orders SET status = 'refunded' WHERE id = $1", [over.orderId]);
  assert.deepEqual(await next(over), ["Neo books no"]);
  const normal = await queuedBooking();
  await work(normal);
  assert.deepEqual([(await stateOf(normal)).command, await line(normal)], ["completed", []]);
});

test("the direct check warns of a WhatsApp confirmation that a worker may try again, and hides no other step", async () => {
  const owner = "+2348022222222", stranger = "+2348044444444";
  let courier!: LogisticsProvider;
  const runtime = () => createRuntimeWorkerHandlers(db, { whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider, logisticsProvider: courier, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false,
    conversationPlanner: { ...mockConversationPlanner, plan: async (input) => ({ ...await mockConversationPlanner.plan(input), intent: "seller_orders", roleContext: "seller" }) } });
  const send = async (body: string, phone = owner, tenantId?: string) => {
    const eventId = randomUUID(), payload = mockWhatsAppProvider.parseInboundWebhook(JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone, messageType: body.includes(":") ? "interactive" : "text", body }));
    return (await receiveInboxEvent(db, { provider: "mock", eventType: "whatsapp_message", providerEventId: eventId, tenantId, conversationKey: tenantId ? `${tenantId}-route:${phone}` : phone, payload })).event.id;
  };
  const isOver = async (id: string) => ["completed", "dead_letter"].includes((await db.queryOne<{ status: string }>("SELECT status FROM inbox_events WHERE id = $1", [id]))!.status);
  const read = async (id: string) => { for (let turn = 0; turn < 20 && !await isOver(id); turn++) await runDurableWorkerOnce(db, runtime(), { workerId: randomUUID() }); assert.ok(await isOver(id)); };
  const bookings = async ({ orderId }: Sale) => (await db.query("SELECT command.id FROM outbox_commands command JOIN shipment_quotes quote ON quote.id = command.aggregate_id WHERE command.command_type = 'logistics_book' AND quote.order_id = $1", [orderId])).length;
  const message = async (id: string, status: string) => { await db.execute("UPDATE inbox_events SET status = $2, next_attempt_at = created_at, lease_expires_at = created_at WHERE id = $1", [id, status]); };
  const expire = async ({ orderId }: Sale) => { await db.execute("UPDATE shipment_quotes SET expires_at = created_at WHERE order_id = $1", [orderId]); };
  const replace = async (sale: Sale) => { await expire(sale); await sellerDoes("request_dispatch", sale.orderId, sale.courier()); };
  const unclearBooking = async (sale: Sale) => { await sellerDoes("confirm_dispatch", sale.orderId, sale.courier()); await db.execute("UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', attempts = 1 WHERE idempotency_key = $1", [`logistics_book:${sale.quoteId}`]); };
  const withoutIds = async () => { await db.execute("UPDATE chat_sessions SET metadata_json = (metadata_json::jsonb #- '{sellerOrders,dispatchConfirmation,orderId}' #- '{sellerOrders,dispatchConfirmation,quoteId}')::text WHERE conversation_identity = 'whatsapp:' || $1", [owner]); };
  const seller = "The seller can book this order", unclearStep = "Look for order_number and queued_references at the courier. Close this line before anything starts and before replay-outbox.";
  /** What happened to the message or the order, whether the check warns, what else it says, and whether the worker books with the message afterwards. */
  const cases: { name: string; before?: (sale: Sale) => Promise<unknown>; then?: (sale: Sale, id: string) => Promise<unknown>; from?: string; tenant?: string; warns: boolean; also: string; books: boolean }[] = [
    { name: "new", warns: true, also: seller, books: true },
    { name: "tried before", then: async (_, id) => await message(id, "retry"), warns: true, also: seller, books: true },
    { name: "cut off by a stop", then: async (_, id) => await message(id, "processing"), warns: true, also: seller, books: true },
    { name: "an earlier price has an unclear booking", before: async (sale) => { await unclearBooking(sale); await replace(sale); }, warns: true, also: unclearStep, books: true },
    { name: "its own price has an unclear booking", then: unclearBooking, warns: false, also: unclearStep, books: false },
    { name: "the price is over", then: expire, warns: false, also: seller, books: false },
    { name: "the price was replaced", then: replace, warns: false, also: seller, books: false },
    { name: "out of attempts", then: async (_, id) => await message(id, "dead_letter"), warns: false, also: seller, books: false },
    { name: "the same button from another number", from: stranger, warns: false, also: seller, books: false },
    { name: "the same button and number on the route of another tenant", tenant: "other-tenant", warns: false, also: seller, books: false },
    { name: "no order and price in the chat", then: withoutIds, warns: false, also: seller, books: false },
  ];
  for (const { name, before: prepare, then, from, tenant, warns, also, books } of cases) {
    const sale = await readyOrder(), other = await readyOrder(), warning = "DANGER: a WhatsApp confirmation in the inbox may book this order without the seller. ";
    // Each scenario clears the chat context so a previous order cannot remain selected.
    await db.execute("UPDATE chat_sessions SET metadata_json = '{}' WHERE conversation_identity = 'whatsapp:' || $1", [owner]);
    courier = sale.courier();
    await prepare?.(sale);
    const { orderNumber } = await getOrder(db, sale.orderId), otherNumber = (await getOrder(db, other.orderId)).orderNumber;
    for (const text of ["orders", orderNumber, "Confirm dispatch"]) await read(await send(text));
    const { token } = (await db.queryOne<{ token: string }>("SELECT metadata_json::jsonb #>> '{sellerOrders,dispatchConfirmation,token}' AS token FROM chat_sessions WHERE conversation_identity = 'whatsapp:' || $1", [owner]))!;
    assert.ok(token, name);
    const id = await send(`confirm_dispatch:${token}`, from, tenant);
    await then?.(sale, id);
    const rows = await staffQuery("direct-bookings"), step = (number: string) => rows.find((row) => row.order_number === number)!.next_step!, mine = step(orderNumber);
    const earlier = await bookings(sale);
    await read(id);
    const isMarked = rows.map((row) => row.next_step!.startsWith("DANGER"));
    assert.deepEqual({ warns: mine.startsWith(warning), also: mine.replace(warning, "").slice(0, also.length), books: await bookings(sale) > earlier, other: step(otherNumber).slice(0, seller.length), isDangerFirst: isMarked.lastIndexOf(true) < (isMarked.indexOf(false) + 1 || 1e9) },
      { warns, also, books, other: seller, isDangerFirst: true }, name);
  }
});

/** A connection that waits once for `run`, in front of the first call of `method` whose first argument fits. Its transactions do the same. */
function stopped(on: AppDatabase, method: "withAdvisoryLock" | "queryOne" | "execute", fits: RegExp, run: () => Promise<unknown>): AppDatabase {
  let isOver = false;
  const wrap = (inner: AppDatabase): AppDatabase => new Proxy(inner, { get(target, key) {
    const value = Reflect.get(target, key) as unknown;
    if (typeof value !== "function") return value;
    if (key === "transaction") return async (action: (db: AppDatabase) => Promise<unknown>) => await target.transaction(async (transaction) => await action(wrap(transaction)));
    if (key !== method) return value.bind(target);
    return async (...args: unknown[]) => {
      if (!isOver && fits.test(String(args[0]))) { isOver = true; await run(); }
      return await value.apply(target, args);
    };
  } });
  return wrap(on);
}
/** Until a step waits for an order that another transaction has locked. */
async function untilOrderIsAwaited() {
  for (const deadline = Date.now() + 10_000; ;) {
    const row = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM pg_locks JOIN pg_stat_activity USING (pid) WHERE NOT granted AND locktype IN ('transactionid', 'tuple') AND datname = current_database()");
    if (Number(row!.count)) return;
    assert.ok(Date.now() < deadline, "the step must wait for the order");
    await delay(5);
  }
}

test("a second price that saw no shipment does not bring a second courier when the first one ends in between", async () => {
  const later = async (booking: Booking) => { await db.execute("UPDATE outbox_commands SET next_attempt_at = '2999-01-01T00:00:00.000Z' WHERE id = $1", [booking.id]); };
  const now = async (booking: Booking) => { await db.execute("UPDATE outbox_commands SET next_attempt_at = created_at WHERE id = $1", [booking.id]); };
  for (const isFirstWithCourier of [false, true]) {
    const first = await queuedBooking();
    const second = await newPrice(first);
    await later(isFirstWithCourier ? second : first);
    if (isFirstWithCourier) {
      // The second one is already inside the payment lock. The courier answers the first one then, and Neo saves it.
      let arrived!: () => void, secondWork!: Promise<unknown>;
      const arrival = new Promise<void>((resolve) => { arrived = resolve; });
      const firstWork: Promise<unknown> = work(first, { answer: async (ask) => {
        await now(second);
        secondWork = work(second, { on: stopped(peer, "queryOne", /^SELECT 1 AS unclear/, async () => { arrived(); await firstWork; }) });
        await arrival;
        return await ask();
      } });
      await firstWork;
      await secondWork;
    } else {
      await work(second, { on: stopped(peer, "withAdvisoryLock", /^payment-adjustment:/, async () => {
        assert.equal(await shipmentForOrder(db, first.orderId), undefined);
        await now(first);
        await work(first);
      }) });
    }
    assert.deepEqual([await stateOf(first), await stateOf(second)], [booked, booked]);
    assert.deepEqual((await getOutboxCommand(db, second.id)).response, (await getOutboxCommand(db, first.id)).response);
  }
});

test("a chargeback that opens after the seller's check stops the step, and the same tap works after its end", async () => {
  for (const channel of ["web", "WhatsApp"]) for (const [status, action, next] of [["accepted", "mark_preparing", "preparing"], ["preparing", "mark_ready", "ready_for_dispatch"]] as const) {
    const sale = await readyOrder();
    await db.execute("UPDATE orders SET status = $2 WHERE id = $1", [sale.orderId, status]);
    const tap = async (on: AppDatabase) => channel === "web"
      ? await applySellerOrderAction(on, { merchant: await getMerchant(db, shop.merchantId), user: await getUser(db, shop.ownerId), order: await getOrder(db, sale.orderId), intent: action })
      : await executeSellerOrderFulfilmentAction(on, { actorUserId: shop.ownerId, merchantId: shop.merchantId, orderId: sale.orderId, action, expectedOrderStatus: status, idempotencyKey: `seller-order:${sale.orderId}:${action}` });
    // The chargeback has the order, and the seller's first check cannot see it yet.
    let step!: Promise<unknown>;
    await report(sale, "opened", PART, stopped(peer, "execute", /INTO payment_adjustment_evidence/, async () => {
      step = assert.rejects(tap(db), /on hold/);
      await untilOrderIsAwaited();
    }));
    await step;
    assert.equal((await getOrder(db, sale.orderId)).status, status);
    await report(sale, "won", PART);
    assert.equal((await tap(db)).order.status, next);
  }
});
