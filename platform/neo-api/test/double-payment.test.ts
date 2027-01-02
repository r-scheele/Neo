import assert from "node:assert/strict";
import { createHmac, randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { processWhatsAppPaymentEvent } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { listBuyerOrders } from "../src/commerce/buyer-retention";
import { createProduct, createProductVariant, publishProduct, type CatalogueSearchResult } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { buyerOrderRefundEligibility, createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { decideChargedTwice, deliverPaymentRefundCommand, getPaymentAdjustmentAttempt, paymentAdjustmentOperationsPage, pollPaymentAdjustmentAttempt, processPaymentAdjustmentEvent, queuePaymentRefund, type AlertFacts } from "../src/commerce/payment-adjustments";
import { payoutLedgerForMerchant } from "../src/commerce/payouts";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { OrderStatus } from "../src/shared/domain";
import { enqueueOutboxCommand, getOutboxCommand, runDurableWorkerOnce, type OutboxCommand } from "../src/shared/durable-queue";
import { backfillConfirmedPaymentLedger, platformClearingBalance } from "../src/shared/finance/ledger";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import { privacyFulfilmentTasksForRequest, recordPrivacyProviderFulfilmentEvidence } from "../src/shared/privacy-fulfilment";
import { deliverWhatsAppOutboxCommand, receivePaymentCallback } from "../src/shared/provider-runtime";
import { retentionMetrics, recordExactFollowUpConversion } from "../src/shared/retention-metrics";
import { rankPersonalisedDiscovery } from "../src/shared/retention-personalization";
import { merchantRiskContext } from "../src/shared/risk";
import { deliverShipmentQuoteCommand, mockLogisticsProvider, queueShipmentQuote } from "../src/shared/shipments";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { createFlutterwavePaymentProvider, createPaystackPaymentProvider, deliverPaymentInitializationCommand, getPayment, initiatePayment, initiatePaymentAsync, mockPaymentProvider, paymentForOrder, processPaymentWebhook, processPaymentWebhookEvent, queuePaymentInitialization, reconcilePaymentManually, type PaymentInitializeCommandPayload, type PaymentProvider, type PaymentRecord } from "../src/shared/payments";

const system = { actorType: "system", actorId: "double-payment-test" } as const;
const PATH: OrderStatus[] = ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"];

let db: AppDatabase;
let peer: AppDatabase;
let shop: { buyerId: string; buyerPhone: string; ownerPhone: string; merchantId: string; storeId: string; productVariantId: string };
let admin: { actorType: "admin"; actorId: string };

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  admin = { actorType: "admin", actorId: (await createUser(db, { phoneNumber: "+2348033333333", roles: ["ops_admin"] })).id };
  await openShop();
});

// Counted, not random: a run makes so many shops that two random numbers would sometimes be the same.
let lastShopNumber = 1_000_000;

/** Every failed payment and refund counts against a seller, so a test that reads a payout after many others needs a new shop. */
async function openShop() {
  const number = ++lastShopNumber;
  const buyer = await createUser(db, { phoneNumber: `+234801${number}`, roles: ["buyer"] });
  const owner = await createUser(db, { phoneNumber: `+234802${number}`, roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Twice Store", category: "home", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Twice Store", slug: `twice-store-${number}` });
  const product = await createProduct(db, { storeId: store.id, title: "Kettle", category: "home", basePrice: 10_000_00 });
  const variant = await createProductVariant(db, { productId: product.id, sku: `TWICE-${number}`, name: "Default", price: 10_000_00, initialStock: 1000 });
  await publishProduct(db, product.id);
  shop = { buyerId: buyer.id, buyerPhone: buyer.phoneNumber, ownerPhone: owner.phoneNumber, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id };
}

after(async () => {
  await peer?.close();
  await db?.close();
});

const placeOrder = (buyerId = shop.buyerId) => createOrderFromVariant(db, { ...shop, buyerId, quantity: 1, deliveryFee: 1_000_00, serviceFee: 500_00, actor: system });
const open = (orderId: string) => initiatePayment(db, { orderId, actor: system });
const send = (session: AppDatabase, payment: PaymentRecord, status: "confirmed" | "failed" | "expired", eventId: string = randomUUID(), providerTransactionId?: string) =>
  processPaymentWebhookEvent(session, { provider: "mock", event: { eventId, providerReference: payment.providerReference, status, providerTransactionId, rawPayload: {} } });
const queue = (session: AppDatabase, orderId: string, notification?: PaymentInitializeCommandPayload["notification"]) =>
  queuePaymentInitialization(session, { orderId, provider: mockPaymentProvider, actor: system, traceId: randomUUID(), notification });
const paymentsOf = (orderId: string) => db.query<{ id: string; status: string }>("SELECT id, status FROM payments WHERE order_id = $1 ORDER BY created_at, id", [orderId]);
const alertsFor = (id: string) => db.query<{ alert_type: string; severity: string; message: string; status: string }>("SELECT alert_type, severity, message, status FROM financial_operations_alerts WHERE entity_id LIKE $1 || '%'", [id]);
const advance = async (orderId: string, to: OrderStatus) => { for (const status of PATH.slice(0, PATH.indexOf(to) + 1)) await transitionOrderStatus(db, orderId, status, system); };

async function commandFor(paymentId: string): Promise<OutboxCommand<PaymentInitializeCommandPayload>> {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE command_type = 'payment_initialize' AND action_id = $1", [paymentId]);
  return await getOutboxCommand<PaymentInitializeCommandPayload>(db, row!.id);
}

/** Balance of one kind of account for one payment, as money owed. */
async function owed(paymentId: string, owner: "merchant" | "platform", code?: string): Promise<number> {
  const row = await db.queryOne<{ amount: number }>(
    `SELECT COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0)::int AS amount FROM financial_journal_entries e
     JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id JOIN financial_accounts a ON a.id = e.account_id
     WHERE t.source_id = $1 AND a.owner_type = $2 AND ($3::text IS NULL OR a.account_code = $3)`, [paymentId, owner, code ?? null]);
  return row!.amount;
}

/** `first` stays uncommitted until `second` waits for it, so the two always overlap. */
async function overlap<A, B>(first: (session: AppDatabase) => Promise<A>, second: (session: AppDatabase) => Promise<B>): Promise<[A, B]> {
  let pending!: Promise<B>;
  const value = await peer.transaction(async (session) => {
    const result = await first(session);
    let ended = false;
    pending = second(db).finally(() => { ended = true; });
    pending.catch(() => undefined);
    for (const deadline = Date.now() + 10_000; !ended;) {
      assert.ok(Date.now() < deadline, "the second session neither ended nor waited");
      if (await session.queryOne("SELECT 1 AS blocked FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1")) break;
      await delay(5);
    }
    return result;
  });
  return [value, await pending];
}

/** A refund or chargeback event from the provider. Without `ref` it is one that Neo did not start. */
const adjust = (payment: PaymentRecord, status: "pending" | "failed" | "succeeded" | "opened" | "won" | "lost", { amount = payment.amount, ref = randomUUID() as string, type = "refund" as "refund" | "chargeback", transaction = undefined as string | undefined } = {}) =>
  processPaymentAdjustmentEvent(db, { provider: payment.provider, notificationProvider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: payment.providerReference, providerCaseReference: ref, providerTransactionId: transaction,
    adjustmentType: type, status, amount, currency: payment.currency, occurredAt: new Date().toISOString(), rawPayload: {} } });
const noticesFor = async (paymentId: string) => (await db.query<{ payload: string }>("SELECT canonical_payload_json AS payload FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_id = $1 ORDER BY ordering_sequence", [paymentId]))
  .map((notice) => JSON.parse(notice.payload).message as { toPhoneNumber: string; body: string });
const payoutFor = async (orderId: string) => (await payoutLedgerForMerchant(db, shop.merchantId)).items.find((entry) => entry.order.id === orderId);

const UNTOUCHED = "Neo did not change the order. The seller's payout waits until you choose, unless it was already sent.";
const heldFor = (paymentId: string) => db.query<{ id: string; message: string }>("SELECT id, message FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_held' AND entity_id LIKE $1 || '%' AND status = 'open'", [paymentId]);
async function decide(paymentId: string, decision: "count" | "leave" | "close") {
  const alerts = await heldFor(paymentId);
  assert.equal(alerts.length, 1, "staff see one open question for each refund or chargeback");
  const left = decision === "close" ? (await paymentAdjustmentOperationsPage(db)).alerts.find((alert) => alert.id === alerts[0]!.id)!.facts as AlertFacts : undefined;
  await decideChargedTwice(db, { actor: admin, alertId: alerts[0]!.id, decision, left: left?.left, note: "Checked in the provider's dashboard.", notificationProvider: "mock" });
  assert.deepEqual(await heldFor(paymentId), []);
}
/** A completed order whose only link was charged as tx-1, and as tx-2 unless `second` is false. */
async function chargedTwice(second = true) {
  await openShop();
  const order = await placeOrder();
  const payment = await open(order.id);
  await send(db, payment, "confirmed", randomUUID(), "tx-1");
  await advance(order.id, "completed");
  assert.equal((await payoutFor(order.id))!.payout.amount, 10_000_00);
  if (second) await send(db, payment, "confirmed", randomUUID(), "tx-2");
  return { order, payment: await getPayment(db, payment.id) };
}
const stateOf = async (orderId: string, paymentId: string) => {
  const { payout } = (await payoutFor(orderId)) ?? { payout: undefined };
  return [(await getOrder(db, orderId)).status, payout?.amount ?? 0, await owed(paymentId, "merchant")];
};
const reserved = async (paymentId: string) => (await db.query("SELECT id FROM settlement_reserve_lots WHERE payment_id = $1 AND status = 'active'", [paymentId])).length;

const flutterwave = createFlutterwavePaymentProvider({ secretKey: "test-key", webhookSecret: "test-hash" });
/** A signed Flutterwave charge event. It has no event id of its own, so our parser has to make one. */
function flutterwaveCharge(payment: PaymentRecord, transaction: number, status: "failed" | "successful") {
  const rawBody = JSON.stringify({ event: "charge.completed", data: { id: transaction, tx_ref: payment.providerReference, status, amount: payment.amount / 100, currency: payment.currency } });
  return { rawBody, signature: createHmac("sha256", "test-hash").update(rawBody).digest("base64") };
}
const flutterwaveSends = (payment: PaymentRecord, transaction: number, status: "failed" | "successful") => processPaymentWebhook(db, { provider: flutterwave, payload: flutterwaveCharge(payment, transaction, status) });
async function openFlutterwave() {
  const order = await placeOrder();
  const payment = await open(order.id);
  await db.execute("UPDATE payments SET provider = 'flutterwave' WHERE id = $1", [payment.id]);
  return { order, payment: await getPayment(db, payment.id) };
}

/** An order whose first link was closed and replaced, then paid through both links. The old link is paid last. */
async function paidTwice(closed: "failed" | "expired" = "expired", movedTo?: OrderStatus, buyerId?: string) {
  const order = await placeOrder(buyerId);
  const extra = await open(order.id);
  await send(db, extra, closed);
  const paying = await open(order.id);
  assert.notEqual(paying.id, extra.id, "a closed link must stay replaceable");
  await send(db, paying, "confirmed");
  if (movedTo) await advance(order.id, movedTo);
  const before = await getOrder(db, order.id);
  const eventId = randomUUID();
  const result = await send(db, extra, "confirmed", eventId);
  return { before, extra: result.payment, paying: await getPayment(db, paying.id), eventId, result };
}

test("two queued requests at once give the buyer one checkout", async () => {
  const order = await placeOrder();
  const [first, second] = await overlap((session) => queue(session, order.id), (session) => queue(session, order.id));
  assert.equal(second.id, first.id);
  assert.equal((await paymentsOf(order.id)).length, 1);
  assert.equal((await db.query("SELECT id FROM outbox_commands WHERE command_type = 'payment_initialize' AND aggregate_id = $1", [order.id])).length, 1);
});

test("two direct requests at the provider at once give the buyer one checkout", async () => {
  const order = await placeOrder();
  let arrived = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => { release = resolve; });
  const provider: PaymentProvider = { ...mockPaymentProvider, async initiatePayment(request) {
    if (++arrived === 2) release();
    await both;
    return await mockPaymentProvider.initiatePayment(request);
  } };
  const [first, second] = await Promise.all([db, peer].map((session) => initiatePaymentAsync(session, { orderId: order.id, provider, actor: system })));
  assert.equal(arrived, 2);
  assert.equal(second!.id, first!.id);
  assert.equal((await paymentsOf(order.id)).length, 1);
});

test("a request the provider refuses as a repeat gets the checkout that won", async () => {
  const order = await placeOrder();
  let won: PaymentRecord | undefined;
  const provider: PaymentProvider = { ...mockPaymentProvider, async initiatePayment() {
    won = await open(order.id);
    throw new Error("Duplicate Transaction Reference");
  } };
  assert.equal((await initiatePaymentAsync(db, { orderId: order.id, provider, actor: system })).id, won?.id);
  const failing: PaymentProvider = { ...mockPaymentProvider, async initiatePayment() { throw new Error("Provider is down"); } };
  await assert.rejects(initiatePaymentAsync(db, { orderId: (await placeOrder()).id, provider: failing, actor: system }), /Provider is down/);
});

test("two requests that replace a closed link at once open one new link", async () => {
  for (const closed of ["failed", "expired"] as const) {
    const order = await placeOrder();
    const old = await open(order.id);
    await send(db, old, closed);
    const [first, second] = await overlap((session) => queue(session, order.id), (session) => queue(session, order.id));
    assert.notEqual(first.id, old.id);
    assert.equal(second.id, first.id);
    assert.deepEqual((await paymentsOf(order.id)).map((payment) => payment.status), [closed, "pending"]);
  }
});

test("a late provider answer does not reopen a link that staff closed and the buyer replaced", async () => {
  const order = await placeOrder();
  const session = await db.queryOne<{ id: string }>(
    `INSERT INTO chat_sessions (id, user_id, phone_number, channel, role_context, state, metadata_json, started_at, last_message_at)
     VALUES ($1, $2, $3, 'whatsapp', 'buyer', 'buyer_order_payment', '{}', $4, $4) RETURNING id`, [randomUUID(), shop.buyerId, shop.buyerPhone, new Date().toISOString()]);
  const notification = { chatSessionId: session!.id, phoneNumber: shop.buyerPhone, provider: "mock" };
  const old = await queue(db, order.id, notification);
  await reconcilePaymentManually(db, { actor: admin, decision: "fail", paymentId: old.id, reason: "No answer from the provider." });
  const replacement = await queue(db, order.id, notification);
  assert.notEqual(replacement.id, old.id);
  for (const payment of [old, replacement]) await deliverPaymentInitializationCommand(db, await commandFor(payment.id), mockPaymentProvider);

  const late = await getPayment(db, old.id);
  assert.equal(late.status, "failed");
  assert.match(late.providerReference, /^mock_/, "the provider reference is kept, so money sent to the old link can be matched");
  assert.equal((await getPayment(db, replacement.id)).status, "pending");
  assert.equal((await db.query("SELECT id FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_id = $1", [session!.id])).length, 1, "only the open link is sent to the buyer");
});

test("a second payment is recorded, kept out of the seller's payout and given to staff, wherever the order is", async () => {
  for (const [closed, movedTo] of [["expired", undefined], ["failed", "accepted"], ["expired", "completed"]] as const) {
    const { before, extra, paying, result } = await paidTwice(closed, movedTo);
    assert.equal(extra.status, "confirmed");
    assert.equal(result.order.status, before.status);
    assert.equal((await getOrder(db, before.id)).paymentId, paying.id);
    assert.equal((await paymentForOrder(db, before.id))?.id, paying.id);
    assert.equal(await owed(extra.id, "merchant"), 0);
    assert.equal(await owed(extra.id, "platform", "buyer_refund_payable"), extra.amount);
    assert.equal(await owed(extra.id, "platform", "neo_service_revenue"), 0);
    assert.deepEqual(await alertsFor(extra.id), [{ alert_type: "duplicate_order_payment", severity: "critical", status: "open",
      message: `Order ${before.orderNumber} was paid more than once. Extra payment ${extra.id} of NGN 11500.00 is held for the buyer and is not in the seller's payout. Nothing has been refunded. Check it with the provider, then queue a refund for this payment id.` }]);
    assert.equal((await db.query("SELECT id FROM payment_adjustment_attempts WHERE payment_id = $1", [extra.id])).length, 0, "no refund starts by itself");

    const item = (await payoutLedgerForMerchant(db, shop.merchantId)).items.find((entry) => entry.order.id === before.id)!;
    assert.equal(item.payment.id, paying.id);
    assert.equal(item.payout.amount, movedTo === "completed" ? 10_000_00 : 0);
  }
});

