import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { adjustInventory, createProduct, createProductVariant, dispatchReservedInventory, getProduct, getProductVariant, hideProduct, lockVariantStock, publishProduct, releaseReservedInventory, reserveInventory, setVariantStockForStore } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { cancelUnpaidOrderByBuyer, createOrderFromCart, createOrderFromVariant, getOrder, replaceActiveBuyerCart, requestOrderRefundByBuyer, transitionOrderStatus } from "../src/commerce/orders";
import { payoutLedgerForMerchant } from "../src/commerce/payouts";
import { processPaymentAdjustmentEvent } from "../src/commerce/payment-adjustments";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { getOutboxCommand } from "../src/shared/durable-queue";
import { createPaystackPaymentProvider, recoverPaymentInitializationCommand, type PaymentInitializeCommandPayload, getPayment, initiatePayment, mockPaymentProvider, processPaymentWebhook, queuePaymentInitialization, reconcilePaymentManually, reviewPaymentReceipt, submitPaymentReceipt, type PaymentProviderInitiation } from "../src/shared/payments";
import { createShipment, processTrackingWebhook } from "../src/shared/shipments";
import { createPrivateUploadPath } from "./helpers/private-upload";

const system = { actorType: "system", actorId: "race-test" } as const;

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
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Race Store", category: "fashion", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id });
  const store = await createStore(db, { merchantId: merchant.id, name: "Race Store", slug: "race-store" });
  shop = { buyerId: buyer.id, ownerId: owner.id, adminId: admin.id, merchantId: merchant.id, storeId: store.id, pickupAddressId: pickup.id, deliveryAddressId: delivery.id };
});

after(async () => {
  await peer?.close();
  await db?.close();
});

type Outcome<T> = { value?: T; error?: string };

/**
 * `first` runs in an open transaction of another session. `second` starts while that is uncommitted and runs until it
 * waits for the other session or ends; only then does the first session commit. The overlap never depends on timing.
 */
async function overlap<A, B>(first: (session: AppDatabase) => Promise<A>, second: (session: AppDatabase) => Promise<B>, whileWaiting?: (session: AppDatabase) => Promise<void>): Promise<{ first: A; second: Outcome<B>; waited: boolean }> {
  let pending!: Promise<Outcome<B>>;
  let waited = false;
  const value = await peer.transaction(async (session) => {
    const result = await first(session);
    let ended = false;
    pending = second(db).then((done) => ({ value: done }), (error: Error) => ({ error: error.message })).finally(() => { ended = true; });
    for (const deadline = Date.now() + 10_000; !ended && !waited;) {
      assert.ok(Date.now() < deadline, "the second session neither ended nor waited");
      waited = Boolean(await session.queryOne("SELECT 1 AS blocked FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1"));
      if (!waited) await delay(5);
    }
    await whileWaiting?.(session);
    return result;
  });
  return { first: value, second: await pending, waited };
}

/** Each piece of `work` starts while `hold` keeps a row locked, and queues for it behind the one before. If one lets go of its lock too early, the next gets in before it writes. */
async function queueBehind(hold: (session: AppDatabase) => Promise<unknown>, work: Array<() => Promise<unknown>>): Promise<Array<string | undefined>> {
  const results: Array<Promise<string | undefined>> = [];
  await peer.transaction(async (session) => {
    await hold(session);
    for (const start of work) {
      results.push(start().then(() => undefined, (error: Error) => error.message));
      for (const deadline = Date.now() + 10_000; ;) {
        const queue = await session.queryOne<{ waiting: number }>(`WITH RECURSIVE queue(pid) AS (SELECT pg_backend_pid() UNION
          SELECT lock.pid FROM pg_locks lock JOIN queue ON NOT lock.granted AND queue.pid = ANY(pg_blocking_pids(lock.pid))) SELECT count(*)::int - 1 AS waiting FROM queue`);
        if (queue!.waiting >= results.length) break;
        assert.ok(Date.now() < deadline, "a session did not wait for the held row");
        await delay(5);
      }
    }
  });
  return await Promise.all(results);
}

