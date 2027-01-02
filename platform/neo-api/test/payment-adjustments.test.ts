import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, testPostgresDatabaseUrl, runMigrations, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError } from "../src/shared/durable-queue";
import { postPayoutTransferJournal, recipientSettlementBalance, settlementNegativeBalance } from "../src/shared/finance/ledger";
import { createOrderFromVariant, getOrder, requestOrderRefundByBuyer, transitionOrderStatus, type OrderRecord } from "../src/commerce/orders";
import {
  deliverPaymentRefundCommand,
  getPaymentAdjustmentAttempt,
  processPaymentAdjustmentEvent,
  pollPaymentAdjustmentAttempt,
  queuePaymentRefund,
  processPaymentAdjustmentInboxEvent,
} from "../src/commerce/payment-adjustments";
import { createPaystackPaymentProvider, getPayment, initiatePayment, processPaymentWebhook, type PaymentProvider, type PaymentRecord } from "../src/shared/payments";
import { payoutLedgerForMerchant } from "../src/commerce/payouts";
import { receivePaymentCallback } from "../src/shared/provider-runtime";

test("queues one full refund, preserves pending ambiguity, and posts the provider result once", async () => {
  await withAdjustmentFixture(async (db, fixture) => {
    db = legacyRejectingDatabase(db);
    const provider = refundProvider();
    const { order, payment } = await paidRefundRequest(db, fixture, "Full refund requested");
    const queued = await queuePaymentRefund(db, { actor: fixture.adminActor, paymentId: payment.id, provider, reason: "Approved full refund", notificationProvider: "mock", refundsEnabled: true });
    const duplicateQueue = await queuePaymentRefund(db, { actor: fixture.adminActor, paymentId: payment.id, provider, reason: "Approved full refund", notificationProvider: "mock", refundsEnabled: true });
    assert.equal(duplicateQueue.attempt.id, queued.attempt.id);
    const delivered = await deliverPaymentRefundCommand(db, queued.command, provider, true);
    assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).status, "reconciling");

    const event = adjustmentEvent(payment, { eventId: `refund-succeeded-${payment.id}`, providerCaseReference: delivered.providerReference, adjustmentType: "refund", status: "succeeded", amount: payment.amount });
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome, "applied");
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome, "duplicate");
    assert.equal((await getPayment(db, payment.id)).status, "refunded");
    assert.equal((await getOrder(db, order.id)).status, "refunded");
    assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).status, "succeeded");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payment_refund' AND source_id = $1", [payment.id]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payment_adjustment_evidence WHERE payment_id = $1", [payment.id]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_type = 'payment_adjustment_notice'"))?.count, 2);
    assert.deepEqual(await db.query(
      "SELECT DISTINCT trace_id FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_type = 'payment_adjustment_notice'",
    ), [{ trace_id: queued.command.traceId }]);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM settlement_reserve_lots WHERE payment_id = $1", [payment.id]))?.status, "consumed");
  });
});

test("requires explicit owner allocation for a partial refund and converges cumulative refunds", async () => {
  await withAdjustmentFixture(async (db, fixture) => {
    const provider = refundProvider();
    const { payment } = await paidRefundRequest(db, fixture, "Partial refund requested");
    await assert.rejects(queuePaymentRefund(db, { actor: fixture.adminActor, paymentId: payment.id, provider, amount: 500_00, reason: "Missing allocation", refundsEnabled: true }), /explicit original-owner allocation/);

    const first = await queuePaymentRefund(db, {
      actor: fixture.adminActor,
      paymentId: payment.id,
      provider,
      amount: 500_00,
      owners: { merchant: 500_00, creator: 0, courier: 0, neo: 0 },
      reason: "Partial merchandise refund",
      refundsEnabled: true,
    });
    const firstDelivery = await deliverPaymentRefundCommand(db, first.command, provider, true);
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: adjustmentEvent(payment, {
      eventId: `partial-${payment.id}`, providerCaseReference: firstDelivery.providerReference, adjustmentType: "refund", status: "succeeded", amount: 500_00,
    }) });
    assert.equal((await getPayment(db, payment.id)).status, "partially_refunded");

    const second = await queuePaymentRefund(db, { actor: fixture.adminActor, paymentId: payment.id, provider, reason: "Refund remaining balance", refundsEnabled: true });
    await deliverPaymentRefundCommand(db, second.command, provider, true);
    const secondAttempt = await getPaymentAdjustmentAttempt(db, second.attempt.id);
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: adjustmentEvent(payment, {
      eventId: `remaining-${payment.id}`, providerCaseReference: secondAttempt.providerReference!, adjustmentType: "refund", status: "succeeded", amount: second.attempt.amount,
    }) });
    assert.equal((await getPayment(db, payment.id)).status, "refunded");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payment_refund' AND source_id = $1", [payment.id]))?.count, 2);
  });
});