test("both payments confirmed at the same moment pay the seller once", async () => {
  const order = await placeOrder();
  const old = await open(order.id);
  await send(db, old, "expired");
  const current = await open(order.id);
  const [first, second] = await overlap((session) => send(session, old, "confirmed"), (session) => send(session, current, "confirmed"));
  assert.deepEqual([first.payment.status, second.payment.status], ["confirmed", "confirmed"]);
  assert.equal((await getOrder(db, order.id)).paymentId, old.id);
  assert.equal(await owed(old.id, "merchant"), 10_000_00);
  assert.equal(await owed(current.id, "merchant"), 0);
  assert.equal((await alertsFor(current.id)).length, 1);
  await send(db, old, "confirmed");
  assert.deepEqual(await alertsFor(old.id), [], "a repeat for the payment that paid the order is not an extra payment");
});

test("repeated and late events change nothing more", async () => {
  const { before, extra, paying, eventId } = await paidTwice("failed", "accepted");
  assert.equal((await send(db, extra, "confirmed", eventId)).duplicate, true);
  await send(db, extra, "confirmed");
  await assert.rejects(send(db, extra, "failed"), /Cannot move payment from confirmed to failed/);
  await assert.rejects(send(db, paying, "expired"), /Cannot move payment from confirmed to expired/);
  assert.equal(await owed(extra.id, "platform", "buyer_refund_payable"), extra.amount);
  assert.equal((await alertsFor(extra.id)).length, 1);
  assert.deepEqual((await paymentsOf(before.id)).map((payment) => payment.status), ["confirmed", "confirmed"]);
  assert.equal((await getOrder(db, before.id)).status, "accepted");
});

test("money that arrives on a closed link pays an unpaid order, and the newer link becomes the extra payment", async () => {
  for (const closed of ["failed", "expired"] as const) {
    const order = await placeOrder();
    const old = await open(order.id);
    await send(db, old, closed);
    const newer = await open(order.id);
    const paid = await send(db, old, "confirmed");
    assert.equal(paid.order.status, "paid");
    assert.equal(paid.order.paymentId, old.id);
    assert.equal(await owed(old.id, "merchant"), 10_000_00);
    const payoutPayment = async () => (await payoutLedgerForMerchant(db, shop.merchantId)).items.find((entry) => entry.order.id === order.id)?.payment.id;
    // The newer link is still open at the provider. It must not hide the payment that paid the order.
    assert.equal(await payoutPayment(), old.id);
    assert.equal((await paymentForOrder(db, order.id))?.id, old.id);
    assert.equal((await buyerOrderRefundEligibility(db, order.id, shop.buyerId)).eligible, true);
    assert.equal((await listBuyerOrders(db, shop.buyerId, 1))[0]?.paymentStatus, "confirmed");
    await advance(order.id, "accepted");
    await send(db, newer, "confirmed");
    assert.equal(await owed(newer.id, "merchant"), 0);
    assert.equal((await alertsFor(newer.id)).length, 1);
    assert.equal(await payoutPayment(), old.id);
  }
});

test("one link charged twice by the provider is given to staff", async () => {
  const order = await placeOrder();
  const payment = await open(order.id);
  await send(db, payment, "confirmed", randomUUID(), "tx-1");
  await send(db, payment, "confirmed", randomUUID(), "tx-1");
  assert.deepEqual(await alertsFor(payment.id), []);
  await advance(order.id, "accepted");
  await send(db, payment, "confirmed", randomUUID(), "tx-2");
  assert.deepEqual((await alertsFor(payment.id)).map((alert) => alert.message), [
    `Payment ${payment.id} for order ${order.orderNumber} was charged twice by the provider: transaction tx-1, then transaction tx-2, NGN 11500.00 each. The second charge is not in the seller's payout or in Neo's books, and Neo has not refunded it. Check both transactions with the provider. You can refund transaction tx-2 in the provider's dashboard: Neo then asks you about that refund before it changes the order or the seller's payout. Do not use the refund form for it. Close this alert when the second charge is settled.`]);
  assert.equal(await owed(payment.id, "merchant"), 10_000_00);
});

test("staff can refund an extra payment without touching the order or the seller's payout", async () => {
  const { before, extra, paying } = await paidTwice("expired", "completed");
  const payout = async () => (await payoutLedgerForMerchant(db, shop.merchantId)).items.find((entry) => entry.order.id === before.id)!.payout;
  const payoutBefore = await payout();
  assert.equal(payoutBefore.status, "eligible");
  const clearing = await platformClearingBalance(db, "NGN");
  await assert.rejects(queuePaymentRefund(db, { actor: admin, paymentId: paying.id, provider: mockPaymentProvider, reason: "Wrong payment", refundsEnabled: true }), /requires a buyer refund request or dispute state/);

  const queued = await queuePaymentRefund(db, { actor: admin, paymentId: extra.id, provider: mockPaymentProvider, reason: "Buyer paid twice", notificationProvider: "mock", refundsEnabled: true });
  assert.equal(queued.attempt.amount, extra.amount);
  assert.deepEqual(queued.attempt.owners, { merchant: 0, creator: 0, courier: 0, neo: extra.amount });
  assert.deepEqual(await db.query("SELECT id FROM settlement_reserve_lots WHERE payment_id = $1", [extra.id]), [], "nothing is reserved from the seller");
  assert.deepEqual(await payout(), payoutBefore);
  const delivered = await deliverPaymentRefundCommand(db, queued.command, mockPaymentProvider, true);
  const event = { kind: "adjustment" as const, eventId: `refund-${extra.id}`, providerReference: extra.providerReference, providerCaseReference: delivered.providerReference,
    adjustmentType: "refund" as const, status: "succeeded" as const, amount: extra.amount, currency: extra.currency, occurredAt: new Date().toISOString(), rawPayload: {} };
  assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome, "applied");
  assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome, "duplicate");

  assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).status, "succeeded");
  assert.equal((await getPayment(db, extra.id)).status, "refunded");
  assert.equal((await getOrder(db, before.id)).status, "completed");
  assert.deepEqual(await payout(), payoutBefore);
  assert.equal(await owed(extra.id, "platform", "buyer_refund_payable"), 0);
  assert.equal(await owed(paying.id, "merchant"), 10_000_00);
  assert.equal(await platformClearingBalance(db, "NGN"), clearing - extra.amount);
  assert.deepEqual((await alertsFor(extra.id)).map((alert) => alert.status), ["resolved"]);
  assert.equal((await paymentAdjustmentOperationsPage(db)).alerts.some((alert) => (alert as { entity_id: string }).entity_id === extra.id), false);
  assert.equal((await listBuyerOrders(db, shop.buyerId, 20)).find((entry) => entry.orderId === before.id)?.paymentStatus, "confirmed");
  const notices = await db.query<{ payload: string }>("SELECT canonical_payload_json AS payload FROM outbox_commands WHERE aggregate_type = 'payment_adjustment_notice' AND aggregate_id = $1", [extra.id]);
  assert.deepEqual(notices.map((notice) => JSON.parse(notice.payload).message), [{ toPhoneNumber: shop.buyerPhone, messageType: "text",
    body: `A NGN 11500.00 refund was confirmed for an extra payment on order ${before.orderNumber}. Your order has not changed. Your bank or card provider controls when it appears in your account.` }]);
});

test("closing an amount that did not fit an extra payment leaves an order that its own chargeback holds", async () => {
  const { before, extra, paying } = await paidTwice("failed", "completed");
  await adjust(extra, "lost", { type: "chargeback", amount: 1_000_00 });
  assert.equal((await adjust(extra, "lost", { type: "chargeback" })).outcome, "conflict");
  await adjust(paying, "opened", { type: "chargeback" });
  const alert = await db.queryOne<{ id: string }>("SELECT id FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_conflict' AND entity_id LIKE $1 || ':%' AND status = 'open'", [extra.id]);
  await decideChargedTwice(db, { actor: admin, alertId: alert!.id, decision: "close", note: "Checked.", left: extra.amount - 1_000_00 });
  assert.equal((await getOrder(db, before.id)).status, "disputed");
});

test("staff say if the bank took all of an extra payment or nothing, and the order and the seller do not change", async (t) => {
  for (const decision of ["count", "close"] as const) await t.test(decision, async () => {
    await openShop();
    const { before, extra } = await paidTwice("failed", "completed");
    const state = async () => { const entry = await payoutFor(before.id); return [(await getOrder(db, before.id)).status, entry!.payout.status, entry!.payout.amount]; };
    const orderBefore = await state(), ref = randomUUID();
    await adjust(extra, "opened", { ref, type: "chargeback" });
    const refund = await queuePaymentRefund(db, { actor: admin, paymentId: extra.id, provider: mockPaymentProvider, reason: "Buyer paid twice", refundsEnabled: true });
    assert.equal((await adjust(extra, "lost", { ref, type: "chargeback", amount: extra.amount + 1_00 })).outcome, "conflict");
    const alert = (await paymentAdjustmentOperationsPage(db)).alerts.find((row) => row.alert_type === "payment_adjustment_conflict" && row.entity_id.startsWith(extra.id))!;
    const loss = (alert as unknown as { facts: AlertFacts }).facts;
    assert.deepEqual([loss.left, loss.seller, loss.isExtra], [extra.amount, 0, true]);
    await decideChargedTwice(db, { actor: admin, alertId: alert.id, decision, note: "Checked.", left: extra.amount });
    assert.equal((await getPayment(db, extra.id)).status, decision === "count" ? "refunded" : "confirmed");
    assert.equal(await owed(extra.id, "platform", "buyer_refund_payable"), decision === "count" ? 0 : extra.amount);
    const send = deliverPaymentRefundCommand(db, refund.command, mockPaymentProvider, true);
    if (decision === "count") await assert.rejects(send, /only NGN 0\.00 of the payment is left/);
    else await send;
    assert.deepEqual(await state(), orderBefore);
  });
});

test("a chargeback on an extra payment leaves the order and the seller alone", async () => {
  for (const result of ["won", "lost"] as const) {
    const { before, extra, paying } = await paidTwice("failed", "completed");
    const chargeback = (status: "opened" | "won" | "lost", payment = extra) => processPaymentAdjustmentEvent(db, { provider: "mock", notificationProvider: "mock", event: { kind: "adjustment", eventId: `case-${payment.id}-${status}`,
      providerReference: payment.providerReference, providerCaseReference: `case-${payment.id}`, adjustmentType: "chargeback", status, amount: payment.amount, currency: payment.currency, occurredAt: new Date().toISOString(), rawPayload: {} } });
    await chargeback("opened");
    assert.equal((await getOrder(db, before.id)).status, "completed");
    assert.equal((await db.query("SELECT id FROM outbox_commands WHERE aggregate_id = $1 AND canonical_payload_json LIKE '%' || $2 || '%'", [extra.id, shop.ownerPhone])).length, 0);
    assert.equal((await alertsFor(extra.id)).find((alert) => alert.alert_type === "provider_chargeback_opened")?.message,
      `A provider chargeback opened on extra payment ${extra.id} for order ${before.orderNumber}. The order and the seller's payout did not change.`);
    await chargeback(result);
    assert.equal((await getOrder(db, before.id)).status, "completed");
    assert.equal((await getPayment(db, extra.id)).status, result === "lost" ? "refunded" : "confirmed");
    assert.equal(await owed(extra.id, "platform", "buyer_refund_payable"), result === "lost" ? 0 : extra.amount);
    const item = (await payoutLedgerForMerchant(db, shop.merchantId)).items.find((entry) => entry.order.id === before.id)!;
    assert.deepEqual([item.payout.status, item.payout.amount], ["eligible", 10_000_00]);
    if (result === "lost") continue;
    assert.equal((await db.queryOne<{ note: string }>("SELECT note FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_status = 'won'", [extra.id]))?.note,
      "Chargeback on an extra payment was won; the money is still held for the buyer.");
    await chargeback("opened", paying);
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: { kind: "adjustment", eventId: `again-${extra.id}`, providerReference: extra.providerReference, providerCaseReference: `case-${extra.id}`,
      adjustmentType: "chargeback", status: "won", amount: extra.amount, currency: extra.currency, occurredAt: new Date().toISOString(), rawPayload: {} } });
    assert.equal((await getOrder(db, before.id)).status, "disputed", "winning the extra payment's case does not end the case on the order's own payment");
  }
});

test("a win after a part of an extra payment was lost is recorded and stops nothing", async () => {
  await openShop();
  const { before, extra } = await paidTwice("failed", "completed");
  const ref = randomUUID();
  assert.equal((await adjust(extra, "lost", { ref, type: "chargeback", amount: 1_000_00 })).outcome, "applied");
  assert.equal((await adjust(extra, "won", { ref, type: "chargeback", amount: 1_000_00 })).outcome, "applied");
  assert.deepEqual((await alertsFor(extra.id)).filter((alert) => alert.alert_type === "payment_adjustment_conflict"), []);
  assert.equal(await owed(extra.id, "platform", "buyer_refund_payable"), extra.amount - 1_000_00);
  assert.equal((await getOrder(db, before.id)).status, "completed");
  assert.equal((await payoutFor(before.id))!.payout.status, "eligible");
});

test("the payout waits for a refund after a partial loss, also when the refund takes nothing from the seller", async () => {
  const LEFT = 5_652_17;
  const { order, payment } = await chargedTwice(false);
  const ref = randomUUID();
  for (const status of ["opened", "lost"] as const) await adjust(payment, status, { ref, type: "chargeback", amount: 5_000_00 });
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", LEFT, LEFT]);
  const refund = async () => await queuePaymentRefund(db, { actor: admin, paymentId: payment.id, provider: mockPaymentProvider, amount: 100_00, owners: { merchant: 0, creator: 0, courier: 100_00, neo: 0 }, reason: "Late delivery", refundsEnabled: true });
  const { attempt } = await refund();
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 0, LEFT], "the refund waits");
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'failed' WHERE id = $1", [attempt.id]);
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", LEFT, LEFT], "a refund that failed took nothing");
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'reconciling' WHERE id = $1", [attempt.id]);
  await adjust(payment, "succeeded", { amount: 100_00 });
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 0, LEFT], "after a refund by Neo the rest stays on hold");
});

test("the buyer is told once about an extra payment, and not that it paid the order", async () => {
  const order = await placeOrder();
  const old = await open(order.id);
  await send(db, old, "expired");
  const paying = await open(order.id);
  const notices = async (paymentId: string) => (await db.query<{ payload: string }>("SELECT canonical_payload_json AS payload FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_id = $1 ORDER BY ordering_sequence", [paymentId]))
    .map((notice) => JSON.parse(notice.payload).message);
  const event = (payment: PaymentRecord) => ({ provider: "mock" as const, event: { eventId: randomUUID(), providerReference: payment.providerReference, status: "confirmed" as const, rawPayload: {} } });
  assert.ok((await processWhatsAppPaymentEvent(db, event(paying))).outboundMessage);
  const messages = async () => Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))!.count);
  const sent = await messages();
  const second = await processWhatsAppPaymentEvent(db, event(old));
  assert.equal(second.payment.status, "confirmed");
  assert.equal(second.outboundMessage, undefined);
  assert.equal(await messages(), sent);
  const chat = await db.queryOne<{ metadata_json: string }>("SELECT metadata_json FROM chat_sessions WHERE state = 'buyer_order_paid' AND metadata_json LIKE '%' || $1 || '%'", [order.id]);
  assert.equal(JSON.parse(chat!.metadata_json).buyerDiscovery.paymentId, paying.id);

  const received = { toPhoneNumber: shop.buyerPhone, messageType: "text",
    body: `We received an extra payment of NGN 11500.00 for order ${order.orderNumber}, which was already paid. Your order has not changed. We are holding the extra money for you and our team is checking it. Please do not pay again.` };
  assert.deepEqual(await notices(paying.id), []);
  assert.deepEqual(await notices(old.id), [received]);
  await processWhatsAppPaymentEvent(db, event(old));
  assert.deepEqual(await notices(old.id), [received], "another confirmation of the same payment is not told again");
  await processPaymentAdjustmentEvent(db, { provider: "mock", notificationProvider: "mock", event: { kind: "adjustment", eventId: `refund-${old.id}`, providerReference: old.providerReference, providerCaseReference: `refund-${old.id}`,
    adjustmentType: "refund", status: "succeeded", amount: old.amount, currency: old.currency, occurredAt: new Date().toISOString(), rawPayload: {} } });
  assert.deepEqual((await notices(old.id)).map((notice) => notice.body.split(" ").slice(0, 2).join(" ")), ["We received", "A NGN"], "the refund message comes after it");

  // The order may already be on its way when the second payment arrives.
  const moved = await placeOrder();
  const late = await open(moved.id);
  await send(db, late, "expired");
  await send(db, await open(moved.id), "confirmed");
  await advance(moved.id, "accepted");
  await processWhatsAppPaymentEvent(db, event(late));
  assert.equal((await notices(late.id)).length, 1);
});

