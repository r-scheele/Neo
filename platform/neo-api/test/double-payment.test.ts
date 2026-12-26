import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { processWhatsAppPaymentEvent } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { listBuyerOrders } from "../src/commerce/buyer-retention";
import { createProduct, createProductVariant, publishProduct, type CatalogueSearchResult } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { buyerOrderRefundEligibility, createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { deliverPaymentRefundCommand, getPaymentAdjustmentAttempt, paymentAdjustmentOperationsPage, processPaymentAdjustmentEvent, queuePaymentRefund } from "../src/commerce/payment-adjustments";
import { payoutLedgerForMerchant } from "../src/commerce/payouts";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { OrderStatus } from "../src/shared/domain";
import { getOutboxCommand, type OutboxCommand } from "../src/shared/durable-queue";
import { backfillConfirmedPaymentLedger, platformClearingBalance } from "../src/shared/finance/ledger";
import { retentionMetrics, recordExactFollowUpConversion } from "../src/shared/retention-metrics";
import { rankPersonalisedDiscovery } from "../src/shared/retention-personalization";
import { merchantRiskContext } from "../src/shared/risk";
import { deliverPaymentInitializationCommand, getPayment, initiatePayment, initiatePaymentAsync, mockPaymentProvider, paymentForOrder, processPaymentWebhook, processPaymentWebhookEvent, queuePaymentInitialization, reconcilePaymentManually, type PaymentInitializeCommandPayload, type PaymentProvider, type PaymentRecord } from "../src/shared/payments";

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
  const buyer = await createUser(db, { phoneNumber: "+2348011111111", roles: ["buyer"] });
  const owner = await createUser(db, { phoneNumber: "+2348022222222", roles: ["merchant_owner"] });
  admin = { actorType: "admin", actorId: (await createUser(db, { phoneNumber: "+2348033333333", roles: ["ops_admin"] })).id };
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Twice Store", category: "home", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Twice Store", slug: "twice-store" });
  const product = await createProduct(db, { storeId: store.id, title: "Kettle", category: "home", basePrice: 10_000_00 });
  const variant = await createProductVariant(db, { productId: product.id, sku: "TWICE", name: "Default", price: 10_000_00, initialStock: 1000 });
  await publishProduct(db, product.id);
  shop = { buyerId: buyer.id, buyerPhone: buyer.phoneNumber, ownerPhone: owner.phoneNumber, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id };
});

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
    `Payment ${payment.id} for order ${order.orderNumber} was charged twice by the provider: transaction tx-1, then transaction tx-2, NGN 11500.00 each. The second charge is not in the seller's payout or in Neo's books, and nothing has been refunded. Check both transactions with the provider.`]);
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