async function listVariant(initialStock = 10, productId?: string) {
  const id = productId ?? (await createProduct(db, { storeId: shop.storeId, title: "Race Shoe", category: "fashion", basePrice: 10_000_00 })).id;
  const variant = await createProductVariant(db, { productId: id, sku: `RACE-${randomUUID()}`, name: "Default", price: 10_000_00, initialStock });
  if (!productId) await publishProduct(db, id);
  return variant;
}

async function placeOrder(quantity = 2) {
  const variant = await listVariant();
  const order = await createOrderFromVariant(db, { ...shop, productVariantId: variant.id, quantity, deliveryFee: 1_000_00, actor: system });
  return { variant, order };
}

async function pendingPayment(quantity = 2) {
  const { variant, order } = await placeOrder(quantity);
  const payment = await initiatePayment(db, { orderId: order.id, actor: system });
  const cancel = (session: AppDatabase) => cancelUnpaidOrderByBuyer(session, { orderId: order.id, buyerId: shop.buyerId, expectedOrderStatus: "payment_pending", expectedPaymentId: payment.id, expectedPaymentStatus: "pending", reason: "Changed my mind" });
  const eventId = randomUUID();
  const pay = (session: AppDatabase) => processPaymentWebhook(session, { payload: { eventId, providerReference: payment.providerReference, status: "confirmed" } });
  const reconcile = (session: AppDatabase) => reconcilePaymentManually(session, { actor: { actorType: "admin", actorId: shop.adminId }, decision: "confirm", paymentId: payment.id, reason: "Provider dashboard shows settlement." });
  return { variant, order, payment, cancel, pay, reconcile };
}

/** Stock on the row, with the check that the ledger adds up to exactly that stock. */
async function stock(variantId: string) {
  const variant = await getProductVariant(db, variantId);
  const ledger = await db.queryOne<{ available: number; reserved: number }>(
    `SELECT COALESCE(SUM(quantity_delta) FILTER (WHERE type IN ('initial_stock', 'manual_adjustment', 'dispatched')), 0)::int AS available,
            COALESCE(SUM(quantity_delta) FILTER (WHERE type IN ('order_reserved', 'order_cancelled', 'dispatched')), 0)::int AS reserved
     FROM inventory_ledger WHERE product_variant_id = $1`, [variantId]);
  assert.deepEqual(ledger, { available: variant.quantityAvailable, reserved: variant.reservedQuantity }, "the ledger must add up to the stock row");
  return { available: variant.quantityAvailable, reserved: variant.reservedQuantity, status: variant.status };
}