test("the ledger backfill skips an extra payment and still handles the others", async () => {
  const { extra } = await paidTwice("expired", "completed");
  await backfillConfirmedPaymentLedger(db);
  assert.equal(await owed(extra.id, "merchant"), 0);
});

test("an order paid twice stays one purchase, before and after the extra payment is refunded", async () => {
  const buyer = await createUser(db, { phoneNumber: "+2348044444444", roles: ["buyer"] });
  const counts = async () => {
    const { secondQualifiedPurchase: { day90 }, repeatPurchaseByCategory: category } = await retentionMetrics(db);
    return [day90.numerator, day90.denominator, category.numerator, category.denominator];
  };
  const [second, buyers, repeats, categories] = await counts();
  const { before, extra } = await paidTwice("expired", "completed", buyer.id);
  const receiptId = randomUUID();
  await db.execute(
    `INSERT INTO conversation_action_receipts (id, idempotency_key, actor_user_id, action_type, subject_type, subject_id, payload_hash, authority_json, status, created_at, updated_at)
     SELECT $1, $1, owner_user_id, 'seller_customer_follow_up', 'user', $2, 'test', '{}', 'completed', $3, $3 FROM merchants WHERE id = $4`,
    [receiptId, buyer.id, new Date().toISOString(), shop.merchantId]);
  const suggestion = { product: { id: "other", category: "home" }, variant: { id: "other" }, merchantId: "other" } as unknown as CatalogueSearchResult;
  const onePurchase = async () => {
    assert.deepEqual(await counts(), [second, buyers! + 1, repeats, categories! + 1]);
    const [ranked] = await rankPersonalisedDiscovery(db, { buyerId: buyer.id, currentExplicitQuery: "kettle", currentResults: [suggestion], enabled: true });
    assert.ok(ranked!.evidence.includes("fulfilled_purchase_history"));
    await recordExactFollowUpConversion(db, { actionReceiptId: receiptId, orderId: before.id });
  };
  await onePurchase();
  await processPaymentAdjustmentEvent(db, { provider: "mock", event: { kind: "adjustment", eventId: `refund-${extra.id}`, providerReference: extra.providerReference, providerCaseReference: `refund-${extra.id}`,
    adjustmentType: "refund", status: "succeeded", amount: extra.amount, currency: extra.currency, occurredAt: new Date().toISOString(), rawPayload: {} } });
  assert.equal((await getPayment(db, extra.id)).status, "refunded");
  await onePurchase();

  const reviewed = async () => (await merchantRiskContext(db, shop.merchantId)).paidRefundReviewCount;
  const reviewedBefore = await reviewed();
  await db.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [before.id]);
  assert.equal(await reviewed(), reviewedBefore + 1);
});

test("a refund of a second charge that Neo did not start is given to staff, and one Neo started still works", async () => {
  await openShop();
  const order = await placeOrder();
  const payment = await open(order.id);
  await send(db, payment, "confirmed", randomUUID(), "tx-1");
  await advance(order.id, "completed");
  await send(db, payment, "confirmed", randomUUID(), "tx-2");
  const payout = (await payoutFor(order.id))!.payout;
  assert.equal(payout.amount, 10_000_00);
  const untouched = async () => {
    assert.equal((await getPayment(db, payment.id)).status, "confirmed");
    assert.equal(await owed(payment.id, "merchant"), 10_000_00);
    assert.deepEqual(await noticesFor(payment.id), []);
  };

  const refundId = randomUUID();
  assert.equal((await adjust(payment, "succeeded", { ref: refundId })).outcome, "conflict");
  await untouched();
  assert.equal((await getOrder(db, order.id)).status, "completed");
  const waiting = (await payoutFor(order.id))!.payout;
  assert.deepEqual([waiting.status, waiting.amount, waiting.reason], ["held", 0, "Neo is checking a refund or chargeback on this payment. The payout can be sent after that."]);
  assert.deepEqual((await heldFor(payment.id)).map((alert) => alert.message), [
    `The provider reported a refund of NGN 11500.00 on payment ${payment.id} for order ${order.orderNumber}. This payment was charged twice, and the provider did not say which charge it is about. ${UNTOUCHED}`]);
  await decide(payment.id, "leave");
  assert.deepEqual(((after) => [after.status, after.amount])((await payoutFor(order.id))!.payout), ["eligible", payout.amount]);
  await untouched();
  assert.equal((await adjust(payment, "lost", { type: "chargeback" })).outcome, "conflict", "a lost chargeback may be for the second charge too");
  await untouched();

  await db.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [order.id]);
  const queued = await queuePaymentRefund(db, { actor: admin, paymentId: payment.id, provider: mockPaymentProvider, reason: "Buyer returned the kettle", refundsEnabled: true });
  assert.equal((await adjust(payment, "succeeded")).outcome, "conflict", "a refund from the dashboard is not taken for the one that Neo has only queued");
  await untouched();
  await assert.rejects(deliverPaymentRefundCommand(db, queued.command, mockPaymentProvider, true), /Waiting: first answer the open question about this payment/);
  for (const { id } of await heldFor(payment.id)) await decideChargedTwice(db, { actor: admin, alertId: id, decision: "leave", note: "The second charge." });
  const delivered = await deliverPaymentRefundCommand(db, queued.command, mockPaymentProvider, true);
  assert.equal((await adjust(payment, "failed")).outcome, "conflict", "and its failure does not end Neo's refund");
  assert.equal((await adjust(payment, "pending")).outcome, "observed");
  assert.equal((await adjust(payment, "lost", { type: "chargeback" })).outcome, "conflict");
  assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).providerReference, delivered.providerReference);
  const other = randomUUID();
  assert.equal((await adjust(payment, "succeeded", { ref: other })).outcome, "conflict", "nor for the one that Neo sent under another reference");
  const question = (await db.queryOne<{ id: string; message: string }>("SELECT alert.id, alert.message FROM financial_operations_alerts alert JOIN payment_adjustment_evidence e ON alert.entity_id = e.payment_id || ':' || e.provider_event_id WHERE e.provider_case_reference = $1", [other]))!;
  assert.match(question.message, /Neo also sent its own refund of NGN 11500\.00 on this payment and waits for the answer\. Poll it first, under "Adjustment attempts"\. If this is the same refund, choose "The provider took nothing more"\./);
  await assert.rejects(decideChargedTwice(db, { actor: admin, alertId: question.id, decision: "count", note: "Same amount." }), /Poll it first/);
  await untouched();
  assert.equal((await adjust(payment, "succeeded", { ref: delivered.providerReference })).outcome, "applied");
  assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).status, "succeeded");
  assert.deepEqual([(await getPayment(db, payment.id)).status, (await getOrder(db, order.id)).status], ["refunded", "refunded"]);
});

test("the payment that paid an order is its newest one, so older code reads the right one too", async () => {
  for (const byHand of [false, true]) {
    const order = await placeOrder();
    const old = await open(order.id);
    await send(db, old, "failed");
    const newer = await open(order.id);
    if (byHand) await reconcilePaymentManually(db, { actor: admin, decision: "confirm", paymentId: old.id, reason: "The bank shows the transfer." });
    else await send(db, old, "confirmed");
    // What the code before this change runs to find the payment for payouts, refunds and order lists.
    const newest = async () => (await paymentsOf(order.id)).at(-1)?.id;
    assert.equal(await newest(), old.id);
    await send(db, newer, "confirmed");
    assert.equal(await newest(), old.id);
    const change = await db.queryOne<{ before_snapshot: string; after_snapshot: string }>("SELECT before_snapshot, after_snapshot FROM audit_logs WHERE entity_id = $1 AND action = $2 ORDER BY created_at DESC, id DESC LIMIT 1", [old.id, byHand ? "payment.reconciled_by_admin" : "payment.status_changed"]);
    const createdAt = (snapshot: string) => { const value = JSON.parse(snapshot); return (value.payment ?? value).createdAt; };
    assert.equal(createdAt(change!.before_snapshot), old.createdAt, "the real time stays in the audit log");
    assert.equal(createdAt(change!.after_snapshot), (await getPayment(db, old.id)).createdAt);
  }
});

test("a real payment that arrives after staff confirmed another one by hand is held for a check, and the buyer is not told", async () => {
  await openShop();
  const order = await placeOrder();
  const real = await open(order.id);
  await send(db, real, "failed");
  const byHand = await open(order.id);
  await reconcilePaymentManually(db, { actor: admin, decision: "confirm", paymentId: byHand.id, reason: "Receipt shows the transfer." });
  await advance(order.id, "completed");
  const event = { eventId: randomUUID(), providerReference: real.providerReference, status: "confirmed" as const, rawPayload: {} };
  await processWhatsAppPaymentEvent(db, { provider: "mock", event });

  assert.equal((await getPayment(db, real.id)).status, "confirmed", "the record of the money is kept");
  assert.equal(await owed(real.id, "platform", "buyer_refund_payable"), real.amount);
  assert.equal(await owed(real.id, "merchant"), 0);
  assert.equal((await payoutFor(order.id))!.payout.amount, 10_000_00);
  assert.deepEqual(await noticesFor(real.id), []);
  assert.deepEqual((await alertsFor(real.id)).map((alert) => [alert.alert_type, alert.severity, alert.message]), [["payment_confirmed_by_hand_check", "critical",
    `Order ${order.orderNumber} was marked paid by hand with payment ${byHand.id}. The provider has now confirmed another payment, ${real.id}, of NGN 11500.00. Do not refund it yet: it may be the buyer's only real payment. First check with the provider or the bank whether the money for payment ${byHand.id} arrived. The new payment is held, the seller's payout has not changed and the buyer has not been told. If both arrived, queue a refund for payment ${real.id}. If payment ${byHand.id} never arrived, do not refund; a developer must correct the records.`]]);

  // The check showed two real payments, so staff refund one and the alert closes.
  await adjust(real, "succeeded");
  assert.deepEqual((await alertsFor(real.id)).map((alert) => alert.status), ["resolved"]);
  assert.equal((await getOrder(db, order.id)).status, "completed");

  // Once the provider has confirmed the first payment as well, another one is an ordinary extra payment.
  const both = await placeOrder();
  const late = await open(both.id);
  await send(db, late, "failed");
  const paying = await open(both.id);
  await reconcilePaymentManually(db, { actor: admin, decision: "confirm", paymentId: paying.id, reason: "Receipt shows the transfer." });
  await delay(5);
  await send(db, paying, "confirmed");
  await send(db, late, "confirmed");
  assert.deepEqual((await alertsFor(late.id)).map((alert) => alert.alert_type), ["duplicate_order_payment"]);
});

test("a refund that arrives before its payment waits for it, and leaves no debt", async () => {
  await openShop();
  // The order was paid through another link.
  const { before, extra } = await (async () => {
    const order = await placeOrder();
    const link = await open(order.id);
    await send(db, link, "failed");
    await send(db, await open(order.id), "confirmed");
    await advance(order.id, "completed");
    return { before: await getOrder(db, order.id), extra: link };
  })();
  const payout = (await payoutFor(before.id))!.payout;
  const debts = () => db.query("SELECT owner_id, amount FROM settlement_negative_balances WHERE amount > 0 AND owner_id = $1", [shop.merchantId]);
  const debtsBefore = await debts();
  assert.equal((await adjust(extra, "succeeded")).outcome, "observed");
  assert.equal((await getOrder(db, before.id)).status, "completed");
  assert.deepEqual((await payoutFor(before.id))!.payout, payout);
  assert.deepEqual(await debts(), debtsBefore);
  assert.deepEqual((await alertsFor(extra.id)).map((alert) => [alert.alert_type, alert.status, alert.message]), [["payment_adjustment_before_payment", "open",
    `The provider reported a refund (succeeded) of NGN 11500.00 on payment ${extra.id} for order ${before.orderNumber}, but Neo has not seen that payment arrive: it is failed. Neo changed nothing. If the payment is confirmed later, Neo applies this by itself and closes this alert. Check the payment with the provider and do not refund it again.`]]);

  const confirm = () => processWhatsAppPaymentEvent(db, { provider: "mock", event: { eventId: randomUUID(), providerReference: extra.providerReference, status: "confirmed", rawPayload: {} } });
  await confirm();
  await confirm();
  assert.deepEqual((await noticesFor(extra.id)).map((notice) => notice.body), [
    `A NGN 11500.00 refund was confirmed for an extra payment on order ${before.orderNumber}. Your order has not changed. Your bank or card provider controls when it appears in your account.`], "never told that the money is held");
  assert.equal((await getPayment(db, extra.id)).status, "refunded");
  assert.equal(await owed(extra.id, "platform", "buyer_refund_payable"), 0);
  assert.deepEqual((await alertsFor(extra.id)).map((alert) => alert.status), ["resolved", "resolved"]);
  assert.equal((await getOrder(db, before.id)).status, "completed");
  assert.deepEqual((await payoutFor(before.id))!.payout, payout);

  // The order is unpaid: the late payment pays it, and the refund then takes effect.
  const unpaid = await placeOrder();
  const only = await open(unpaid.id);
  await adjust(only, "succeeded");
  assert.equal((await getOrder(db, unpaid.id)).status, "payment_pending");
  const paid = await send(db, only, "confirmed");
  assert.deepEqual([paid.payment.status, paid.order.status], ["refunded", "refunded"]);
  assert.equal(await owed(only.id, "merchant"), 0);

  // A chargeback that opens first does not dispute an order that another payment paid.
  const disputed = await placeOrder();
  const link = await open(disputed.id);
  await send(db, link, "expired");
  await send(db, await open(disputed.id), "confirmed");
  await adjust(link, "opened", { type: "chargeback" });
  assert.equal((await getOrder(db, disputed.id)).status, "paid");
});

test("a second charge after a refund reaches staff", async () => {
  for (const [amount, status] of [[1_000_00, "partially_refunded"], [11_500_00, "refunded"]] as const) {
    const order = await placeOrder();
    const payment = await open(order.id);
    await send(db, payment, "confirmed", randomUUID(), "tx-1");
    await adjust(payment, "succeeded", { amount });
    const second = await send(db, payment, "confirmed", randomUUID(), "tx-2");
    assert.equal(second.payment.status, status);
    assert.equal((await alertsFor(payment.id)).filter((alert) => alert.alert_type === "payment_charged_twice").length, 1);
    await send(db, payment, "confirmed", randomUUID(), "tx-1");
    assert.equal((await getPayment(db, payment.id)).status, status);
  }
});