test("opens and releases a chargeback reserve without moving refund money", async () => {
  await withAdjustmentFixture(async (db, fixture) => {
    const { order, payment } = await confirmFixturePayment(db, fixture.order);
    await completeOrder(db, order.id);
    await payoutLedgerForMerchant(db, fixture.merchantId);
    const before = await recipientSettlementBalance(db, { paymentId: payment.id, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" });
    const opened = adjustmentEvent(payment, { eventId: `chargeback-open-${payment.id}`, providerCaseReference: `case-${payment.id}`, adjustmentType: "chargeback", status: "opened", amount: 500_00 });
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event: opened })).outcome, "observed");
    const held = await recipientSettlementBalance(db, { paymentId: payment.id, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" });
    assert.equal(held.available < before.available, true);
    assert.equal(held.total, before.total);

    const won = { ...opened, eventId: `chargeback-won-${payment.id}`, status: "won" as const };
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: won });
    assert.deepEqual(await recipientSettlementBalance(db, { paymentId: payment.id, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" }), before);
    assert.equal((await getPayment(db, payment.id)).status, "confirmed");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM settlement_reserve_lots WHERE provider_case_reference = $1 AND owner_type = 'merchant'", [opened.providerCaseReference]))?.status, "released");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payment_chargeback' AND source_id = $1", [payment.id]))?.count, 0);
  });
});

test("records a paid chargeback as a negative merchant balance and offsets future proceeds", async () => {
  await withAdjustmentFixture(async (db, fixture) => {
    const { order, payment } = await confirmFixturePayment(db, fixture.order);
    await completeOrder(db, order.id);
    const payout = (await payoutLedgerForMerchant(db, fixture.merchantId)).items[0]!.payout;
    await postPayoutTransferJournal(db, { attemptId: `historical-${payment.id}`, paymentId: payment.id, recipientType: "merchant", recipientId: fixture.merchantId, amount: payout.amount, currency: "NGN", occurredAt: new Date().toISOString() });
    const opened = adjustmentEvent(payment, { eventId: `paid-chargeback-open-${payment.id}`, providerCaseReference: `paid-case-${payment.id}`, adjustmentType: "chargeback", status: "opened", amount: payment.amount });
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: opened });
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: { ...opened, eventId: `paid-chargeback-lost-${payment.id}`, status: "lost" } });
    assert.equal((await settlementNegativeBalance(db, { ownerType: "merchant", ownerId: fixture.merchantId, currency: "NGN" })).amount, 10_000_00);
    assert.equal((await getPayment(db, payment.id)).status, "refunded");

    const nextOrder = await createFixtureOrder(db, fixture, `REC-${crypto.randomUUID().slice(0, 8)}`);
    const next = await confirmFixturePayment(db, nextOrder);
    assert.equal((await settlementNegativeBalance(db, { ownerType: "merchant", ownerId: fixture.merchantId, currency: "NGN" })).amount, 0);
    assert.equal((await db.queryOne<{ amount: number }>("SELECT amount FROM settlement_recovery_allocations WHERE recovery_payment_id = $1 AND owner_type = 'merchant'", [next.payment.id]))?.amount, 10_000_00);
    assert.deepEqual(await recipientSettlementBalance(db, { paymentId: next.payment.id, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" }), { held: 0, available: 0, total: 0 });
  });
});