async function count(sql: string, params: unknown[]): Promise<number> {
  return Number((await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${sql}`, params))?.count);
}

test("two releases at once both give their stock back", async () => {
  const variant = await listVariant();
  await reserveInventory(db, variant.id, 5);
  const result = await overlap((session) => releaseReservedInventory(session, variant.id, 2), (session) => releaseReservedInventory(session, variant.id, 3));
  assert.equal(result.second.error, undefined);
  assert.deepEqual(await stock(variant.id), { available: 10, reserved: 0, status: "active" });
});

test("a release cannot use a reservation that another session just released", async () => {
  const variant = await listVariant();
  await reserveInventory(db, variant.id, 3);
  const result = await overlap((session) => releaseReservedInventory(session, variant.id, 2), (session) => releaseReservedInventory(session, variant.id, 2));
  assert.equal(result.second.error, "Cannot release more stock than is reserved.");
  assert.deepEqual(await stock(variant.id), { available: 10, reserved: 1, status: "active" });
});

test("a seller's stock edit keeps a reservation made at the same time", async () => {
  const variant = await listVariant();
  const result = await overlap((session) => reserveInventory(session, variant.id, 4), (session) => setVariantStockForStore(session, shop.storeId, variant.id, { quantityAvailable: 20, reason: "Restock" }));
  assert.equal(result.second.error, undefined);
  assert.deepEqual(await stock(variant.id), { available: 20, reserved: 4, status: "active" });
});

test("a seller's stock edit cannot go below a reservation made at the same time", async () => {
  const variant = await listVariant();
  const result = await overlap((session) => reserveInventory(session, variant.id, 4), (session) => setVariantStockForStore(session, shop.storeId, variant.id, { quantityAvailable: 2, reason: "Recount" }));
  assert.equal(result.second.error, "Inventory adjustment cannot reduce available stock below reserved quantity.");
  assert.deepEqual(await stock(variant.id), { available: 10, reserved: 4, status: "active" });
});

test("two seller edits at once end on the last saved number", async () => {
  const variant = await listVariant();
  await overlap((session) => setVariantStockForStore(session, shop.storeId, variant.id, { quantityAvailable: 30, reason: "Restock" }), (session) => setVariantStockForStore(session, shop.storeId, variant.id, { quantityAvailable: 12, reason: "Recount" }));
  assert.deepEqual(await stock(variant.id), { available: 12, reserved: 0, status: "active" });
});

test("a seller's edit keeps its lock until its number is saved", async () => {
  const variant = await listVariant();
  const edit = (quantityAvailable: number) => () => setVariantStockForStore(db, shop.storeId, variant.id, { quantityAvailable, reason: "Recount" });
  const errors = await queueBehind((session) => session.execute("SELECT id FROM products WHERE id = $1 FOR UPDATE", [variant.productId]), [edit(20), edit(30)]);
  assert.deepEqual(errors, [undefined, undefined]);
  const { available } = await stock(variant.id);
  assert.ok([20, 30].includes(available), `${available} is a number no seller saved`);
});

test("a stock change locks the product before its variant", async () => {
  const variant = await listVariant();
  let variantFree = false;
  const result = await overlap((session) => session.execute("SELECT id FROM products WHERE id = $1 FOR UPDATE", [variant.productId]), (session) => setVariantStockForStore(session, shop.storeId, variant.id, { quantityAvailable: 20, reason: "Restock" }), async (session) => {
    variantFree = (await session.query("SELECT id FROM product_variants WHERE id = $1 FOR UPDATE SKIP LOCKED", [variant.id])).length === 1;
  });
  assert.deepEqual([result.waited, variantFree, result.second.error], [true, true, undefined]);
});

test("two stock adjustments at once both count", async () => {
  const variant = await listVariant();
  await overlap((session) => adjustInventory(session, variant.id, { quantityDelta: 5, reason: "Restock" }), (session) => adjustInventory(session, variant.id, { quantityDelta: -3, reason: "Damaged" }));
  assert.deepEqual(await stock(variant.id), { available: 12, reserved: 0, status: "active" });
});

test("a dispatch keeps a reservation made at the same time", async () => {
  const variant = await listVariant();
  await reserveInventory(db, variant.id, 3);
  await overlap((session) => reserveInventory(session, variant.id, 2), (session) => dispatchReservedInventory(session, variant.id, 3));
  assert.deepEqual(await stock(variant.id), { available: 7, reserved: 2, status: "active" });
});

test("a product is out of stock when its last two variants reach zero at once", async () => {
  const one = await listVariant(1);
  const two = await listVariant(1, one.productId);
  await overlap((session) => adjustInventory(session, one.id, { quantityDelta: -1, reason: "Sold offline" }), (session) => adjustInventory(session, two.id, { quantityDelta: -1, reason: "Sold offline" }));
  assert.deepEqual([(await stock(one.id)).status, (await stock(two.id)).status], ["out_of_stock", "out_of_stock"]);
  assert.equal((await getProduct(db, one.productId)).status, "out_of_stock");
});

test("a release does not show a product that the seller hides at the same time", async () => {
  const variant = await listVariant();
  await reserveInventory(db, variant.id, 2);
  await overlap((session) => hideProduct(session, variant.productId), (session) => releaseReservedInventory(session, variant.id, 2));
  assert.equal((await getProduct(db, variant.productId)).status, "hidden");
});

test("a product is not published while its last stock is removed", async () => {
  const variant = await listVariant();
  await hideProduct(db, variant.productId);
  const result = await overlap((session) => adjustInventory(session, variant.id, { quantityDelta: -10, reason: "Sold offline" }), (session) => publishProduct(session, variant.productId));
  assert.equal(result.second.error, "Product needs at least one active in-stock variant before publishing.");
  assert.equal((await getProduct(db, variant.productId)).status, "hidden");
});

for (const kind of ["pay", "reconcile"] as const) {
  test(`${kind}: a payment cannot mark an order paid that is being cancelled`, async () => {
    const fixture = await pendingPayment();
    const result = await overlap(fixture.cancel, fixture[kind]);
    assert.match(result.second.error ?? "", /cancelled/);
    assert.equal((await getOrder(db, fixture.order.id)).status, "cancelled");
    assert.equal((await getPayment(db, fixture.payment.id)).status, "pending");
    assert.equal(await count("payment_webhook_events WHERE payment_id = $1", [fixture.payment.id]), 0);
    assert.deepEqual(await stock(fixture.variant.id), { available: 10, reserved: 0, status: "active" });
  });

  test(`${kind}: a cancellation that loses to a payment leaves the stock reserved`, async () => {
    const fixture = await pendingPayment();
    // Like a chat message: the refusal is caught, answered, and the message's transaction still commits.
    const result = await overlap(fixture[kind], (session) => session.transaction(async (message) => await fixture.cancel(message).then(() => "cancelled", (error: Error) => error.name)));
    assert.equal(result.second.value, "BuyerOrderRemedyError");
    assert.equal((await getOrder(db, fixture.order.id)).status, "paid");
    assert.equal((await getPayment(db, fixture.payment.id)).status, "confirmed");
    assert.deepEqual(await stock(fixture.variant.id), { available: 10, reserved: 2, status: "active" });
  });
}

test("a callback cannot pay a cancelled order when its reference appears after a lock miss", async (t) => {
  const { variant, order } = await placeOrder();
  const secretKey = "sk_test_race";
  const provider = createPaystackPaymentProvider({ secretKey });
  const payment = await queuePaymentInitialization(db, { orderId: order.id, provider, actor: system, traceId: "race" });
  const command = await getOutboxCommand<PaymentInitializeCommandPayload>(db, payment.providerReference.slice("outbox:".length));
  const reference = randomUUID();
  const rawBody = JSON.stringify({ event: "charge.success", data: { reference, status: "success", amount: payment.amount,
    currency: payment.currency, metadata: { orderId: order.id, orderNumber: order.orderNumber } } });
  const payload = { rawBody, signature: createHmac("sha512", secretKey).update(rawBody).digest("hex") };
  const cancel = () => cancelUnpaidOrderByBuyer(db, { orderId: order.id, buyerId: shop.buyerId, expectedOrderStatus: "payment_pending",
    expectedPaymentId: payment.id, expectedPaymentStatus: "pending", reason: "Changed my mind" });

  // Commit initialization after the callback misses. If it reads the order unlocked, cancel before it writes.
  const read = peer.queryOne.bind(peer);
  let initialized = false;
  let cancelled = false;
  t.mock.method(peer, "queryOne", async (sql: string, params?: unknown[]) => {
    const row = await read(sql, params);
    if (!initialized && sql.includes("FOR NO KEY UPDATE OF payments, orders")) {
      assert.equal(row, undefined);
      await recoverPaymentInitializationCommand(db, command, { providerReference: reference, method: payment.method, status: "pending" });
      initialized = true;
    } else if (initialized && !cancelled && sql === "SELECT * FROM orders WHERE id = $1") {
      await cancel();
      cancelled = true;
    }
    return row;
  });
  const callback = () => processPaymentWebhook(peer, { provider, payload });
  const result = await callback().then(() => "accepted", (error: Error) => error.message);
  t.mock.restoreAll();
  assert.ok(initialized);
  if (!cancelled) await cancel();
  assert.deepEqual({
    order: (await getOrder(db, order.id)).status,
    payment: (await getPayment(db, payment.id)).status,
    events: await count("payment_webhook_events WHERE payment_id = $1", [payment.id]),
    reserved: (await stock(variant.id)).reserved,
  }, { order: "cancelled", payment: "pending", events: 0, reserved: 0 });
  assert.equal(result, `Payment not found for provider reference: ${reference}`);
  await assert.rejects(callback, /cancelled/);
});

test("a manual lock miss cannot confirm a payment that commits immediately afterwards", async (t) => {
  const { order } = await placeOrder();
  let missed!: () => void;
  const miss = new Promise<void>((resolve) => { missed = resolve; });
  let committed!: () => void;
  const commit = new Promise<void>((resolve) => { committed = resolve; });
  const read = peer.queryOne.bind(peer);
  t.mock.method(peer, "queryOne", async (sql: string, params?: unknown[]) => {
    const row = await read(sql, params);
    if (sql.includes("FOR NO KEY UPDATE OF payments, orders")) {
      missed();
      assert.equal(row, undefined);
      await commit;
    }
    return row;
  });
  let result!: Promise<string>;
  const payment = await db.transaction(async (session) => {
    const pending = await queuePaymentInitialization(session, { orderId: order.id, provider: mockPaymentProvider, actor: system, traceId: "race" });
    result = reconcilePaymentManually(peer, { actor: { actorType: "admin", actorId: shop.adminId }, decision: "confirm",
      paymentId: pending.id, reason: "Provider dashboard shows settlement." }).then(() => "accepted", (error: Error) => error.message);
    await Promise.race([miss, result]);
    return pending;
  });
  committed();
  assert.equal(await result, `Payment not found: ${payment.id}`);
  assert.equal((await getPayment(db, payment.id)).status, "pending");
  assert.equal((await getOrder(db, order.id)).status, "payment_pending");
});

test("the same payment event twice at once is applied once and answered as a duplicate", async () => {
  const fixture = await pendingPayment();
  const result = await overlap(fixture.pay, fixture.pay);
  assert.equal(result.second.error, undefined);
  assert.equal(result.second.value?.duplicate, true);
  assert.equal(await count("payment_webhook_events WHERE payment_id = $1", [fixture.payment.id]), 1);
});

test("a manual confirmation and the provider's event at once confirm the payment once", async () => {
  const fixture = await pendingPayment();
  const result = await overlap(fixture.pay, fixture.reconcile);
  assert.ok(result.second.error);
  assert.equal(await count("audit_logs WHERE entity_id = $1 AND action = 'payment.reconciled_by_admin'", [fixture.payment.id]), 0);
  assert.equal((await getOrder(db, fixture.order.id)).status, "paid");
});

test("two cancellations of one order at once release its stock once", async () => {
  const fixture = await pendingPayment();
  await reserveInventory(db, fixture.variant.id, 2);
  const result = await overlap(fixture.cancel, (session) => transitionOrderStatus(session, fixture.order.id, "cancelled", system));
  assert.equal(result.second.error, "Cannot move order from cancelled to cancelled.");
  assert.deepEqual(await stock(fixture.variant.id), { available: 10, reserved: 2, status: "active" });
});

test("a cancellation keeps its lock until the order is cancelled", async () => {
  const { variant, order } = await placeOrder();
  await reserveInventory(db, variant.id, 2);
  const cancel = () => transitionOrderStatus(db, order.id, "cancelled", system);
  const errors = await queueBehind((session) => session.execute("SELECT id FROM orders WHERE id = $1 FOR UPDATE", [order.id]), [cancel, cancel]);
  assert.deepEqual(errors.filter(Boolean), ["Cannot move order from cancelled to cancelled."]);
  assert.deepEqual(await stock(variant.id), { available: 10, reserved: 2, status: "active" });
});

test("a repeated cancellation releases nothing more", async () => {
  const fixture = await pendingPayment();
  await reserveInventory(db, fixture.variant.id, 2);
  await fixture.cancel(db);
  assert.equal((await fixture.cancel(db)).alreadyApplied, true);
  assert.deepEqual(await stock(fixture.variant.id), { available: 10, reserved: 2, status: "active" });
});

for (const [name, start] of [
  ["direct", (session: AppDatabase, orderId: string) => initiatePayment(session, { orderId, actor: system })],
  ["queued", (session: AppDatabase, orderId: string) => queuePaymentInitialization(session, { orderId, provider: mockPaymentProvider, actor: system, traceId: "race" })],
] as const) {
  test(`${name}: starting a payment does not reopen an order that is being cancelled`, async () => {
    const { variant, order } = await placeOrder();
    const result = await overlap((session) => cancelUnpaidOrderByBuyer(session, { orderId: order.id, buyerId: shop.buyerId, expectedOrderStatus: "awaiting_payment", reason: "Changed my mind" }), (session) => start(session, order.id));
    assert.equal(result.second.error, "Cannot initiate payment for order in cancelled status.");
    assert.equal((await getOrder(db, order.id)).status, "cancelled");
    // A direct start has already reached the provider, so its reference is kept. A queued one has not, so nothing is.
    const payments = await db.query<{ status: string; provider_reference: string }>("SELECT status, provider_reference FROM payments WHERE order_id = $1", [order.id]);
    assert.deepEqual(payments.map((payment) => [payment.status, payment.provider_reference.length > 0]), name === "direct" ? [["pending", true]] : []);
    assert.equal((await getOrder(db, order.id)).paymentId, undefined);
    assert.deepEqual(await stock(variant.id), { available: 10, reserved: 0, status: "active" });
  });
}

test("a payment start that loses to a paid order leaves the confirmed payment as the only one", async () => {
  const { order } = await placeOrder();
  const result = await overlap(async (session) => {
    const payment = await initiatePayment(session, { orderId: order.id, actor: system });
    await processPaymentWebhook(session, { payload: { eventId: randomUUID(), providerReference: payment.providerReference, status: "confirmed" } });
  }, (session) => initiatePayment(session, { orderId: order.id, provider: { ...mockPaymentProvider, initiatePayment: (request) => ({ ...mockPaymentProvider.initiatePayment(request) as PaymentProviderInitiation, providerReference: randomUUID() }) }, actor: system }));
  assert.equal(result.second.error, "Cannot initiate payment for order in paid status.");
  assert.equal((await getOrder(db, order.id)).status, "paid");
  assert.deepEqual(await db.query("SELECT status FROM payments WHERE order_id = $1", [order.id]), [{ status: "confirmed" }]);
});

for (const opposite of [false, true]) test(`stock rows are locked in one fixed order, whatever the order of the items${opposite ? " or of the variant ids" : ""}`, async () => {
  const rows = [await listVariant(), await listVariant()];
  while (opposite && (rows[0]!.productId < rows[1]!.productId) === (rows[0]!.id < rows[1]!.id)) rows[1] = await listVariant(10, rows[1]!.productId);
  rows.sort((a, b) => (a.productId < b.productId ? -1 : 1));
  const firstRow = rows[0]!;
  const laterRow = rows[1]!;
  const itemsLaterRowFirst = async () => {
    const cart = await replaceActiveBuyerCart(db, { buyerId: shop.buyerId, merchantId: shop.merchantId, items: [laterRow, firstRow].map((variant) => ({ productVariantId: variant.id, quantity: 1 })) });
    await db.execute("UPDATE cart_items SET created_at = '2026-01-01T00:00:00.000Z' WHERE cart_id = $1 AND product_variant_id = $2", [cart.id, laterRow.id]);
    return cart;
  };
  const checkout = (session: AppDatabase, cart: { id: string; version: number }) => createOrderFromCart(session, { buyerId: shop.buyerId, cartId: cart.id, expectedCartVersion: cart.version, actor: system });
  const order = await checkout(db, await itemsLaterRowFirst());
  await db.execute("UPDATE order_items SET created_at = '2026-01-01T00:00:00.000Z' WHERE order_id = $1 AND product_variant_id = $2", [order.id, laterRow.id]);
  const cart = await itemsLaterRowFirst();
  for (const work of [(session: AppDatabase) => transitionOrderStatus(session, order.id, "cancelled", system), (session: AppDatabase) => checkout(session, cart)]) {
    let laterRowFree = false;
    const result = await overlap(async (session) => {
      await session.execute("SELECT id FROM product_variants WHERE id = $1 FOR UPDATE", [firstRow.id]);
    }, work, async (session) => {
      laterRowFree = (await session.query("SELECT id FROM product_variants WHERE id = $1 FOR UPDATE SKIP LOCKED", [laterRow.id])).length === 1;
    });
    assert.deepEqual([result.waited, laterRowFree, result.second.error], [true, true, undefined]);
  }
});

test("a refund request that loses to the seller's acceptance leaves the payout alone", async () => {
  const fixture = await pendingPayment();
  await fixture.pay(db);
  await payoutLedgerForMerchant(db, shop.merchantId);
  const payouts = () => db.query("SELECT status, amount, reason FROM payouts WHERE order_id = $1", [fixture.order.id]);
  const untouched = await payouts();
  assert.equal(untouched.length, 1);
  const result = await overlap(
    (session) => transitionOrderStatus(session, fixture.order.id, "accepted", system),
    (session) => session.transaction(async (message) => await requestOrderRefundByBuyer(message, { orderId: fixture.order.id, buyerId: shop.buyerId, expectedOrderStatus: "paid", expectedPaymentId: fixture.payment.id, expectedPaymentStatus: "confirmed", reason: "Changed my mind" }).then(() => "requested", (error: Error) => error.name)),
  );
  assert.equal(result.second.value, "BuyerOrderRemedyError");
  assert.equal((await getOrder(db, fixture.order.id)).status, "accepted");
  assert.deepEqual(await payouts(), untouched);
});

test("a payment proof is reviewed once when two admins decide at once", async () => {
  const { order, payment } = await pendingPayment();
  const receiptUrl = await createPrivateUploadPath(db, { APP_ENV: "test", MOCK_UPLOAD_PROVIDER: true } as RuntimeEnv, { orderId: order.id, ownerUserId: shop.buyerId, purpose: "payment_receipt" });
  const receipt = await submitPaymentReceipt(db, { buyerId: shop.buyerId, paymentId: payment.id, receiptUrl });
  const review = (decision: "confirm" | "reject") => (session: AppDatabase) => reviewPaymentReceipt(session, { actor: { actorType: "admin", actorId: shop.adminId }, decision, receiptId: receipt.id, reason: "Checked against the provider dashboard." });
  const result = await overlap(review("confirm"), review("reject"));
  assert.ok(result.second.error);
  assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM payment_receipts WHERE id = $1", [receipt.id]))?.status, "confirmed");
  assert.equal((await getOrder(db, order.id)).status, "paid");
});

test("a delivery update does not undo a dispute opened at the same time", async () => {
  const fixture = await pendingPayment();
  await fixture.pay(db);
  const shipment = await createShipment(db, { orderId: fixture.order.id, pickupAddressId: shop.pickupAddressId, deliveryAddressId: shop.deliveryAddressId, actor: system });
  for (const status of ["preparing", "ready_for_dispatch", "dispatched", "in_transit"] as const) await transitionOrderStatus(db, fixture.order.id, status, system);
  const deliverAndDispute = async (session: AppDatabase) => {
    await transitionOrderStatus(session, fixture.order.id, "delivered", system);
    await transitionOrderStatus(session, fixture.order.id, "disputed", system);
  };
  await overlap(deliverAndDispute, (session) => processTrackingWebhook(session, { payload: { eventId: randomUUID(), trackingNumber: shipment.trackingNumber, status: "delivered" } }));
  assert.equal((await getOrder(db, fixture.order.id)).status, "disputed");
});

test("a chargeback records the order status that another session just set", async () => {
  const fixture = await pendingPayment();
  await fixture.pay(db);
  const payment = await getPayment(db, fixture.payment.id);
  for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered"] as const) await transitionOrderStatus(db, fixture.order.id, status, system);
  const result = await overlap(
    (session) => transitionOrderStatus(session, fixture.order.id, "completed", system),
    (session) => processPaymentAdjustmentEvent(session, { provider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: payment.providerReference, providerCaseReference: randomUUID(), adjustmentType: "chargeback", status: "opened", amount: payment.amount, currency: payment.currency, occurredAt: new Date().toISOString(), rawPayload: {} } }),
  );
  assert.equal(result.second.error, undefined);
  // This is the status a won chargeback puts back.
  const log = await db.queryOne<{ before_snapshot: string }>("SELECT before_snapshot FROM audit_logs WHERE entity_type = 'order' AND entity_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1", [fixture.order.id]);
  assert.match(log?.before_snapshot ?? "", /"status":"completed"/);
});

test("a connection lost between the stock write and its ledger row changes nothing", async () => {
  const variant = await listVariant();
  await reserveInventory(db, variant.id, 3);
  await db.execute("CREATE FUNCTION lose_connection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NEW; END $$");
  await db.execute("CREATE TRIGGER lose_connection BEFORE INSERT ON inventory_ledger FOR EACH ROW EXECUTE FUNCTION lose_connection()");
  try {
    for (const write of [
      () => adjustInventory(db, variant.id, { quantityDelta: 5, reason: "Restock" }),
      () => releaseReservedInventory(db, variant.id, 3),
      () => dispatchReservedInventory(db, variant.id, 3),
    ]) await assert.rejects(write);
  } finally {
    await db.execute("DROP TRIGGER lose_connection ON inventory_ledger");
    await db.execute("DROP FUNCTION lose_connection()");
  }
  assert.deepEqual(await stock(variant.id), { available: 10, reserved: 3, status: "active" });
});

test("orders with two sizes of one product are cancelled at once without a deadlock", async () => {
  const first = await listVariant();
  const sizes = [first.id, (await listVariant(10, first.productId)).id];
  const until = Date.now() + 4_000;
  const errors: string[] = [];
  // Cancellations lock both sizes, the seller edits the product, and new orders refer to it. The deadlock needs all three and some luck.
  const work: Array<(session: AppDatabase) => Promise<unknown>> = [
    ...Array(8).fill((session: AppDatabase) => session.transaction(async (transaction) => {
      await lockVariantStock(transaction, sizes);
      for (const id of sizes) await transaction.execute("UPDATE product_variants SET updated_at = updated_at WHERE id = $1", [id]);
    })),
    ...Array(3).fill((session: AppDatabase) => session.execute("UPDATE products SET updated_at = updated_at WHERE id = $1", [first.productId])),
    ...Array(5).fill((session: AppDatabase) => session.queryOne("SELECT id FROM products WHERE id = $1 FOR KEY SHARE", [first.productId])),
  ];
  await Promise.all(work.map(async (act, index) => {
    while (Date.now() < until) await act(index % 2 ? db : peer).catch((error: Error) => errors.push(error.message));
  }));
  assert.deepEqual(errors, []);
});