test("a failed attempt is not a first charge", async () => {
  for (const storedByOldCode of [false, true]) {
    const { payment } = await openFlutterwave();
    const transaction = randomInt(1e9, 2e9);
    await flutterwaveSends(payment, transaction, "failed");
    assert.equal((await getPayment(db, payment.id)).providerTransactionId, undefined);
    if (storedByOldCode) await db.execute("UPDATE payments SET provider_transaction_id = $1 WHERE id = $2", [String(transaction), payment.id]);
    await delay(5);
    await reconcilePaymentManually(db, { actor: admin, decision: "confirm", paymentId: payment.id, reason: "Receipt shows the transfer." });
    await delay(5);
    await flutterwaveSends(payment, transaction + 1, "successful");
    assert.deepEqual(await alertsFor(payment.id), []);
    assert.equal((await getPayment(db, payment.id)).providerTransactionId, String(transaction + 1));
    await flutterwaveSends(payment, transaction + 2, "successful");
    assert.match((await alertsFor(payment.id))[0]!.message, new RegExp(`transaction ${transaction + 1}, then transaction ${transaction + 2},`));
  }
});

test("a Flutterwave payment that fails and then succeeds under one transaction id is not lost", async () => {
  const { order, payment } = await openFlutterwave();
  const transaction = randomInt(1e9, 2e9);
  const receive = async (status: "failed" | "successful") => {
    const payload = flutterwaveCharge(payment, transaction, status);
    return (await receivePaymentCallback(db, { provider: flutterwave, payload, rawBody: payload.rawBody })).duplicate;
  };
  assert.deepEqual([await receive("failed"), await receive("successful"), await receive("failed"), await receive("successful")], [false, false, true, true]);
  // The id that the code before this change stored for every status, in the inbox and with the payment.
  assert.equal(flutterwave.parseWebhook(flutterwaveCharge(payment, transaction, "failed")).eventId, `charge.completed:${transaction}`);
  await flutterwaveSends(payment, transaction, "failed");
  assert.equal((await flutterwaveSends(payment, transaction, "successful")).order.status, "paid");
  assert.equal((await getOrder(db, order.id)).paymentId, payment.id);
});

test("a Flutterwave success stored before this change and delivered again changes nothing", async () => {
  const { order, payment } = await openFlutterwave();
  const transaction = randomInt(1e9, 2e9);
  await processPaymentWebhookEvent(db, { provider: "flutterwave", event: { eventId: `charge.completed:${transaction}`, providerReference: payment.providerReference, providerTransactionId: String(transaction), status: "confirmed", rawPayload: {} } });
  await advance(order.id, "accepted");
  const again = await flutterwaveSends(payment, transaction, "successful");
  assert.deepEqual([again.payment.status, again.order.status], ["confirmed", "accepted"]);
  assert.deepEqual(await alertsFor(payment.id), []);
  assert.equal(await owed(payment.id, "merchant"), 10_000_00);
});

test("an open link is found when a closed one has a later time from another server", async () => {
  const order = await placeOrder();
  const closed = await open(order.id);
  await send(db, closed, "failed");
  await db.execute("UPDATE payments SET created_at = $1 WHERE id = $2", [new Date(Date.now() + 60_000).toISOString(), closed.id]);
  const first = await open(order.id);
  assert.equal((await open(order.id)).id, first.id);
  assert.equal((await queue(db, order.id)).id, first.id);
  assert.equal((await paymentsOf(order.id)).length, 2);
  await send(db, first, "confirmed");
  assert.equal((await paymentForOrder(db, order.id))?.id, first.id);
});

test("a payment whose refund older code already applied is not held for the buyer", async () => {
  const order = await placeOrder();
  const link = await open(order.id);
  await send(db, link, "failed");
  await send(db, await open(order.id), "confirmed");
  // Older code applied a refund to a payment that Neo had never seen arrive.
  await db.execute(
    `INSERT INTO payment_adjustment_evidence (id, payment_id, provider, provider_event_id, provider_case_reference, adjustment_type, provider_status, amount, currency, owner_allocation_json, outcome, note, actor_type, actor_id, occurred_at, created_at)
     VALUES ($1, $2, 'mock', $1, $1, 'refund', 'succeeded', $3, 'NGN', '{"merchant":0,"creator":0,"courier":0,"neo":0}', 'applied', 'old', 'provider', 'mock', $4, $4)`, [randomUUID(), link.id, link.amount, new Date().toISOString()]);
  await processWhatsAppPaymentEvent(db, { provider: "mock", event: { eventId: randomUUID(), providerReference: link.providerReference, status: "confirmed", rawPayload: {} } });
  assert.equal(await owed(link.id, "platform", "buyer_refund_payable"), 0);
  assert.deepEqual(await noticesFor(link.id), []);
  assert.deepEqual((await alertsFor(link.id)).map((alert) => [alert.alert_type, alert.message]), [["payment_confirmed_after_refund",
    `The provider confirmed payment ${link.id} of NGN 11500.00 for order ${order.orderNumber} after its refund was already recorded. Neo did not hold the money or tell the buyer. The old refund may have changed the order and the seller's balance by mistake, so a developer must check the records. Do not refund this payment again.`]]);
});

test("the buyer is not told that a refunded or cancelled order is still live", async () => {
  for (const status of ["refunded", "cancelled"] as const) {
    const order = await placeOrder();
    const old = await open(order.id);
    await send(db, old, "expired");
    const paying = await open(order.id);
    await send(db, paying, "confirmed");
    if (status === "refunded") await adjust(paying, "succeeded");
    else await db.execute("UPDATE orders SET status = 'cancelled' WHERE id = $1", [order.id]);
    assert.equal((await getOrder(db, order.id)).status, status);
    await processWhatsAppPaymentEvent(db, { provider: "mock", event: { eventId: randomUUID(), providerReference: old.providerReference, status: "confirmed", rawPayload: {} } });
    await adjust(old, "succeeded");
    assert.equal((await getOrder(db, order.id)).status, status);
    assert.deepEqual((await noticesFor(old.id)).map((notice) => notice.body), [
      `We received another payment of NGN 11500.00 for order ${order.orderNumber}, which was already ${status}. We are holding this money for you and our team is checking it. Please do not pay for this order again.`,
      `A NGN 11500.00 refund was confirmed for an extra payment on order ${order.orderNumber}. Your bank or card provider controls when it appears in your account.`]);
  }
});

test("a chargeback after a second charge leaves the order alone until staff say which charge it is about", async () => {
  for (const [end, choice, expected] of [
    ["won", undefined, ["completed", 10_000_00, 10_000_00]],
    ["lost", "leave", ["completed", 10_000_00, 10_000_00]],
    ["lost", "count", ["refunded", 0, 0]],
  ] as const) {
    const { order, payment } = await chargedTwice();
    const ref = randomUUID();
    assert.equal((await adjust(payment, "opened", { ref, type: "chargeback" })).outcome, "conflict");
    assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 0, 10_000_00], "the order does not change and the payout waits");
    assert.equal(await reserved(payment.id), 0);
    assert.deepEqual(await noticesFor(payment.id), [], "the seller is not told of a chargeback that may not be theirs");
    assert.deepEqual((await heldFor(payment.id)).map((alert) => alert.message), [
      `The provider opened a chargeback of NGN 11500.00 on payment ${payment.id} for order ${order.orderNumber}. This payment was charged twice, and the provider did not say which charge it is about. ${UNTOUCHED}`]);
    // Closing the charged-twice alert must not make a later result count against the seller by itself.
    const [twice] = await db.query<{ id: string }>("SELECT id FROM financial_operations_alerts WHERE alert_type = 'payment_charged_twice' AND entity_id = $1", [`${payment.id}:tx-2`]);
    await decideChargedTwice(db, { actor: admin, alertId: twice!.id, decision: "close", note: "Settled." });
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    assert.deepEqual((await alertsFor(`${payment.id}:tx-2`)).map((alert) => alert.status), ["resolved"], "the same second charge is not reported again");
    assert.equal((await adjust(payment, end, { ref, type: "chargeback" })).outcome, end === "won" ? "observed" : "conflict");
    assert.deepEqual(await stateOf(order.id, payment.id), ["completed", end === "won" ? 10_000_00 : 0, 10_000_00]);
    if (choice) {
      assert.match((await heldFor(payment.id))[0]!.message, /^The provider reported a lost chargeback of NGN 11500\.00 /);
      await decide(payment.id, choice);
    }
    assert.deepEqual(await heldFor(payment.id), []);
    assert.deepEqual(await stateOf(order.id, payment.id), expected);
  }
});

test("a partial loss on a link charged twice returns the order only when staff have answered everything", async () => {
  const HALF_LOST = 5_000_00;
  const LEFT = 5_652_17;
  // The chargeback opened before Neo knew of the second charge, so the order is disputed and staff decide on the result.
  for (const [choice, expected] of [["count", ["completed", LEFT, LEFT]], ["leave", ["completed", 10_000_00, 10_000_00]]] as const) {
    const { order, payment } = await chargedTwice(false);
    const ref = randomUUID();
    await adjust(payment, "opened", { ref, type: "chargeback", amount: HALF_LOST });
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    assert.equal((await adjust(payment, "lost", { ref, type: "chargeback", amount: HALF_LOST })).outcome, "conflict");
    assert.equal((await stateOf(order.id, payment.id))[0], "disputed");
    await decide(payment.id, choice);
    assert.deepEqual(await stateOf(order.id, payment.id), expected);
  }
  // Another refund is still a question, so a loss that is about the order's own charge does not end the matter.
  const { order, payment } = await chargedTwice();
  const ref = randomUUID();
  await adjust(payment, "opened", { ref, type: "chargeback", amount: HALF_LOST, transaction: "tx-1" });
  await adjust(payment, "succeeded", { amount: 1_000_00 });
  assert.equal((await adjust(payment, "lost", { ref, type: "chargeback", amount: HALF_LOST, transaction: "tx-1" })).outcome, "applied");
  assert.deepEqual((await stateOf(order.id, payment.id)).slice(0, 1), ["disputed"]);
  await decide(payment.id, "leave");
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", LEFT, LEFT]);
  // A new question comes when the order is already back. The payout waits for the answer.
  assert.equal((await adjust(payment, "opened", { ref: randomUUID(), type: "chargeback", amount: 1_000_00 })).outcome, "conflict");
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 0, LEFT]);
  assert.deepEqual(await db.query("SELECT status, amount FROM payouts WHERE order_id = $1", [order.id]), [{ status: "held", amount: 0 }]);
  await decide(payment.id, "leave");
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", LEFT, LEFT]);
});

test("staff are asked about a chargeback that opened again before the second charge, and a win still ends it", async () => {
  const amount = 5_000_00;
  for (const isAnswered of [true, false]) {
    const { order, payment } = await chargedTwice(false);
    const ref = randomUUID();
    for (const status of ["opened", "lost", "opened"] as const) await adjust(payment, status, { ref, type: "chargeback", amount });
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    assert.equal((await heldFor(payment.id)).length, 1);
    assert.deepEqual(await stateOf(order.id, payment.id), ["disputed", 0, 5_652_17]);
    if (isAnswered) await decide(payment.id, "leave");
    else {
      assert.equal((await adjust(payment, "won", { ref, type: "chargeback", amount })).outcome, "applied");
      assert.deepEqual(await heldFor(payment.id), []);
    }
    assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 5_652_17, 5_652_17]);
    assert.equal(await reserved(payment.id), 0);
  }
});

test("a chargeback that ended and opened again counts from its first loss, and a question stays open until staff answer", async (t) => {
  const HALF = 5_000_00, ALL = 10_000_00, REST = 5_652_17;
  type Step = "opened" | "won" | "lost" | "second charge";
  /** What happened, what staff choose, the order, its payout and the seller's money after that, and the open reserves. */
  const cases: Array<[Step[], "count" | "leave", [string, number, number], number]> = [
    [["second charge", "opened", "won", "opened"], "leave", ["completed", ALL, ALL], 0],
    [["second charge", "opened", "won", "opened"], "count", ["disputed", 0, ALL], 1],
    [["second charge", "opened", "lost", "opened"], "leave", ["completed", ALL, ALL], 0],
    [["second charge", "opened", "lost", "opened"], "count", ["disputed", 0, REST], 1],
    [["second charge", "opened", "lost", "opened", "won"], "leave", ["completed", ALL, ALL], 0],
    [["second charge", "opened", "lost", "opened", "won"], "count", ["completed", REST, REST], 0],
    [["second charge", "opened", "won", "opened", "lost", "opened", "won"], "count", ["completed", REST, REST], 0],
    [["second charge", "opened", "lost", "opened", "lost"], "count", ["completed", 1_304_34, 1_304_34], 0],
    [["second charge", "lost", "opened"], "count", ["completed", REST, REST], 0],
    [["opened", "second charge", "lost", "opened"], "count", ["disputed", 0, REST], 1],
    // The same amount again is a second loss when the case opened again before it, and otherwise the same one.
    [["opened", "lost", "second charge", "opened", "lost"], "count", ["completed", 1_304_34, 1_304_34], 0],
    [["opened", "lost", "second charge", "opened", "lost", "opened", "won"], "count", ["completed", 1_304_34, 1_304_34], 0],
    [["opened", "lost", "second charge", "lost"], "count", ["completed", REST, REST], 0],
    [["opened", "second charge", "lost", "opened", "won"], "leave", ["completed", ALL, ALL], 0],
    [["opened", "second charge", "lost", "opened", "won"], "count", ["completed", REST, REST], 0],
  ];
  for (const [steps, choice, expected, reserves] of cases) await t.test(`${steps.join(", ")}: ${choice}`, async () => {
    const { order, payment } = await chargedTwice(false);
    const ref = randomUUID();
    for (const step of steps) {
      if (step === "second charge") await send(db, payment, "confirmed", randomUUID(), "tx-2");
      else await adjust(payment, step, { ref, type: "chargeback", amount: HALF });
    }
    assert.equal((await stateOf(order.id, payment.id))[1], 0, "nothing can be paid out before the answer");
    await decide(payment.id, choice);
    assert.deepEqual(await stateOf(order.id, payment.id), expected);
    assert.equal(await reserved(payment.id), reserves);
    if (reserves) await adjust(payment, "won", { ref, type: "chargeback", amount: HALF });
    assert.deepEqual(await stateOf(order.id, payment.id), ["completed", expected[2], expected[2]], "the case is over");
  });
  await t.test("what staff answered before is not counted with a later answer", async () => {
    const { order, payment } = await chargedTwice();
    const ref = randomUUID();
    for (const status of ["opened", "lost"] as const) await adjust(payment, status, { ref, type: "chargeback", amount: 1_000_00 });
    await decide(payment.id, "leave");
    for (const status of ["opened", "lost"] as const) await adjust(payment, status, { ref, type: "chargeback", amount: HALF, transaction: "tx-1" });
    await decide(payment.id, "count");
    assert.deepEqual(await stateOf(order.id, payment.id), ["completed", REST, REST]);
  });
  await t.test("a second loss that is more than what is left is counted only as what is left", async () => {
    const { order, payment } = await chargedTwice(false);
    const chargeback = { ref: randomUUID(), type: "chargeback", amount: 7_000_00 } as const;
    for (const status of ["opened", "lost"] as const) await adjust(payment, status, chargeback);
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    for (const status of ["opened", "lost"] as const) await adjust(payment, status, chargeback);
    const before = await owed(payment.id, "merchant");
    await assert.rejects(decide(payment.id, "count"), /NGN 4500\.00 of this payment is left now\. Nothing was changed/);
    const [question] = await heldFor(payment.id);
    assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 0, before]);
    await decideChargedTwice(db, { actor: admin, alertId: question!.id, decision: "count", left: 4_500_00, note: "The bank took it." });
    assert.deepEqual(await stateOf(order.id, payment.id), ["refunded", 0, 0]);
    assert.deepEqual(await heldFor(payment.id), []);
  });
  await t.test("the seller is still preparing the order: the loss counts and the order goes on", async () => {
    await openShop();
    const order = await placeOrder();
    const payment = await open(order.id);
    await send(db, payment, "confirmed", randomUUID(), "tx-1");
    await advance(order.id, "accepted");
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    for (const status of ["opened", "lost"] as const) await adjust(payment, status, { ref: "case-accepted", type: "chargeback", amount: HALF });
    await decide(payment.id, "count");
    assert.equal((await getOrder(db, order.id)).status, "accepted");
    assert.equal(await owed(payment.id, "merchant"), REST);
    assert.equal(await reserved(payment.id), 0);
  });
  await t.test("all of it lost, then opened again: the loss counts, and staff hear of the rest", async () => {
    const { order, payment } = await chargedTwice();
    const ref = randomUUID();
    for (const status of ["opened", "lost", "opened"] as const) await adjust(payment, status, { ref, type: "chargeback" });
    await decide(payment.id, "count");
    assert.deepEqual(await stateOf(order.id, payment.id), ["refunded", 0, 0]);
    assert.equal((await alertsFor(payment.id)).filter((alert) => alert.alert_type === "payment_adjustment_conflict" && alert.status === "open").length, 1);
  });
});