test("fails closed and alerts operations when refund balance is insufficient or provider outcome times out", async () => {
  await withAdjustmentFixture(async (db, fixture) => {
    const { payment } = await paidRefundRequest(db, fixture, "Refund requested");
    await assert.rejects(queuePaymentRefund(db, { actor: fixture.adminActor, paymentId: payment.id, provider: refundProvider(), reason: "Kill switch" }), /kill switch/);
    await assert.rejects(queuePaymentRefund(db, { actor: fixture.adminActor, paymentId: payment.id, provider: refundProvider({ available: 1 }), reason: "Insufficient", refundsEnabled: true }), /insufficient/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_operations_alerts WHERE entity_id = $1 AND status = 'open'", [payment.id]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type = 'payment_refund'"))?.count, 0);

    const provider = refundProvider({ timeout: true });
    const queued = await queuePaymentRefund(db, { actor: fixture.adminActor, paymentId: payment.id, provider, reason: "Timeout test", refundsEnabled: true });
    await assert.rejects(deliverPaymentRefundCommand(db, queued.command, provider, true), /timeout/);
    assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).status, "reconciling");
    assert.equal((await getPayment(db, payment.id)).status, "confirmed");
    const pollingProvider: PaymentProvider = { ...refundProvider(), getRefundStatus(request) {
      return { providerReference: request.providerReference, status: "succeeded", amount: queued.attempt.amount, currency: queued.attempt.currency, observedAt: new Date().toISOString(), rawPayload: { status: "processed" } };
    } };
    await pollPaymentAdjustmentAttempt(db, { actor: fixture.adminActor, attemptId: queued.attempt.id, provider: pollingProvider, note: "Confirmed through the provider refund status endpoint." });
    assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).status, "succeeded");
    assert.equal((await getPayment(db, payment.id)).status, "refunded");
  });
});

test("keeps unmatched signed provider adjustments visible to operations", async () => {
  await withAdjustmentFixture(async (db) => {
    const result = await processPaymentAdjustmentEvent(db, { provider: "mock", event: {
      kind: "adjustment", eventId: "unmatched-adjustment-1", providerReference: "missing-payment", providerCaseReference: "missing-case",
      adjustmentType: "reversal", status: "succeeded", amount: 10_00, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: { signed: true },
    } });
    assert.equal(result.outcome, "unmatched");
    assert.equal((await db.queryOne<{ outcome: string; payment_id: string | null }>("SELECT outcome, payment_id FROM payment_adjustment_evidence WHERE provider_event_id = 'unmatched-adjustment-1'"))?.payment_id, null);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_operations_alerts WHERE alert_type = 'unmatched_payment_adjustment' AND status = 'open'"))?.count, 1);
  });
});

test("durably receives a signed adjustment before any money state is processed", async () => {
  await withAdjustmentFixture(async (db, fixture) => {
    const confirmed = await confirmFixturePayment(db, fixture.order);
    const event = adjustmentEvent(confirmed.payment, { eventId: `durable-adjustment-${confirmed.payment.id}`, providerCaseReference: `durable-case-${confirmed.payment.id}`, adjustmentType: "reversal", status: "succeeded", amount: confirmed.payment.amount });
    const provider: PaymentProvider = { ...refundProvider(), parseWebhook() { return event; } };
    const received = await receivePaymentCallback(db, { provider, payload: { signed: true }, rawBody: JSON.stringify({ signed: true }) });
    assert.equal(received.event.eventType, "payment_adjustment_callback");
    assert.equal((await getPayment(db, confirmed.payment.id)).status, "confirmed");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payment_adjustment_evidence"))?.count, 0);
    await processPaymentAdjustmentInboxEvent(db, received.event as never, "mock");
    assert.equal((await getPayment(db, confirmed.payment.id)).status, "refunded");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inbox_events WHERE event_type = 'payment_adjustment_callback' AND provider_event_id = $1", [event.eventId]))?.count, 1);
  });
});

test("a Paystack dispute that nobody answered in time is recorded as a lost chargeback, once", async () => {
  await withAdjustmentFixture(async (db, fixture) => {
    const { order, payment } = await confirmFixturePayment(db, fixture.order);
    await completeOrder(db, order.id);
    await payoutLedgerForMerchant(db, fixture.merchantId);
    await db.execute("UPDATE payments SET provider = 'paystack' WHERE id = $1", [payment.id]);
    const provider = createPaystackPaymentProvider({ secretKey: "sk_test_disputes", baseUrl: "https://paystack.test" });
    // The shape of Paystack's published webhook examples.
    const receive = async (event: string, data: object) => {
      const rawBody = JSON.stringify({ event, data: { id: 358949, refund_amount: payment.amount, currency: "NGN", category: "chargeback", transaction_reference: null, ...data,
        transaction: { id: 896467592, reference: payment.providerReference, amount: payment.amount, currency: "NGN", metadata: "" } } });
      const received = await receivePaymentCallback(db, { provider, rawBody, payload: { rawBody, signature: createHmac("sha512", "sk_test_disputes").update(rawBody).digest("hex") } });
      return await processPaymentAdjustmentInboxEvent(db, received.event as never, "mock");
    };
    await receive("charge.dispute.create", { status: "awaiting-merchant-feedback", resolution: null });
    assert.equal((await getOrder(db, order.id)).status, "disputed");
    for (const outcome of ["applied", "duplicate"]) assert.equal((await receive("charge.dispute.resolve", { status: "resolved", resolution: "auto-accepted" })).outcome, outcome);
    assert.equal((await getPayment(db, payment.id)).status, "refunded");
    assert.equal((await getOrder(db, order.id)).status, "refunded");
    assert.deepEqual(await recipientSettlementBalance(db, { paymentId: payment.id, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" }), { held: 0, available: 0, total: 0 });
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payment_chargeback' AND source_id = $1", [payment.id]))?.count, 1);
  });
});

const postgresUrl = testPostgresDatabaseUrl();
test("Postgres serializes duplicate signed chargeback application across workers", async () => {
  const schema = `neo_adjustment_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  let second: AppDatabase | undefined;
  try {
    await runMigrations(first);
    const fixture = await seedFixture(first);
    const confirmed = await confirmFixturePayment(first, fixture.order);
    second = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
    const event = adjustmentEvent(confirmed.payment, { eventId: `postgres-chargeback-${confirmed.payment.id}`, providerCaseReference: `postgres-case-${confirmed.payment.id}`, adjustmentType: "chargeback", status: "lost", amount: confirmed.payment.amount });
    const outcomes = await Promise.all([
      processPaymentAdjustmentEvent(first, { provider: "mock", event }),
      processPaymentAdjustmentEvent(second, { provider: "mock", event }),
    ]);
    assert.deepEqual(outcomes.map((result) => result.outcome).sort(), ["applied", "duplicate"]);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payment_adjustment_evidence WHERE provider_event_id = $1", [event.eventId]))?.count, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payment_chargeback' AND source_id = $1", [confirmed.payment.id]))?.count, 1);
  } finally {
    await first.close();
    await second?.close();
  }
});

type Fixture = {
  buyerId: string;
  merchantId: string;
  storeId: string;
  variantId: string;
  order: OrderRecord;
  adminActor: { actorType: "user"; actorId: string };
};

async function withAdjustmentFixture(fn: (db: AppDatabase, fixture: Fixture) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "neo-payment-adjustment-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const fixture = await seedFixture(db);
    await fn(db, fixture);
  } finally {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function seedFixture(db: AppDatabase): Promise<Fixture> {
  const buyer = await createUser(db, { phoneNumber: "+2348011111101", roles: ["buyer"] });
  const owner = await createUser(db, { phoneNumber: "+2348022222202", roles: ["merchant_owner"] });
  const admin = await createUser(db, { phoneNumber: "+2348033333303", roles: ["ops_admin"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Adjustment Store", category: "home", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Adjustment Store", slug: `adjust-${crypto.randomUUID().slice(0, 8)}` });
  const product = await createProduct(db, { storeId: store.id, title: "Adjustment Kettle", category: "home", basePrice: 10_000_00 });
  const variant = await createProductVariant(db, { productId: product.id, sku: `ADJ-${crypto.randomUUID().slice(0, 8)}`, name: "Default", price: 10_000_00, initialStock: 20 });
  await publishProduct(db, product.id);
  const partial = { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, variantId: variant.id };
  return { ...partial, order: await createFixtureOrder(db, partial, `ORDER-${crypto.randomUUID().slice(0, 8)}`), adminActor: { actorType: "user", actorId: admin.id } };
}

async function createFixtureOrder(db: AppDatabase, fixture: Pick<Fixture, "buyerId" | "merchantId" | "storeId" | "variantId">, _reference: string) {
  return await createOrderFromVariant(db, { buyerId: fixture.buyerId, merchantId: fixture.merchantId, storeId: fixture.storeId,
    productVariantId: fixture.variantId, quantity: 1, deliveryFee: 1_000_00, serviceFee: 500_00,
    actor: { actorType: "user", actorId: fixture.buyerId } });
}

async function confirmFixturePayment(db: AppDatabase, order: OrderRecord) {
  const payment = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: order.buyerId } });
  return await processPaymentWebhook(db, { payload: { eventId: `confirmed-${payment.id}`, providerReference: payment.providerReference, status: "confirmed", confirmedAt: new Date().toISOString() } });
}

async function paidRefundRequest(db: AppDatabase, fixture: Fixture, reason: string) {
  const confirmed = await confirmFixturePayment(db, fixture.order);
  const result = await requestOrderRefundByBuyer(db, { orderId: confirmed.order.id, buyerId: fixture.buyerId, expectedOrderStatus: "paid", expectedPaymentId: confirmed.payment.id, expectedPaymentStatus: "confirmed", reason });
  return { order: result.order, payment: confirmed.payment };
}

async function completeOrder(db: AppDatabase, orderId: string) {
  for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const) {
    await transitionOrderStatus(db, orderId, status, { actorType: "system", actorId: "payment-adjustment-test" });
  }
}

function refundProvider(input: { available?: number; timeout?: boolean } = {}): PaymentProvider {
  return {
    name: "mock",
    initiatePayment() { throw new Error("Not used"); },
    parseWebhook() { throw new Error("Not used"); },
    getRefundBalance(currency) { return { currency, available: input.available ?? 100_000_000, observedAt: new Date().toISOString() }; },
    createRefund(request) {
      if (input.timeout) throw new AmbiguousProviderError("provider timeout", `refund-${request.idempotencyKey}`);
      return { providerReference: `refund-${request.idempotencyKey}`, status: "pending", rawPayload: { accepted: true } };
    },
  };
}

function adjustmentEvent(payment: PaymentRecord, input: {
  eventId: string;
  providerCaseReference: string;
  adjustmentType: "refund" | "reversal" | "chargeback";
  status: "pending" | "succeeded" | "failed" | "opened" | "won" | "lost";
  amount: number;
}) {
  return { kind: "adjustment" as const, eventId: input.eventId, providerReference: payment.providerReference,
    providerCaseReference: input.providerCaseReference, adjustmentType: input.adjustmentType, status: input.status,
    amount: input.amount, currency: payment.currency, occurredAt: new Date().toISOString(), rawPayload: input };
}

function legacyRejectingDatabase(db: AppDatabase): AppDatabase {
  return new Proxy(db as AppDatabase & Record<string, unknown>, {
    get(target, property, receiver) {
      if (["prepare", "exec", "legacyTransaction", "runInTransaction"].includes(String(property))) {
        throw new Error(`Legacy database method used: ${String(property)}`);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