test("a question about an extra payment that was itself charged twice does not hold the seller's payout", async () => {
  await openShop();
  const { before: order, extra } = await paidTwice("expired", "completed");
  assert.equal((await payoutFor(order.id))!.payout.status, "eligible");
  await db.execute("UPDATE payments SET provider_transaction_id = 'tx-first' WHERE id = $1", [extra.id]);
  await send(db, extra, "confirmed", randomUUID(), "tx-again");
  assert.equal((await adjust(extra, "lost", { type: "chargeback" })).outcome, "conflict");
  assert.match((await heldFor(extra.id))[0]!.message, /Neo did not change the order or the seller's payout\./);
  assert.deepEqual(await db.query("SELECT status, amount FROM payouts WHERE order_id = $1", [order.id]), [{ status: "eligible", amount: 10_000_00 }]);
});

test("a win that closes the last question returns an order that waited only for that answer", async () => {
  const { order, payment } = await chargedTwice(false);
  const [first, second] = [randomUUID(), randomUUID()];
  await adjust(payment, "opened", { ref: first, type: "chargeback", amount: 5_000_00 });
  await send(db, payment, "confirmed", randomUUID(), "tx-2");
  await decide(payment.id, "count");
  await adjust(payment, "opened", { ref: second, type: "chargeback", amount: 1_000_00 });
  assert.equal((await adjust(payment, "lost", { ref: first, type: "chargeback", amount: 5_000_00 })).outcome, "applied");
  assert.deepEqual(await stateOf(order.id, payment.id), ["disputed", 0, 5_652_17]);
  await adjust(payment, "won", { ref: second, type: "chargeback", amount: 1_000_00 });
  assert.deepEqual(await heldFor(payment.id), []);
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 5_652_17, 5_652_17]);
});

test("staff and the provider count the same partial loss at the same moment only once", async () => {
  const amount = 5_000_00;
  for (const first of ["staff", "provider"] as const) {
    const { order, payment } = await chargedTwice(false);
    const ref = randomUUID();
    await adjust(payment, "opened", { ref, type: "chargeback", amount });
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    await adjust(payment, "lost", { ref, type: "chargeback", amount });
    const [question] = await heldFor(payment.id);
    const staff = (session: AppDatabase) => decideChargedTwice(session, { actor: admin, alertId: question!.id, decision: "count", note: "Checked in the provider's dashboard." });
    // The provider now names the order's own charge, so its event counts without an answer from staff.
    const provider = (session: AppDatabase) => processPaymentAdjustmentEvent(session, { provider: payment.provider, event: { kind: "adjustment", eventId: randomUUID(), providerReference: payment.providerReference,
      providerCaseReference: ref, providerTransactionId: "tx-1", adjustmentType: "chargeback", status: "lost", amount, currency: payment.currency, occurredAt: new Date().toISOString(), rawPayload: {} } });
    // Whoever comes second may be told that the question is already closed.
    await (first === "staff" ? overlap(staff, provider) : overlap(provider, staff)).catch((error: Error) => assert.match(error.message, /already closed/));
    assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 5_652_17, 5_652_17], `${first} first`);
    assert.deepEqual(await heldFor(payment.id), []);
    assert.equal((await db.query("SELECT id FROM financial_journal_transactions WHERE transaction_type = 'payment_chargeback' AND source_id = $1", [payment.id])).length, 1);
  }
});

test("staff can decide while the chargeback is open, and its result follows that choice", async () => {
  for (const [choice, during, end, expected] of [
    ["leave", ["completed", 10_000_00, 10_000_00], "lost", ["completed", 10_000_00, 10_000_00]],
    ["count", ["disputed", 0, 10_000_00], "lost", ["refunded", 0, 0]],
    ["count", ["disputed", 0, 10_000_00], "won", ["completed", 10_000_00, 10_000_00]],
  ] as const) {
    const { order, payment } = await chargedTwice();
    const ref = randomUUID();
    await adjust(payment, "opened", { ref, type: "chargeback" });
    await decide(payment.id, choice);
    assert.deepEqual(await stateOf(order.id, payment.id), during);
    await adjust(payment, end, { ref, type: "chargeback" });
    assert.deepEqual(await heldFor(payment.id), [], "staff are not asked again");
    assert.deepEqual(await stateOf(order.id, payment.id), expected);
    assert.equal(await reserved(payment.id), 0);
  }
});

test("a chargeback that opened before the second charge never leaves the order stuck", async () => {
  for (const [end, choice, expected] of [
    [undefined, "leave", ["completed", 10_000_00, 10_000_00]],
    ["won", undefined, ["completed", 10_000_00, 10_000_00]],
    ["lost", "leave", ["completed", 10_000_00, 10_000_00]],
    ["lost", "count", ["refunded", 0, 0]],
  ] as const) {
    const { order, payment } = await chargedTwice(false);
    const ref = randomUUID();
    assert.equal((await adjust(payment, "opened", { ref, type: "chargeback" })).outcome, "observed");
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    assert.deepEqual(await stateOf(order.id, payment.id), ["disputed", 0, 10_000_00], "it was the only charge then, so the normal hold stays");
    assert.deepEqual((await heldFor(payment.id)).map((alert) => alert.message), [
      `A chargeback of NGN 11500.00 was already open on payment ${payment.id} for order ${order.orderNumber} when the provider reported a second charge. The order is disputed and the seller's payout is on hold.`]);
    if (end) await adjust(payment, end, { ref, type: "chargeback" });
    if (end === "lost") assert.match((await heldFor(payment.id))[0]!.message, /The order is disputed and the seller's payout is on hold until you choose\./);
    if (choice) await decide(payment.id, choice);
    assert.deepEqual(await heldFor(payment.id), []);
    assert.deepEqual(await stateOf(order.id, payment.id), expected);
    assert.equal(await reserved(payment.id), 0);
  }
});

test("two chargebacks on one double-charged link do not block each other", async () => {
  const { order, payment } = await chargedTwice(false);
  const [own, second] = [randomUUID(), randomUUID()];
  await adjust(payment, "opened", { ref: own, type: "chargeback" });
  await send(db, payment, "confirmed", randomUUID(), "tx-2");
  await adjust(payment, "opened", { ref: second, type: "chargeback" });
  await adjust(payment, "won", { ref: own, type: "chargeback" });
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 0, 10_000_00], "the open question about the other one does not keep the order disputed, but the payout waits for it");
  await adjust(payment, "lost", { ref: second, type: "chargeback" });
  await decide(payment.id, "leave");
  assert.deepEqual(await stateOf(order.id, payment.id), ["completed", 10_000_00, 10_000_00]);
});

test("a chargeback that names the order's own charge counts against it without asking", async () => {
  const { order, payment } = await chargedTwice();
  const named = { ref: randomUUID(), type: "chargeback" as const };
  assert.equal((await adjust(payment, "opened", { ...named, transaction: "tx-2" })).outcome, "conflict");
  assert.match((await heldFor(payment.id))[0]!.message, /This payment was charged twice, and the provider named transaction tx-2, not the order's own transaction tx-1\. Neo did not change the order/);
  await decide(payment.id, "leave");
  const own = { ref: randomUUID(), type: "chargeback" as const, transaction: "tx-1" };
  assert.equal((await adjust(payment, "opened", own)).outcome, "observed");
  assert.deepEqual(await stateOf(order.id, payment.id), ["disputed", 0, 10_000_00]);
  assert.equal((await adjust(payment, "lost", own)).outcome, "applied");
  assert.deepEqual(await stateOf(order.id, payment.id), ["refunded", 0, 0]);
  assert.deepEqual(await heldFor(payment.id), []);
});

test("a second refund when nothing is left counts nothing, and gets its own alert to close", async () => {
  const { order, payment } = await chargedTwice();
  await adjust(payment, "succeeded");
  const [first] = await heldFor(payment.id);
  await decide(payment.id, "count");
  assert.deepEqual(await stateOf(order.id, payment.id), ["refunded", 0, 0]);
  await assert.rejects(decideChargedTwice(db, { actor: admin, alertId: first!.id, decision: "leave", note: "Changed my mind." }), /already closed/);
  await adjust(payment, "succeeded");
  const [again] = await heldFor(payment.id);
  await assert.rejects(decideChargedTwice(db, { actor: admin, alertId: again!.id, decision: "count", note: "Both." }), /NGN 0\.00 of this payment is left now/);
  await assert.rejects(decideChargedTwice(db, { actor: { actorType: "user", actorId: shop.buyerId }, alertId: again!.id, decision: "leave", note: "Not staff." }), /admin access is required/);
  assert.equal((await heldFor(payment.id)).length, 1, "the question stays open");
  await decideChargedTwice(db, { actor: admin, alertId: again!.id, decision: "count", left: 0, note: "Both." });
  assert.deepEqual(await heldFor(payment.id), []);
  const conflict = (await db.queryOne<{ id: string }>("SELECT id FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_conflict' AND status = 'open' AND entity_id LIKE $1 || ':%'", [payment.id]))!;
  await decideChargedTwice(db, { actor: admin, alertId: conflict.id, decision: "close", left: 0, note: "Neo has it already." });
  assert.deepEqual(await stateOf(order.id, payment.id), ["refunded", 0, 0]);
});

test("a refund that came before the second charge is named in the alert, so staff do not refund twice", async () => {
  const { order, payment } = await chargedTwice(false);
  await adjust(payment, "succeeded", { amount: 1_500_00 });
  await send(db, payment, "confirmed", randomUUID(), "tx-2");
  assert.deepEqual((await alertsFor(payment.id)).filter((alert) => alert.alert_type === "payment_charged_twice").map((alert) => alert.message), [
    `Payment ${payment.id} for order ${order.orderNumber} was charged twice by the provider: transaction tx-1, then transaction tx-2, NGN 11500.00 each. The second charge is not in the seller's payout or in Neo's books. Do not refund anything yet: NGN 1500.00 had already gone back on this payment before Neo saw the second charge, and Neo counted it as a return of transaction tx-1. It may have been the second charge. Check both transactions with the provider. If transaction tx-2 already went back, do not refund it again; a developer must correct the order and the seller's balance. If it did not, you can refund transaction tx-2 in the provider's dashboard: Neo then asks you about that refund before it changes the order or the seller's payout. Do not use the refund form for it. Close this alert when the second charge is settled.`]);
});

test("the buyer hears about held money unless all of it already went back", async () => {
  const held = (number: string) => `We received an extra payment of NGN 11500.00 for order ${number}, which was already paid. Your order has not changed. We are holding the extra money for you and our team is checking it. Please do not pay again.`;
  const early = async (events: Parameters<typeof adjust>[1][], amount?: number, closed = false) => {
    const order = await placeOrder();
    const link = await open(order.id);
    await send(db, link, "expired");
    const paying = await open(order.id);
    await send(db, paying, "confirmed");
    if (closed) await db.execute("UPDATE orders SET status = 'cancelled' WHERE id = $1", [order.id]);
    const ref = randomUUID();
    for (const status of events) await adjust(link, status, { ref, amount, type: ["opened", "won"].includes(status) ? "chargeback" : "refund" });
    for (let time = 0; time < 2; time++) await processWhatsAppPaymentEvent(db, { provider: "mock", event: { eventId: randomUUID(), providerReference: link.providerReference, status: "confirmed", rawPayload: {} } });
    return { order, link, bodies: (await noticesFor(link.id)).map((notice) => notice.body) };
  };
  for (const events of [["pending"], ["failed"], ["opened"], ["opened", "won"]] as const) {
    const { order, link, bodies } = await early([...events]);
    assert.deepEqual(bodies, [held(order.orderNumber)], events.join());
    assert.equal(await owed(link.id, "platform", "buyer_refund_payable"), link.amount);
  }
  const { order, link, bodies } = await early(["succeeded"], 1_000_00);
  assert.equal(await owed(link.id, "platform", "buyer_refund_payable"), 10_500_00);
  assert.deepEqual(bodies.sort((a, b) => b.localeCompare(a)), [
    `We received an extra payment of NGN 11500.00 for order ${order.orderNumber}, which was already paid. Your order has not changed. NGN 1000.00 of it has already gone back, and we are holding the other NGN 10500.00 for you. Our team is checking it. Please do not pay again.`,
    `A NGN 1000.00 refund was confirmed for an extra payment on order ${order.orderNumber}. Your order has not changed. Your bank or card provider controls when it appears in your account.`]);
  assert.match((await alertsFor(link.id)).find((alert) => alert.alert_type === "duplicate_order_payment")!.message, /seller's payout\. NGN 1000\.00 of it already went back; NGN 10500\.00 is still held\. Check it with the provider/);
  const cancelled = await early(["succeeded"], 1_000_00, true);
  assert.ok(cancelled.bodies.includes(`We received another payment of NGN 11500.00 for order ${cancelled.order.orderNumber}, which was already cancelled. NGN 1000.00 of it has already gone back, and we are holding the other NGN 10500.00 for you. Our team is checking it. Please do not pay for this order again.`));
  // Two refunds that cannot both fit: only the first is counted, so the rest is still held.
  const both = await early(["succeeded", "succeeded"], 6_000_00);
  assert.equal(await owed(both.link.id, "platform", "buyer_refund_payable"), 5_500_00);
  assert.ok(both.bodies.some((body) => body.includes("NGN 6000.00 of it has already gone back, and we are holding the other NGN 5500.00")));
});

test("nothing is sent to an erased buyer, and the payer's details do not come back", async () => {
  await openShop();
  const phone = `+234805${randomInt(1e6, 9e6)}`;
  const buyer = await createUser(db, { phoneNumber: phone, roles: ["buyer"], name: "Erase Me" });
  const order = await placeOrder(buyer.id);
  const link = await open(order.id);
  await send(db, link, "failed");
  const paying = await open(order.id);
  await send(db, paying, "confirmed");
  await advance(order.id, "completed");
  await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE status IN ('pending', 'retry')");
  await db.execute("UPDATE inbox_events SET status = 'dead_letter' WHERE status IN ('pending', 'retry')");
  const queueNotice = async (message?: unknown) => (await enqueueOutboxCommand(db, { commandType: "whatsapp_send", aggregateType: "payment_adjustment_notice", aggregateId: randomUUID(), payload: { message }, idempotencyKey: randomUUID(), orderingSequence: 0, provider: "mock" })).command;
  const queuedBefore = await queueNotice({ toPhoneNumber: phone, messageType: "text", body: "Your refund was confirmed." });
  const { request } = await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: phone });
  const uploadStorage = { async put() { throw new Error("unused"); }, async get() { return undefined; }, async remove() {} } as never;
  const erase = () => reviewPrivacyRequest(db, { actor: admin, requestId: request.id, status: "completed", notes: "erase", executionEnabled: true, uploadStorage });
  await erase();
  for (const task of await privacyFulfilmentTasksForRequest(db, request.id)) {
    if (task.category === "provider_records" && task.status !== "completed") await recordPrivacyProviderFulfilmentEvidence(db, { actor: admin, taskId: task.id, outcome: "deleted", providerReference: "test", notes: "test" });
  }
  assert.equal((await erase()).status, "completed");

  // Erasure empties a message that was still waiting. The queue ends it without a retry or an alarm.
  assert.deepEqual((await getOutboxCommand(db, queuedBefore.id)).payload, {});
  const sent: unknown[] = [], failures: unknown[] = [];
  const whatsapp = { name: "mock", sendMessage(message: { toPhoneNumber: string }) { sent.push(message.toPhoneNumber); return { providerMessageId: randomUUID() }; } } as never;
  const work = () => runDurableWorkerOnce(db, { inbox: () => undefined, outbox: (claimed) => deliverWhatsAppOutboxCommand(db, claimed as never, whatsapp), afterOutboxFailure: (_command, error) => { failures.push(error); } });
  assert.equal((await work()).outbox?.id, queuedBefore.id);
  const ended = await getOutboxCommand(db, queuedBefore.id);
  assert.deepEqual([ended.status, ended.attempts, sent.length, failures.length], ["completed", 1, 0, 0]);
  // An empty message for any other reason is still a fault that staff must see.
  const broken = await queueNotice();
  await work();
  assert.deepEqual([(await getOutboxCommand(db, broken.id)).status, failures.length], ["dead_letter", 1]);

  const payload = { eventId: randomUUID(), providerReference: link.providerReference, status: "confirmed" as const, payerName: "Erase Me", rawPayload: { customer: "Erase Me" } };
  const callbacks: PaymentProvider = { ...mockPaymentProvider, parseWebhook: () => payload };
  const { event: received } = await receivePaymentCallback(db, { provider: callbacks, payload, rawBody: JSON.stringify(payload) });
  await processWhatsAppPaymentEvent(db, { provider: "mock", event: payload });
  await adjust(link, "succeeded", { amount: 1_000_00 });
  await adjust(paying, "succeeded", { amount: 1_000_00 });
  assert.equal((await getPayment(db, link.id)).status, "partially_refunded");
  assert.deepEqual((await alertsFor(link.id)).map((alert) => alert.alert_type), ["duplicate_order_payment"], "staff still see the money");
  assert.deepEqual(await noticesFor(link.id), []);
  assert.deepEqual((await noticesFor(paying.id)).map((notice) => notice.toPhoneNumber), [shop.ownerPhone], "a refund of the order's own payment tells only the seller");
  assert.deepEqual(await db.queryOne("SELECT payer_name, webhook_payload FROM payments WHERE id = $1", [link.id]), { payer_name: null, webhook_payload: null });
  const stored = await db.query<{ value: string }>(
    `SELECT payload_json AS value FROM payment_webhook_events WHERE payment_id = $1 UNION ALL SELECT payload_json FROM inbox_events WHERE id = $2
     UNION ALL SELECT after_snapshot FROM audit_logs WHERE entity_id = $1 AND after_snapshot IS NOT NULL`, [link.id, received.id]);
  assert.ok(stored.length >= 3);
  assert.ok(stored.every((row) => !row.value.includes("Erase Me")));
});

test("the WhatsApp adapter refuses an erased number, and the queue ends such a message quietly", async () => {
  // Ten to fifteen digits, like a real phone number.
  const erased = "deleted:2348-0123-abcd-4567-89ef";
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => { requests.push(await new Response(init?.body).text()); return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] }); }) as typeof fetch;
  try {
    const meta = createMetaWhatsAppProvider({ appSecret: "test", accessToken: "test", phoneNumberId: "1", graphApiBaseUrl: "https://whatsapp.invalid" });
    const message = { messageType: "text" as const, body: "Hello" };
    await assert.rejects(async () => meta.sendMessage({ toPhoneNumber: erased, ...message }), /recipient was erased; nothing was sent/);
    assert.deepEqual(requests, []);

    await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE status IN ('pending', 'retry')");
    await db.execute("UPDATE inbox_events SET status = 'dead_letter' WHERE status IN ('pending', 'retry')");
    const { command } = await enqueueOutboxCommand(db, { commandType: "whatsapp_send", aggregateType: "payment_adjustment_notice", aggregateId: randomUUID(), payload: { message: { toPhoneNumber: erased, ...message } },
      idempotencyKey: randomUUID(), orderingSequence: 0, provider: "meta" });
    const failures: unknown[] = [];
    const run = () => runDurableWorkerOnce(db, { inbox: () => undefined, outbox: (claimed) => deliverWhatsAppOutboxCommand(db, claimed as never, meta), afterOutboxFailure: (_command, error) => { failures.push(error); } });
    assert.equal((await run()).outbox?.id, command.id);
    const ended = await getOutboxCommand(db, command.id);
    assert.deepEqual([ended.status, ended.attempts, ended.errorMessage, ended.response], ["completed", 1, undefined, { reasonCode: "recipient_erased" }]);
    assert.equal((await run()).outbox, undefined, "it is not tried again");
    assert.deepEqual([failures, requests], [[], []]);
    await meta.sendMessage({ toPhoneNumber: "+234 801 234 5678", ...message });
    assert.equal(JSON.parse(requests[0]!).to, "2348012345678");
  } finally { globalThis.fetch = realFetch; }
});

test("Neo's own Paystack refund is recognised after a second charge when the event carries its id, and otherwise by polling", async () => {
  const secretKey = "test-key";
  const paystack = createPaystackPaymentProvider({ secretKey });
  const signed = (event: string, data: Record<string, unknown>) => {
    const rawBody = JSON.stringify({ event, data });
    return paystack.parseWebhook({ rawBody, signature: createHmac("sha512", secretKey).update(rawBody).digest("hex") });
  };
  for (const shape of ["id beside another reference", "published example, no id"] as const) {
    const { order, payment } = await chargedTwice();
    await db.execute("UPDATE payments SET provider = 'paystack' WHERE id = $1", [payment.id]);
    await db.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [order.id]);
    const refundId = randomInt(1e6, 9e8);
    // Paystack answers a refund request with an id and no refund_reference.
    const sending: PaymentProvider = { ...mockPaymentProvider, name: "paystack", createRefund: () => ({ providerReference: String(refundId), status: "pending", rawPayload: {} }) };
    const queued = await queuePaymentRefund(db, { actor: admin, paymentId: payment.id, provider: sending, reason: "Buyer returned the kettle", refundsEnabled: true });
    await deliverPaymentRefundCommand(db, queued.command, sending, true);
    const receive = async (event: string, refundReference: string | null, id?: number) => {
      const parsed = signed(event, { status: event.split(".")[1], transaction_reference: payment.providerReference, refund_reference: refundReference, amount: String(payment.amount), currency: "NGN", ...(id && { id }) });
      assert.equal(parsed.kind, "adjustment");
      return (await processPaymentAdjustmentEvent(db, { provider: "paystack", event: parsed as Extract<typeof parsed, { kind: "adjustment" }> })).outcome;
    };
    const hasId = shape === "id beside another reference";
    await (hasId ? receive("refund.pending", `TRF_${refundId}_own`, refundId) : receive("refund.pending", null));
    const attempt = () => getPaymentAdjustmentAttempt(db, queued.attempt.id);
    assert.equal((await attempt()).providerReference, String(refundId), "the id that polling needs is kept");
    assert.equal(await receive("refund.processed", `TRF_${refundId}`, hasId ? refundId + 1 : undefined), "conflict", "a refund with another id is not Neo's");
    assert.equal((await attempt()).status, "reconciling");
    if (hasId) assert.equal(await receive("refund.processed", `TRF_${refundId}_own`, refundId), "applied");
    else {
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () => Response.json({ status: true, data: { id: refundId, refund_reference: `TRF_${refundId}`, status: "processed", amount: payment.amount, currency: "NGN" } })) as typeof fetch;
      try { await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider: paystack, note: "No answer yet." }); }
      finally { globalThis.fetch = realFetch; }
    }
    assert.equal((await attempt()).status, "succeeded");
    assert.equal((await getOrder(db, order.id)).status, "refunded");
    await decide(payment.id, "leave");
    assert.equal(await owed(payment.id, "merchant"), 0, "the refund is counted once");
  }
  const pending = (reference: string) => signed("refund.pending", { status: "pending", transaction_reference: reference, refund_reference: null, amount: "10000", currency: "NGN" }).eventId;
  assert.notEqual(pending("one"), pending("two"), "refunds without a reference are not taken for each other");
  const dispute = signed("charge.dispute.create", { id: 358950, refund_amount: 5800, currency: "NGN", transaction: { id: 896467688, reference: "v3mjfgbnc19v97x", amount: 5800, currency: "NGN" } });
  assert.equal((dispute as { providerTransactionId?: string }).providerTransactionId, "896467688");
});

test("once the provider also confirms the payment that staff confirmed by hand, the other one is an ordinary extra payment", async () => {
  const order = await placeOrder();
  const late = await open(order.id);
  await send(db, late, "failed");
  const byHand = await open(order.id);
  await reconcilePaymentManually(db, { actor: admin, decision: "confirm", paymentId: byHand.id, reason: "Receipt shows the transfer." });
  const confirm = (payment: PaymentRecord) => processWhatsAppPaymentEvent(db, { provider: "mock", event: { eventId: randomUUID(), providerReference: payment.providerReference, status: "confirmed", rawPayload: {} } });
  await confirm(late);
  assert.deepEqual(await noticesFor(late.id), []);
  await delay(5);
  await confirm(byHand);
  await confirm(byHand);
  assert.deepEqual((await alertsFor(late.id)).map((alert) => [alert.alert_type, alert.status]).sort(), [["duplicate_order_payment", "open"], ["payment_confirmed_by_hand_check", "resolved"]]);
  assert.deepEqual((await noticesFor(late.id)).map((notice) => notice.body), [
    `We received an extra payment of NGN 11500.00 for order ${order.orderNumber}, which was already paid. Your order has not changed. We are holding the extra money for you and our team is checking it. Please do not pay again.`]);
  assert.equal(await owed(late.id, "platform", "buyer_refund_payable"), late.amount);
});

test("a partly refunded order is not counted as a purchase because of an extra payment", async () => {
  const buyer = await createUser(db, { phoneNumber: `+234806${randomInt(1e6, 9e6)}`, roles: ["buyer"] });
  const { before, paying } = await paidTwice("expired", "completed", buyer.id);
  const cartId = randomUUID();
  const now = new Date().toISOString();
  await db.execute("INSERT INTO carts (id, buyer_id, merchant_id, status, source_channel, created_at, updated_at) VALUES ($1, $2, $4, 'converted', 'whatsapp', $3, $3)", [cartId, buyer.id, now, shop.merchantId]);
  await db.execute("UPDATE orders SET cart_id = $1 WHERE id = $2", [cartId, before.id]);
  await db.execute("INSERT INTO commerce_retention_events (id, event_type, event_version, source_type, source_id, idempotency_key, cart_id, properties_json, occurred_at, created_at) VALUES ($1, 'reorder_cart_created', 1, 'test', $1, $1, $2, '{}', $3, $3)", [randomUUID(), cartId, now]);
  const receiptId = randomUUID();
  await db.execute(
    `INSERT INTO conversation_action_receipts (id, idempotency_key, actor_user_id, action_type, subject_type, subject_id, payload_hash, authority_json, status, created_at, updated_at)
     SELECT $1, $1, owner_user_id, 'seller_customer_follow_up', 'user', $2, 'test', '{}', 'completed', $3, $3 FROM merchants WHERE id = $4`, [receiptId, buyer.id, now, shop.merchantId]);
  const suggestion = { product: { id: "other", category: "home" }, variant: { id: "other" }, merchantId: "other" } as unknown as CatalogueSearchResult;
  const counted = async () => {
    const [ranked] = await rankPersonalisedDiscovery(db, { buyerId: buyer.id, currentExplicitQuery: "kettle", currentResults: [suggestion], enabled: true });
    return [ranked!.evidence.includes("fulfilled_purchase_history"), (await retentionMetrics(db)).reorderFunnel.qualifiedPurchases];
  };
  const [history, purchases] = await counted();
  assert.equal(history, true);
  await adjust(paying, "succeeded", { amount: 1_000_00 });
  assert.deepEqual(await counted(), [false, Number(purchases) - 1]);
  await assert.rejects(recordExactFollowUpConversion(db, { actionReceiptId: receiptId, orderId: before.id }), /requires the exact durable/);
});

const paystack = createPaystackPaymentProvider({ secretKey: "test-key" });
const HALF = 5_000_00;
/** Runs `action` while the provider's API gives this answer. */
async function answering<T>(answer: unknown, action: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => Response.json(!String(url).includes("/balance") ? answer
    : String(url).includes("paystack") ? { status: true, data: [{ currency: "NGN", balance: 1e12 }] } : { status: "success", data: { available_balance: 1e10, currency: "NGN" } })) as typeof fetch;
  try { return await action(); } finally { globalThis.fetch = realFetch; }
}
/** A completed order with a refund that Neo sent through the real adapter. The seller pays all of a part. */
async function neoRefund(name: "paystack" | "flutterwave", { amount = HALF, twice = false, atOnce = false } = {}) {
  const { order, payment: { id: paymentId } } = await chargedTwice(twice);
  await db.execute("UPDATE payments SET provider = $1 WHERE id = $2", [name, paymentId]);
  const payment = await getPayment(db, paymentId);
  await db.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [order.id]);
  const provider = name === "paystack" ? paystack : flutterwave;
  const id = randomInt(1e6, 9e8);
  const answer = (status: string) => name === "paystack" ? { status: true, data: { id, status, amount, currency: "NGN" } } : { status: "success", data: { id, status: status === "processed" ? "succeeded" : status, amount: amount / 100, currency: "NGN" } };
  const queued = await answering(answer(atOnce ? "processed" : "pending"), async () => {
    const result = await queuePaymentRefund(db, { actor: admin, paymentId: payment.id, provider, reason: "Buyer returned the kettle", refundsEnabled: true, notificationProvider: "mock",
      ...(amount < payment.amount && { amount, owners: { merchant: amount, creator: 0, courier: 0, neo: 0 } }) });
    await deliverPaymentRefundCommand(db, result.command, provider, true);
    return result;
  });
  return {
    order, payment, id, left: amount < payment.amount ? 10_000_00 - amount : 0,
    attempt: () => getPaymentAdjustmentAttempt(db, queued.attempt.id),
    poll: () => answering(answer("processed"), () => pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider, note: "No answer yet." })),
    /** A signed event. Without `ref` or `id` the provider sent none. */
    event: async (status: string, { ref, id: refundId }: { ref?: string; id?: number | string } = {}) => {
      const rawBody = JSON.stringify(name === "paystack"
        ? { event: `refund.${status}`, data: { status, transaction_reference: payment.providerReference, refund_reference: ref ?? null, ...(refundId && { id: refundId }), amount: String(amount), currency: "NGN" } }
        : { event: "refund.completed", id: randomUUID(), data: { status, tx_ref: payment.providerReference, refund_id: refundId, amount: amount / 100, currency: "NGN" } });
      const parsed = provider.parseWebhook(name === "paystack" ? { rawBody, signature: createHmac("sha512", "test-key").update(rawBody).digest("hex") } : { rawBody, signature: createHmac("sha256", "test-hash").update(rawBody).digest("base64") });
      assert.equal(parsed.kind, "adjustment");
      return (await processPaymentAdjustmentEvent(db, { provider: name, event: parsed as Extract<typeof parsed, { kind: "adjustment" }>, notificationProvider: "mock" })).outcome;
    },
  };
}
type NeoRefund = Awaited<ReturnType<typeof neoRefund>>;

test("a refund that Neo already counted is not taken from the seller again", async () => {
  const ways: [string, "paystack" | "flutterwave", boolean, (refund: NeoRefund) => Promise<unknown>, string][] = [
    ["poll, then event", "paystack", false, async ({ poll, event, id }) => { await poll(); return await event("processed", { ref: `TRF_${id}`, id }); }, "observed"],
    ["poll, then event with only the id", "paystack", false, async ({ poll, event, id }) => { await poll(); return await event("processed", { id }); }, "observed"],
    ["event, then poll", "paystack", false, async ({ poll, event, id }) => { const outcome = await event("processed", { ref: `TRF_${id}`, id }); await poll(); return outcome; }, "applied"],
    ["done at once, then event", "paystack", true, async ({ event, id }) => event("processed", { ref: `TRF_${id}`, id }), "observed"],
    ["done at once, then event without the id", "paystack", true, async ({ event, id }) => event("processed", { ref: `TRF_${id}` }), "observed"],
    ["poll, then event", "flutterwave", false, async ({ poll, event, id }) => { await poll(); return await event("completed", { id }); }, "observed"],
    ["event with another reference, then poll", "flutterwave", false, async ({ poll, event, id }) => { const outcome = await event("completed", { id: `x${id}` }); await poll(); return outcome; }, "applied"],
  ];
  for (const twice of [false, true]) for (const amount of [HALF, 11_500_00]) for (const [name, provider, atOnce, run, outcome] of ways) {
    const label = `${provider}: ${name}, charged ${twice ? "twice" : "once"}, ${amount / 100}`;
    const refund = await neoRefund(provider, { amount, twice, atOnce });
    // On a link that was charged twice, an event that names nothing Neo knows is a question for staff.
    const isUnknown = twice && (name.includes("without the id") || name.includes("another reference"));
    assert.equal(await run(refund), isUnknown ? "conflict" : outcome, label);
    assert.equal((await heldFor(refund.payment.id)).length, isUnknown ? 1 : 0, label);
    assert.equal(await owed(refund.payment.id, "merchant"), refund.left, label);
    assert.equal((await noticesFor(refund.payment.id)).length, 2, `${label}: the buyer and the seller are told once`);
    assert.equal((await refund.attempt()).status, "succeeded", label);
    assert.deepEqual((await alertsFor(refund.payment.id)).filter((alert) => alert.alert_type === "payment_adjustment_conflict"), [], label);
    if (!isUnknown && name.includes("another reference")) {
      assert.equal(await refund.event("completed", { id: `x${refund.id}` }), "observed", `${label}: the same event sent again after the poll`);
      assert.equal(await owed(refund.payment.id, "merchant"), refund.left, label);
    }
    if (isUnknown) {
      assert.match((await heldFor(refund.payment.id))[0]!.message, name.includes("poll") ? /waits for the answer\. Poll it first/ : /Neo also sent its own refund of NGN [\d.]+ on this payment and already counted it\. If this is the same refund, choose "The provider took nothing more"\./);
      await decide(refund.payment.id, "close");
      assert.equal(await owed(refund.payment.id, "merchant"), refund.left, label);
    }
  }
});

test("another refund of the same payment still counts, whichever event comes first", async () => {
  const counted = async (refund: NeoRefund) => (await db.query("SELECT id FROM payment_adjustment_evidence WHERE payment_id = $1 AND outcome = 'applied' AND provider_status = 'succeeded'", [refund.payment.id])).length;
  for (const [provider, shape] of [
    ["paystack", ["ref", "id"]], ["paystack", ["ref"]], ["flutterwave", ["id"]],
  ] as const) for (const isPolled of [true, false]) for (const ownFirst of [true, false]) {
    const refund = await neoRefund(provider);
    const naming = (id: number) => ({ ...(shape.includes("ref" as never) && { ref: `TRF_${id}` }), ...(shape.includes("id" as never) && { id }) });
    const own = naming(refund.id), other = naming(refund.id + 1);
    if (isPolled) await refund.poll();
    for (const event of ownFirst ? [own, other] : [other, own]) await refund.event(provider === "paystack" ? "processed" : "completed", event);
    if (!isPolled) await refund.poll();
    const label = `${provider}, event has ${shape.join(" and ")}, polled first: ${isPolled}, Neo's own first: ${ownFirst}`;
    assert.equal(await counted(refund), 2, label);
    assert.equal((await refund.attempt()).status, "succeeded", label);
    assert.equal(await owed(refund.payment.id, "platform", "psp_clearing"), -(11_500_00 - 2 * HALF), label);
  }
});

test("a refund that staff count on a link charged twice is taken, also when it equals one that Neo already counted", async () => {
  for (const [provider, atOnce, naming] of [
    ["paystack", true, (id: number) => ({ ref: `TRF_${id}`, id })], ["paystack", false, (id: number) => ({ ref: `TRF_${id}`, id })],
    ["paystack", false, (id: number) => ({ ref: `TRF_${id}` })], ["flutterwave", false, (id: number) => ({ id })],
  ] as const) {
    const refund = await neoRefund(provider, { twice: true, atOnce });
    if (!atOnce) await refund.poll();
    const label = `${provider}, at once: ${atOnce}, ${Object.keys(naming(1)).join(" and ")}`;
    const done = provider === "paystack" ? "processed" : "completed";
    assert.equal(await refund.event(done, naming(refund.id + 1)), "conflict", label);
    assert.equal(await owed(refund.payment.id, "merchant"), refund.left, `${label}: nothing is taken before they answer`);
    await decide(refund.payment.id, "count");
    assert.equal(await owed(refund.payment.id, "platform", "psp_clearing"), -(11_500_00 - 2 * HALF), `${label}: both refunds are taken`);
    const left = await owed(refund.payment.id, "merchant");
    assert.ok(left < refund.left, label);
    await refund.event(done, naming(refund.id));
    if ((await heldFor(refund.payment.id)).length) await decide(refund.payment.id, "leave");
    assert.equal(await owed(refund.payment.id, "merchant"), left, `${label}: Neo's own event takes nothing more`);
    assert.deepEqual(await heldFor(refund.payment.id), [], label);
  }
});

test("a chargeback is not taken for the refund that Neo is waiting for", async () => {
  const refund = await neoRefund("paystack");
  assert.equal((await adjust(refund.payment, "opened", { type: "chargeback", amount: HALF })).outcome, "observed");
  assert.equal((await adjust(refund.payment, "lost", { type: "chargeback", amount: HALF })).outcome, "applied");
  assert.equal((await refund.attempt()).status, "reconciling");
  assert.equal(await refund.event("processed", { ref: `TRF_${refund.id}`, id: refund.id }), "applied");
  assert.equal(await owed(refund.payment.id, "platform", "psp_clearing"), -(11_500_00 - 2 * HALF));
});

test("a refund that fails or waits first keeps the split that staff chose", async () => {
  for (const [name, provider, run] of [
    ["Paystack failed, then processed", "paystack", async ({ event, id }) => { await event("needs-attention", { ref: `TRF_${id}` }); await event("processed", { ref: `TRF_${id}` }); }],
    ["Flutterwave failed, then completed", "flutterwave", async ({ event, id }) => { await event("failed", { id: `x${id}` }); await event("completed", { id: `x${id}` }); }],
    ["pending, polled, then processed", "paystack", async ({ event, poll, id }) => { await event("pending", { ref: `TRF_${id}` }); await poll(); await event("processed", { ref: `TRF_${id}` }); }],
  ] as [string, "paystack" | "flutterwave", (refund: NeoRefund) => Promise<void>][]) {
    const refund = await neoRefund(provider);
    await run(refund);
    const attempt = await refund.attempt();
    assert.deepEqual([attempt.status, attempt.providerReference], ["succeeded", String(refund.id)], name);
    assert.notEqual(attempt.providerCaseReference, attempt.providerReference, "the event's reference is kept beside the one for polling");
    assert.equal(await owed(refund.payment.id, "merchant"), 5_000_00, name);
    assert.deepEqual([await owed(refund.payment.id, "platform", "courier_payable"), await owed(refund.payment.id, "platform", "neo_service_revenue")], [1_000_00, 500_00], name);
    await refund.poll();
    assert.equal(await owed(refund.payment.id, "merchant"), 5_000_00, `${name}: a later poll changes nothing`);
  }
});

test("a chargeback whose events arrive in the wrong order leaves no order stuck", async () => {
  for (const [events, choice, expected] of [
    [["second", "lost", "opened"], "count", ["refunded", 0, 0]],
    [["second", "lost", "opened"], "leave", ["completed", 10_000_00, 10_000_00]],
    [["second", "won", "opened"], undefined, ["completed", 10_000_00, 10_000_00]],
    [["won", "opened", "second"], undefined, ["completed", 10_000_00, 10_000_00]],
    [["won", "second", "opened"], undefined, ["completed", 10_000_00, 10_000_00]],
    [["won", "opened"], undefined, ["completed", 10_000_00, 10_000_00]],
  ] as const) {
    const { order, payment } = await chargedTwice(false);
    const ref = randomUUID();
    for (const event of events) event === "second" ? await send(db, payment, "confirmed", randomUUID(), "tx-2") : await adjust(payment, event, { ref, type: "chargeback" });
    if (choice) {
      assert.match((await heldFor(payment.id))[0]!.message, /^The provider reported a lost chargeback/, "the question is still about the result");
      await decide(payment.id, choice);
    }
    assert.deepEqual(await heldFor(payment.id), [], events.join());
    assert.deepEqual(await stateOf(order.id, payment.id), expected, events.join());
    assert.equal(await reserved(payment.id), 0);
  }
  // A case that opens again after its result is not taken for a late event. It holds the order until it ends again.
  const { order, payment } = await chargedTwice(false);
  const again = { ref: randomUUID(), type: "chargeback" as const };
  await adjust(payment, "opened", again);
  await adjust(payment, "won", again);
  assert.equal((await adjust(payment, "opened", again)).outcome, "observed");
  assert.deepEqual((await stateOf(order.id, payment.id))[0], "disputed");
  assert.equal((await alertsFor(payment.id)).filter((alert) => alert.alert_type === "provider_chargeback_reopened").length, 1);
});

test("one chargeback has one question, and a third charge does not ask again", async () => {
  for (const [choice, isAnsweredFirst, expected] of [
    ["leave", false, ["completed", 10_000_00, 10_000_00]], ["count", false, ["refunded", 0, 0]],
    ["leave", true, ["completed", 10_000_00, 10_000_00]], ["count", true, ["refunded", 0, 0]],
  ] as const) {
    const { order, payment } = await chargedTwice(false);
    const ref = randomUUID();
    await adjust(payment, "opened", { ref, type: "chargeback" });
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    const [asked] = await heldFor(payment.id);
    if (isAnsweredFirst) await decide(payment.id, choice);
    await send(db, payment, "confirmed", randomUUID(), "tx-3");
    await adjust(payment, "lost", { ref, type: "chargeback" });
    await send(db, payment, "confirmed", randomUUID(), "tx-2");
    await send(db, payment, "confirmed", randomUUID(), "tx-4");
    if (!isAnsweredFirst) {
      const open = await heldFor(payment.id);
      assert.equal(open.length, 1, "one question");
      assert.match(open[0]!.message, /^The provider reported a lost chargeback/, "it is about the result");
      await assert.rejects(decideChargedTwice(db, { actor: admin, alertId: asked!.id, decision: choice, note: "From an old page." }), /already closed/);
      assert.equal(await owed(payment.id, "merchant"), 10_000_00, "an answer to the old question changes nothing");
      await decide(payment.id, choice);
    }
    assert.deepEqual(await heldFor(payment.id), []);
    assert.deepEqual(await stateOf(order.id, payment.id), expected);
  }
});

test("staff are asked again when the provider names the other charge than they chose", async () => {
  for (const [first, transaction, text, second, expected] of [
    ["leave", "tx-1", "the provider named the order's own transaction tx-1. Staff chose \"Leave the order as it is\" for it before. Neo did not change the order. The seller's payout waits until you choose, unless it was already sent.", "count", ["refunded", 0, 0]],
    ["count", "tx-2", "the provider named transaction tx-2, not the order's own transaction tx-1. Staff chose \"Count it against the order\" for it before. The order is disputed and the seller's payout is on hold until you choose.", "leave", ["completed", 10_000_00, 10_000_00]],
  ] as const) {
    const { order, payment } = await chargedTwice();
    const ref = randomUUID();
    await adjust(payment, "opened", { ref, type: "chargeback" });
    await decide(payment.id, first);
    assert.equal((await adjust(payment, "lost", { ref, type: "chargeback", transaction })).outcome, "conflict");
    assert.equal(await owed(payment.id, "merchant"), 10_000_00, "nothing is taken before they answer");
    assert.ok((await heldFor(payment.id))[0]!.message.includes(text));
    await decide(payment.id, second);
    assert.deepEqual(await stateOf(order.id, payment.id), expected);
    assert.equal(await reserved(payment.id), 0);
    await adjust(payment, "lost", { ref, type: "chargeback" });
    assert.deepEqual(await heldFor(payment.id), []);
    assert.deepEqual(await stateOf(order.id, payment.id), expected, "the last answer is the one that counts");
  }
});

/** A queued payment that the provider made, but whose answer never arrived. `sent` false: no worker took the command yet. */
async function queuedAnswerLost({ orderId = "", sent = true, provider = paystack as PaymentProvider } = {}) {
  const order = orderId ? await getOrder(db, orderId) : await placeOrder();
  const payment = await queuePaymentInitialization(db, { orderId: order.id, provider, actor: system, traceId: randomUUID() });
  const command = await commandFor(payment.id);
  if (sent) await db.execute("UPDATE outbox_commands SET attempts = 1, status = 'dead_letter' WHERE id = $1", [command.id]);
  return { order, payment, command, reference: command.idempotencyKey };
}
/** A signed Paystack event about that reference. */
function paystackSends(order: { id: string; orderNumber: string; total: number }, reference: string, { session = db, transaction = randomInt(1e9, 2e9), amount = order.total, failed = false } = {}) {
  const rawBody = JSON.stringify({ event: failed ? "charge.failed" : "charge.success", data: { id: transaction, reference, status: failed ? "failed" : "success", amount, currency: "NGN", fees: 100, customer: { first_name: "Late", last_name: "Payer" }, metadata: { orderId: order.id, orderNumber: order.orderNumber } } });
  return processPaymentWebhook(session, { provider: paystack, payload: { rawBody, signature: createHmac("sha512", "test-key").update(rawBody).digest("hex") } });
}

test("a queued payment whose answer was lost pays its order once when the provider confirms it", async () => {
  for (let round = 0; round < 5; round++) {
    const { order, payment, reference } = await queuedAnswerLost();
    const transaction = randomInt(1e9, 2e9);
    const results = await Promise.all([db, peer].map((session) => paystackSends(order, reference, { session, transaction })));
    assert.deepEqual(results.map((result) => result.duplicate).sort(), [false, true], "the same event at the same moment counts once");
    assert.deepEqual([(await getOrder(db, order.id)).status, (await getOrder(db, order.id)).paymentId], ["paid", payment.id]);
    assert.deepEqual(await paymentsOf(order.id), [{ id: payment.id, status: "confirmed" }]);
  }
});

test("the provider's normal answer and its success at the same moment keep one payment", async () => {
  const { order, payment, command, reference } = await queuedAnswerLost();
  const provider: PaymentProvider = { ...paystack, initiatePayment: async () => {
    await paystackSends(order, reference, { session: peer });
    return { providerReference: reference, method: "payment_link", status: "pending", checkoutUrl: "https://checkout.invalid/late" };
  } };
  await deliverPaymentInitializationCommand(db, command, provider);
  assert.equal((await getOrder(db, order.id)).status, "paid");
  assert.deepEqual(await paymentsOf(order.id), [{ id: payment.id, status: "confirmed" }]);
});

test("a success is refused unless a worker attempted exactly that payment", async () => {
  const lost = await queuedAnswerLost();
  const waiting = await queuedAnswerLost({ sent: false });
  const elsewhere = await queuedAnswerLost({ provider: flutterwave });
  const direct = await placeOrder();
  for (const [attempt, reason] of [
    [() => paystackSends(waiting.order, waiting.reference), /Payment not found/],
    [() => paystackSends(elsewhere.order, elsewhere.reference), /Payment not found/],
    [() => paystackSends(direct, `${direct.orderNumber}-P1`), /Payment not found/],
    [() => paystackSends(lost.order, lost.reference, { failed: true }), /Payment not found/],
    [() => paystackSends(direct, lost.reference), /Payment order id mismatch/],
    [() => paystackSends(lost.order, lost.reference, { amount: lost.order.total - 1 }), /Payment amount mismatch/],
  ] as const) await assert.rejects(attempt(), reason);
  for (const { order, payment } of [lost, waiting, elsewhere]) assert.deepEqual([await getPayment(db, payment.id), (await getOrder(db, order.id)).status], [payment, "payment_pending"]);
  assert.deepEqual(await paymentsOf(direct.id), []);
});

test("a late lost payment of a paid order is held, and payouts keep the order's own payment", async () => {
  await openShop();
  const { order, payment: extra, reference } = await queuedAnswerLost();
  await reconcilePaymentManually(db, { actor: admin, decision: "fail", paymentId: extra.id, reason: "Closed" });
  const paying = await open(order.id);
  await send(db, paying, "confirmed");
  await advance(order.id, "completed");
  const before = (await payoutFor(order.id))!.payout.amount;
  await paystackSends(order, reference);
  assert.deepEqual([(await paymentForOrder(db, order.id))!.id, (await getOrder(db, order.id)).paymentId, (await payoutFor(order.id))!.payout.amount], [paying.id, paying.id, before]);
  assert.deepEqual((await alertsFor(extra.id)).map((alert) => alert.alert_type), ["duplicate_order_payment"]);
});

test("a late lost payment does not bring back the name of an erased buyer", async () => {
  await openShop();
  const { order, payment, reference } = await queuedAnswerLost();
  await db.execute("UPDATE users SET phone_number = $1 WHERE id = $2", [`deleted:${randomUUID()}`, order.buyerId]);
  const rawBody = JSON.stringify({ event: "charge.success", data: { id: randomInt(1e9, 2e9), reference, status: "success", amount: order.total, currency: "NGN", customer: { first_name: "Late", last_name: "Payer" }, metadata: { orderId: order.id, orderNumber: order.orderNumber } } });
  const { event } = await receivePaymentCallback(db, { provider: paystack, payload: { rawBody, signature: createHmac("sha512", "test-key").update(rawBody).digest("hex") }, rawBody });
  await paystackSends(order, reference);
  const stored = await db.query("SELECT payer_name AS a, webhook_payload AS b FROM payments WHERE id = $1 UNION ALL SELECT payload_json, NULL FROM payment_webhook_events WHERE payment_id = $1 UNION ALL SELECT payload_json, NULL FROM inbox_events WHERE id = $2 UNION ALL SELECT after_snapshot, NULL FROM audit_logs WHERE entity_id = $1", [payment.id, event.id]);
  assert.ok(stored.length >= 4);
  assert.doesNotMatch(JSON.stringify(stored), /Late|Payer/);
  assert.equal((await getPayment(db, payment.id)).status, "confirmed");
});

test("a queued request does not reach the provider when the order is already paid or cancelled", async () => {
  for (const status of ["paid", "cancelled"] as const) {
    const { order, payment } = await queuedAnswerLost();
    await reconcilePaymentManually(db, { actor: admin, decision: "fail", paymentId: payment.id, reason: "Closed" });
    const second = await queue(db, order.id);
    await transitionOrderStatus(db, order.id, status, system);
    let asked = 0;
    const provider: PaymentProvider = { ...mockPaymentProvider, initiatePayment: () => { asked += 1; throw new Error("unused"); } };
    await assert.rejects(deliverPaymentInitializationCommand(db, await commandFor(second.id), provider), new RegExp(`Cannot initiate payment for order in ${status} status`));
    assert.equal(asked, 0);
  }
});

/** Runs the worker until nothing is due, so prepare one order at a time. Counts what this order asks of the payment provider and the courier. */
async function quoteFor(order: { id: string; buyerId: string }) {
  const { id: addressId } = await createAddress(db, { userId: order.buyerId, recipientName: "Ada", phoneNumber: shop.buyerPhone, line1: "4 Street", city: "Yaba", state: "Lagos" });
  const { id } = await queueShipmentQuote(db, { orderId: order.id, pickupAddressId: addressId, deliveryAddressId: addressId, actor: system, provider: mockLogisticsProvider, idempotencyKey: randomUUID(), traceId: randomUUID() });
  let payments = 0, couriers = 0;
  const provider: PaymentProvider = { ...mockPaymentProvider, initiatePayment: () => { payments += 1; throw new Error("unused"); } };
  const logistics = { ...mockLogisticsProvider, quoteShipment: (request: Parameters<typeof mockLogisticsProvider.quoteShipment>[0]) => { couriers += 1; return mockLogisticsProvider.quoteShipment(request); } };
  // Far enough ahead that nothing of this order still waits for its next try.
  const now = new Date(Date.now() + 3_600_000).toISOString();
  for (let claimed = true; claimed;) {
    claimed = Boolean((await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: async (command) => {
      if (command.aggregateId !== order.id) return {};
      return command.commandType === "logistics_quote" ? await deliverShipmentQuoteCommand(db, command as never, logistics)
        : await deliverPaymentInitializationCommand(db, command as never, { ...provider, name: command.provider as "mock" });
    } }, { now })).outbox);
  }
  const { status, errorMessage } = await getOutboxCommand(db, id);
  return { status, errorMessage, payments, couriers };
}
const requestsOf = async (orderId: string) => (await db.query<{ status: string }>("SELECT status FROM outbox_commands WHERE command_type = 'payment_initialize' AND aggregate_id = $1 ORDER BY ordering_sequence", [orderId])).map((row) => row.status);
const closePayment = (payment: PaymentRecord) => reconcilePaymentManually(db, { actor: admin, decision: "fail", paymentId: payment.id, reason: "Closed" });

test("a courier quote for a paid order does not wait for its old payment requests, and nothing is asked of the payment provider", async () => {
  const lateSuccess = async (second: boolean) => {
    const { order, payment, reference } = await queuedAnswerLost();
    if (second) { await closePayment(payment); await queue(db, order.id); }
    await paystackSends(order, reference);
    return order;
  };
  const uncertain = async () => {
    const { order, payment } = await queuedAnswerLost();
    await closePayment(payment);
    await send(db, await open(order.id), "confirmed");
    return order;
  };
  const skipped = async () => {
    const order = await placeOrder();
    const old = await open(order.id);
    await closePayment(old);
    await queue(db, order.id);
    await send(db, old, "confirmed");
    return order;
  };
  // A request with a lost answer stays visible for staff, also when the order is paid, and so does a request that waits behind it.
  for (const [name, prepare, requests] of [["found", () => lateSuccess(false), ["dead_letter"]], ["waiting", () => lateSuccess(true), ["dead_letter", "pending"]], ["uncertain", uncertain, ["dead_letter"]], ["skipped", skipped, ["dead_letter"]]] as const) {
    const order = await prepare();
    assert.equal((await getOrder(db, order.id)).status, "paid", name);
    assert.deepEqual(await quoteFor(order), { status: "completed", errorMessage: undefined, payments: 0, couriers: 1 }, name);
    assert.deepEqual(await requestsOf(order.id), requests, name);
  }
});

test("a cancelled order gets no courier quote and no payment link, and its lost payment stays visible", async () => {
  for (const sent of [true, false]) {
    const { order } = await queuedAnswerLost({ sent });
    await transitionOrderStatus(db, order.id, "cancelled", system);
    assert.deepEqual(await quoteFor(order), { status: "dead_letter", errorMessage: "Cannot create shipment for order in cancelled status.", payments: 0, couriers: 0 });
    assert.deepEqual(await requestsOf(order.id), ["dead_letter"]);
    assert.equal((await quoteFor(order)).status, "pending", "quotes still wait for each other");
  }
});

test("a new payment request still waits for one whose answer is unknown", async () => {
  const { order, payment } = await queuedAnswerLost();
  await closePayment(payment);
  await queue(db, order.id);
  assert.deepEqual(await quoteFor(order), { status: "dead_letter", errorMessage: "Cannot create shipment for order in payment_pending status.", payments: 0, couriers: 0 });
  assert.deepEqual(await requestsOf(order.id), ["dead_letter", "pending"]);
});

test("Flutterwave gets our key with other characters, and a success counts only for exactly the queued payment it was asked for", async () => {
  const lost = await queuedAnswerLost({ provider: flutterwave });
  const waiting = await queuedAnswerLost({ provider: flutterwave, sent: false });
  const elsewhere = await queuedAnswerLost();
  const sentAs = (reference: string) => reference.replaceAll(":", "-");
  const success = (payment: PaymentRecord, providerReference: string, status: "failed" | "successful" = "successful") => flutterwaveSends({ ...payment, providerReference }, randomInt(1e9, 2e9), status);
  const [, orderId, paymentId] = lost.reference.split(":");
  for (const [attempt, reason] of [
    [() => success(waiting.payment, sentAs(waiting.reference)), /Payment not found/],
    [() => success(elsewhere.payment, sentAs(elsewhere.reference)), /Payment not found/],
    [() => success(lost.payment, lost.reference), /Payment not found/],
    [() => success(lost.payment, `payment_initialize-${paymentId}-${orderId}`), /Payment not found/],
    [() => success(lost.payment, `${sentAs(lost.reference)}-1`), /Payment not found/],
    [() => success(lost.payment, sentAs(lost.reference), "failed"), /Payment not found/],
    [() => success({ ...lost.payment, amount: lost.payment.amount - 100 }, sentAs(lost.reference)), /needs the exact amount and currency/],
  ] as const) await assert.rejects(attempt(), reason);
  for (const { payment } of [lost, waiting, elsewhere]) assert.deepEqual(await getPayment(db, payment.id), payment);
  const transaction = randomInt(1e9, 2e9);
  const twice = await Promise.all([db, peer].map((session) => processPaymentWebhook(session, { provider: flutterwave, payload: flutterwaveCharge({ ...lost.payment, providerReference: sentAs(lost.reference) }, transaction, "successful") })));
  assert.deepEqual(twice.map((result) => result.duplicate).sort(), [false, true]);
  assert.deepEqual([(await getOrder(db, lost.order.id)).status, await paymentsOf(lost.order.id)], ["paid", [{ id: lost.payment.id, status: "confirmed" }]]);

  const order = await placeOrder();
  const queued = await queuePaymentInitialization(db, { orderId: order.id, provider: flutterwave, callbackUrl: "https://neo.invalid/paid", actor: system, traceId: randomUUID() });
  const command = await commandFor(queued.id);
  await answering({ status: "success", data: { link: "https://checkout.invalid/x" } }, () => deliverPaymentInitializationCommand(db, command, flutterwave));
  const saved = await getPayment(db, queued.id);
  assert.equal(saved.providerReference, sentAs(command.idempotencyKey));
  await flutterwaveSends(saved, randomInt(1e9, 2e9), "successful");
  assert.equal((await getOrder(db, order.id)).status, "paid");
});

test("a late Flutterwave success counts only with an exact amount and the currency, and a refused one changes nothing", async () => {
  /** A signed event with the amount and the currency exactly as they are written here. */
  const charge = (reference: string, amount: string, currency = '"NGN"') => {
    const rawBody = `{"event":"charge.completed","data":{"id":${randomInt(1e9, 2e9)},"tx_ref":"${reference.replaceAll(":", "-")}","status":"successful"${amount && `,"amount":${amount}`}${currency && `,"currency":${currency}`}}}`;
    return { provider: flutterwave, payload: { rawBody, signature: createHmac("sha256", "test-hash").update(rawBody).digest("base64") } };
  };
  const { order, payment, reference } = await queuedAnswerLost({ provider: flutterwave });
  const state = async () => JSON.stringify([await getPayment(db, payment.id), await getOrder(db, order.id), await getOutboxCommand(db, (await commandFor(payment.id)).id),
    await db.query("SELECT id FROM audit_logs WHERE entity_id IN ($1, $2) ORDER BY id", [payment.id, order.id]), await db.query("SELECT id FROM payment_webhook_events WHERE payment_id = $1", [payment.id]), await alertsFor(payment.id)]);
  assert.equal(payment.amount, 11_500_00, "the amounts below are about this one");
  const before = await state();
  const wrong: [amount: string, currency?: string][] = [[""], ["11500", ""], ["", ""], ["11500", "null"], ["11500", '""'], ["null"], ["11499.99"], ["11500.01"], ["1150000"], ["0"], ["-11500"], ["{}"], ["[11500]"], ['["11500"]'], ['"0x2cec"'], ["11499.996"], ['"11499.996"'], ["11500.004"],
    ["11499.99999999999999999"], ["11500.00000000000000001"], ["115e2"], ['"115e2"'], ['" 11500"'], ['"11500\\n"'], ['"+11500"'], ['"011500"'], ['"11500."'], ['"11,500"'], ["9".repeat(30)]];
  for (const [amount, currency] of wrong) {
    const event = charge(reference, amount, currency);
    for (const delivery of ["first", "again"]) await assert.rejects(processPaymentWebhook(db, event), /needs the exact amount and currency/, `${delivery}: ${amount} ${currency}`);
    assert.equal(await state(), before, `${amount} ${currency}`);
  }
  const right = charge(reference, "11500.00");
  assert.deepEqual([(await processPaymentWebhook(db, right)).duplicate, (await processPaymentWebhook(db, right)).duplicate], [false, true]);
  assert.deepEqual([(await getOrder(db, order.id)).status, await paymentsOf(order.id)], ["paid", [{ id: payment.id, status: "confirmed" }]], "the refused events do not stand in its way");
  // The item costs 10,000 naira; the fee makes the total.
  for (const [serviceFee, amounts] of [[0, ["10000", '"10000"', '"10000.00"', "10000.000"]], [50, ["10000.5", "10000.50", '"10000.5"', '"10000.50"']], [5, ["10000.05", '"10000.05"']], [1_15, ["10001.15"]], [99_99, ["10099.99", '"10099.99"']]] as const) for (const amount of amounts) {
    const { id: orderId } = await createOrderFromVariant(db, { ...shop, quantity: 1, deliveryFee: 0, serviceFee, actor: system });
    const late = await queuedAnswerLost({ orderId, provider: flutterwave });
    assert.equal((await processPaymentWebhook(db, charge(late.reference, amount))).order.status, "paid", amount);
  }
  // A payment whose answer was saved works as before: a value that is there must match, and a missing one is allowed.
  const saved = await openFlutterwave();
  const usual = (event: object) => processPaymentWebhookEvent(db, { provider: "flutterwave", event: { eventId: randomUUID(), providerReference: saved.payment.providerReference, status: "confirmed", rawPayload: {}, ...event } });
  await assert.rejects(usual({ amount: saved.payment.amount - 1 }), /Payment amount mismatch/);
  await assert.rejects(usual({ currency: "USD" }), /Payment currency mismatch/);
  await usual({});
  assert.equal((await getOrder(db, saved.order.id)).status, "paid");
});

test("a late lost Flutterwave payment does not bring back the name of an erased buyer", async () => {
  const { order, payment, reference } = await queuedAnswerLost({ provider: flutterwave });
  await db.execute("UPDATE users SET phone_number = $1 WHERE id = $2", [`deleted:${randomUUID()}`, order.buyerId]);
  await openShop();
  const rawBody = JSON.stringify({ event: "charge.completed", data: { id: randomInt(1e9, 2e9), tx_ref: reference.replaceAll(":", "-"), status: "successful", amount: payment.amount / 100, currency: payment.currency, customer: { name: "Late Payer" } } });
  const payload = { rawBody, signature: createHmac("sha256", "test-hash").update(rawBody).digest("base64") };
  const { event } = await receivePaymentCallback(db, { provider: flutterwave, payload, rawBody });
  await processPaymentWebhook(db, { provider: flutterwave, payload });
  const stored = await db.query("SELECT payer_name AS a, webhook_payload AS b FROM payments WHERE id = $1 UNION ALL SELECT payload_json, NULL FROM payment_webhook_events WHERE payment_id = $1 UNION ALL SELECT payload_json, NULL FROM inbox_events WHERE id = $2 UNION ALL SELECT after_snapshot, NULL FROM audit_logs WHERE entity_id = $1", [payment.id, event.id]);
  assert.ok(stored.length >= 4);
  assert.doesNotMatch(JSON.stringify(stored), /Late|Payer/);
  assert.equal((await getPayment(db, payment.id)).status, "confirmed");
});

test("the buyer gets no payment link when the order was paid or cancelled while the provider was asked", async () => {
  for (const change of [undefined, "paid", "cancelled"] as const) {
    const order = await placeOrder();
    const payment = await queue(db, order.id, { chatSessionId: randomUUID(), phoneNumber: shop.buyerPhone, provider: "mock" });
    const command = await commandFor(payment.id);
    const provider: PaymentProvider = { ...mockPaymentProvider, initiatePayment: async () => {
      if (change) await transitionOrderStatus(peer, order.id, change, system);
      return { providerReference: `made-${payment.id}`, method: "payment_link", status: "pending", checkoutUrl: "https://checkout.invalid/made" };
    } };
    await deliverPaymentInitializationCommand(db, command, provider);
    const links = await db.query("SELECT canonical_payload_json AS body FROM outbox_commands WHERE idempotency_key = $1", [`${command.id}:payment_ready:0`]);
    assert.equal(links.length, change ? 0 : 1, change ?? "nothing changed");
    // The provider has this payment, so its reference is kept and money sent to it can be traced.
    assert.equal((await getPayment(db, payment.id)).providerReference, `made-${payment.id}`);
  }
});
