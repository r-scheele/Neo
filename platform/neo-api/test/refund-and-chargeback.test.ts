import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, afterEach, before, test } from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { decideChargedTwice, deliverPaymentRefundCommand, getPaymentAdjustmentAttempt, paymentAdjustmentOperationsPage, pollPaymentAdjustmentAttempt, processPaymentAdjustmentEvent, queuePaymentRefund, type PaymentRefundCommandPayload } from "../src/commerce/payment-adjustments";
import { payoutLedgerForMerchant } from "../src/commerce/payouts";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { OrderStatus } from "../src/shared/domain";
import { AmbiguousProviderError, getOutboxCommand, runDurableWorkerOnce, type OutboxCommand } from "../src/shared/durable-queue";
import { getPayment, initiatePayment, mockPaymentProvider, processPaymentWebhookEvent, type PaymentProvider, type PaymentRecord } from "../src/shared/payments";

// A refund by Neo and a chargeback can both take the same money back. The order is paid with 11,500.00, of which the seller gets 10,000.00.
const system = { actorType: "system", actorId: "refund-and-chargeback-test" } as const;
const PATH: OrderStatus[] = ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"];
const FULL = 11_500_00, PART = 5_000_00, SELLER = 10_000_00;
/** The seller's share of what is left after a loss of PART. */
const LEFT = 5_652_17;

let db: AppDatabase;
let peer: AppDatabase;
let admin: { actorType: "admin"; actorId: string };

before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  admin = { actorType: "admin", actorId: (await createUser(db, { phoneNumber: "+2348033333333", roles: ["ops_admin"] })).id };
  // Neo's own cash, so that a refund is never refused only because this test sold too little.
  for (let index = 0; index < 5; index++) await sell("paid");
});
after(async () => { await peer?.close(); await db?.close(); });
afterEach(async () => { await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE status IN ('pending', 'retry', 'dead_letter', 'reconciling')"); });

type Sale = Awaited<ReturnType<typeof sell>>;

async function sell(status: OrderStatus = "completed") {
  const number = randomInt(1e6, 9e6);
  const buyer = await createUser(db, { phoneNumber: `+234801${number}`, roles: ["buyer"] });
  const owner = await createUser(db, { phoneNumber: `+234802${number}`, roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Refund Store", category: "home", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Refund Store", slug: `refund-store-${number}` });
  const product = await createProduct(db, { storeId: store.id, title: "Kettle", category: "home", basePrice: SELLER });
  const variant = await createProductVariant(db, { productId: product.id, sku: `REFUND-${number}`, name: "Default", price: SELLER, initialStock: 9 });
  await publishProduct(db, product.id);
  const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id, quantity: 1, deliveryFee: 1_000_00, serviceFee: 500_00, actor: system });
  const started = await initiatePayment(db, { orderId: order.id, actor: system });
  await confirm(started, "tx-1");
  for (const next of PATH.slice(0, PATH.indexOf(status) + 1)) await transitionOrderStatus(db, order.id, next, system);
  const payment = await getPayment(db, started.id);
  if (status === "completed") await payoutLedgerForMerchant(db, merchant.id);
  return { order, payment, merchantId: merchant.id };
}

const confirm = (payment: PaymentRecord, providerTransactionId: string) =>
  processPaymentWebhookEvent(db, { provider: "mock", event: { eventId: randomUUID(), providerReference: payment.providerReference, status: "confirmed", providerTransactionId, rawPayload: {} } });

const report = (sale: Pick<Sale, "payment">, status: "pending" | "failed" | "succeeded" | "opened" | "won" | "lost", { amount = FULL, ref = `case-${sale.payment.id}`, on = db } = {}) =>
  processPaymentAdjustmentEvent(on, { provider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: sale.payment.providerReference, providerCaseReference: ref,
    adjustmentType: ["opened", "won", "lost"].includes(status) ? "chargeback" : "refund", status, amount, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } });

type Answer = "pending" | "succeeded" | "refused" | "timeout" | "too many requests";
/** A payment provider that writes down what it was asked to send. */
function bank(answer: Answer = "pending", available = Number.MAX_SAFE_INTEGER) {
  const sent = new Array<{ amount: number; key: string }>();
  const provider: PaymentProvider = { ...mockPaymentProvider,
    getRefundBalance: (currency) => ({ currency, available: bankOf.available, observedAt: new Date().toISOString() }),
    getRefundStatus: (request) => ({ providerReference: request.providerReference, status: "succeeded", observedAt: new Date().toISOString(), rawPayload: {} }),
    createRefund: (request) => {
      sent.push({ amount: request.amount, key: request.idempotencyKey });
      if (bankOf.answer === "refused") throw Object.assign(new Error("Paystack refund failed: Refunds are not allowed for this transaction"), { status: 400 });
      if (bankOf.answer === "too many requests") throw Object.assign(new Error("Paystack refund failed: rate limit"), { status: 429 });
      if (bankOf.answer === "timeout") throw new AmbiguousProviderError("The provider did not answer in time.", `refund-${request.idempotencyKey}`);
      return { providerReference: `refund-${request.idempotencyKey}`, status: bankOf.answer, rawPayload: {} };
    } };
  const bankOf = { sent, provider, answer, available };
  return bankOf;
}
type Bank = ReturnType<typeof bank>;

const ask = (sale: Pick<Sale, "payment">, at: Bank, amount?: number, on = db) => queuePaymentRefund(on, { actor: admin, paymentId: sale.payment.id, provider: at.provider, amount,
  owners: amount ? { merchant: amount, creator: 0, courier: 0, neo: 0 } : undefined, reason: "The buyer gets the money back.", refundsEnabled: true });
const wantsRefund = (sale: Sale) => db.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [sale.order.id]);
const attemptOf = async (queued: Awaited<ReturnType<typeof ask>>) => await getPaymentAdjustmentAttempt(db, queued.attempt.id);

/** Runs the queue until nothing is due, as the worker does. `later` moves its clock. */
async function work(at: Bank, { later = 0, enabled = true } = {}) {
  for (let turn = 0; turn < 20; turn++) {
    const now = new Date(Date.now() + later + 5_000).toISOString();
    const { outbox } = await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: async (command) => command.commandType === "payment_refund"
      ? await deliverPaymentRefundCommand(db, command as OutboxCommand<PaymentRefundCommandPayload>, at.provider, enabled) : undefined }, { now });
    // One that was put back waits by the real clock, so this one would take it again and again.
    if (!outbox || outbox.status === "pending") return;
  }
  assert.fail("the queue does not come to rest");
}
const HOUR = 60 * 60_000;

const alertsFor = async (sale: Pick<Sale, "payment">, type: string, entity = sale.payment.id) => (await db.query<{ message: string; severity: string }>(
  "SELECT message, severity FROM financial_operations_alerts WHERE alert_type = $1 AND entity_id LIKE $2 || '%' AND status = 'open'", [type, entity]));
/** What Neo owes on one kind of account of this payment. */
const owed = async (sale: Pick<Sale, "payment">, code: string) => Number((await db.queryOne<{ amount: number }>(
  `SELECT COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount ELSE -e.amount END), 0) AS amount FROM financial_journal_entries e JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id
   JOIN financial_accounts a ON a.id = e.account_id WHERE t.source_id = $1 AND a.account_code LIKE $2`, [sale.payment.id, code]))!.amount);
/** The order, the payout that the seller's page offers, what the ledger owes the seller, and how many reserves are open. */
const stateOf = async (sale: Sale) => {
  const item = (await payoutLedgerForMerchant(db, sale.merchantId)).items.find((entry) => entry.order.id === sale.order.id);
  const open = await db.query("SELECT id FROM settlement_reserve_lots WHERE payment_id = $1 AND status = 'active'", [sale.payment.id]);
  return { order: (await getOrder(db, sale.order.id)).status, payout: item?.payout.amount ?? 0, seller: await owed(sale, "merchant_payable%"), reserves: open.length };
};
const refunded = { order: "refunded", payout: 0, seller: 0, reserves: 0 };

// ---- More than what is left ----

test("a refund that waited in the queue is not sent for more than what a chargeback left", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await report(sale, "lost", { amount: PART });
  await work(at);
  assert.equal(at.sent.length, 0, "the provider is not asked for more than what is left");
  assert.equal((await attemptOf(queued)).status, "failed");
  const [alert] = await alertsFor(sale, "refund_not_sent", queued.attempt.id);
  assert.equal(alert?.severity, "critical");
  assert.match(alert!.message, new RegExp(`Neo did not send the refund of NGN 11500\\.00 on payment ${sale.payment.id} for order ${sale.order.orderNumber}: only NGN 6500\\.00 of the payment is left`));
  // Staff ask for the rest, and the buyer gets exactly that.
  const rest = await ask(sale, at);
  assert.equal(rest.duplicate, false);
  await work(at);
  assert.deepEqual(at.sent.map((refund) => refund.amount), [FULL - PART]);
  assert.equal((await report(sale, "succeeded", { amount: FULL - PART, ref: `refund-${rest.attempt.idempotencyKey}` })).outcome, "applied");
  assert.deepEqual(await stateOf(sale), refunded);
});

test("a refund that fits in total but not in the share of one owner is not sent either", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at, 6_000_00);
  await report(sale, "lost", { amount: PART });
  await work(at);
  assert.deepEqual([at.sent, (await attemptOf(queued)).status], [[], "failed"]);
});

test("a refund that was sent before the loss is recorded as it is, with an alert, and never comes back for ever", async (t) => {
  for (const [name, lost, settle] of [
    ["by its event", PART, async (sale, key) => await report(sale, "succeeded", { ref: `refund-${key}` })],
    ["by a poll", PART, async (sale, _key, at, id) => { await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: id, provider: at.provider, note: "No answer yet." }); return await report(sale, "pending", { ref: "other", amount: 1 }).catch(() => ({ outcome: "applied" })); }],
    ["after everything was lost", FULL, async (sale, key) => await report(sale, "succeeded", { ref: `refund-${key}` })],
  ] as Array<[string, number, (sale: Sale, key: string, at: Bank, id: string) => Promise<{ outcome: string }>]>) await t.test(name, async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await work(at);
    assert.equal(at.sent.length, 1);
    await report(sale, "opened", { amount: lost });
    await report(sale, "lost", { amount: lost });
    await settle(sale, queued.attempt.idempotencyKey, at, queued.attempt.id);
    assert.equal((await attemptOf(queued)).status, "succeeded");
    assert.deepEqual(await stateOf(sale), refunded);
    assert.equal(await owed(sale, "psp_clearing"), lost, "the books show all the money that left");
    assert.equal(await owed(sale, "buyer_refund_payable"), -lost, "and that the buyer has it");
    const [alert] = await alertsFor(sale, "refund_exceeded_payment");
    assert.equal(alert?.severity, "critical");
    assert.match(alert!.message, new RegExp(`NGN ${(lost / 100).toFixed(2)} more than was left`));
  });
  await t.test("when it still fits, but not with the split that staff chose", async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    const queued = await ask(sale, at, 6_000_00);
    await work(at);
    await report(sale, "lost", { amount: PART });
    assert.equal((await report(sale, "succeeded", { amount: 6_000_00, ref: `refund-${queued.attempt.idempotencyKey}` })).outcome, "applied");
    assert.deepEqual([await owed(sale, "psp_clearing"), await owed(sale, "buyer_refund_payable")], [-500_00, 0]);
    assert.deepEqual(await alertsFor(sale, "refund_exceeded_payment"), [], "the buyer did not get too much");
  });
  await t.test("an extra payment", async () => {
    const sale = await sell(), extra = await payAgain(sale), at = bank();
    const queued = await ask(extra, at);
    await work(at);
    await report(extra, "lost", { amount: PART });
    assert.equal((await report(extra, "succeeded", { ref: `refund-${queued.attempt.idempotencyKey}` })).outcome, "applied");
    assert.equal(await owed(extra, "buyer_refund_payable"), -PART);
    assert.equal((await alertsFor(extra, "refund_exceeded_payment")).length, 1);
    assert.deepEqual(await stateOf(sale), { order: "completed", payout: SELLER, seller: SELLER, reserves: 0 });
  });
});

test("a refund that may have been sent is not sent again when it no longer fits", async () => {
  const sale = await sell(), at = bank("too many requests");
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  assert.equal(at.sent.length, 1);
  await report(sale, "lost", { amount: PART });
  at.answer = "pending";
  await work(at, { later: HOUR });
  assert.equal(at.sent.length, 1);
  assert.equal((await attemptOf(queued)).status, "reconciling", "it is not called failed, because nobody knows");
  assert.equal((await getOutboxCommand(db, queued.command.id)).status, "reconciling", "and the queue does not try it again");
  assert.equal((await alertsFor(sale, "refund_not_sent", queued.attempt.id)).length, 1);
  assert.equal((await stateOf(sale)).reserves, 1);
});

test("a refund that the provider knows is not asked for again when the worker stopped before it wrote that down", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  await db.execute("UPDATE outbox_commands SET status = 'pending', completed_at = NULL WHERE id = $1", [queued.command.id]);
  await work(at);
  assert.equal(at.sent.length, 1);
  assert.equal((await getOutboxCommand(db, queued.command.id)).status, "completed");
});

test("a refund is not sent when the order no longer allows it", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await db.execute("UPDATE orders SET status = 'completed' WHERE id = $1", [sale.order.id]);
  await work(at);
  assert.equal(at.sent.length, 0);
  assert.match((await attemptOf(queued)).failureReason!, /ineligible before refund delivery/);
  assert.deepEqual(await stateOf(sale), { order: "completed", payout: SELLER, seller: SELLER, reserves: 0 });
});

test("staff hear once that an order on its way lost its payment, also when a refund arrives after that", async () => {
  const sale = await sell("in_transit"), at = bank();
  await report(sale, "lost", { amount: PART });
  const queued = await ask(sale, at);
  await work(at);
  await report(sale, "lost", { amount: FULL - PART, ref: "another-case" });
  await report(sale, "succeeded", { amount: FULL - PART, ref: `refund-${queued.attempt.idempotencyKey}` });
  assert.equal((await alertsFor(sale, "order_lost_its_payment")).length, 1);
  assert.equal((await alertsFor(sale, "refund_exceeded_payment")).length, 1);
});

// ---- A refund that failed ----

test("a failed refund can be repeated, and the repeat is really sent", async (t) => {
  for (const answer of ["pending", "timeout"] as const) await t.test(`the provider answered: ${answer}`, async () => {
    const sale = await sell(), at = bank(answer);
    await wantsRefund(sale);
    const ids: string[] = [];
    for (let time = 1; time <= 3; time++) {
      const queued = await ask(sale, at);
      ids.push(queued.attempt.id);
      assert.equal((await ask(sale, at)).attempt.id, queued.attempt.id, "a second click while it runs is the same refund");
      await work(at);
      assert.equal(at.sent.length, time, `time ${time}`);
      await report(sale, time < 3 ? "failed" : "succeeded", { ref: `refund-${queued.attempt.idempotencyKey}` });
      assert.equal((await attemptOf(queued)).status, time < 3 ? "failed" : "succeeded");
    }
    assert.deepEqual([new Set(ids).size, new Set(at.sent.map((refund) => refund.key)).size], [3, 3], "each time is a new refund at the provider too");
    assert.deepEqual(await stateOf(sale), refunded);
    assert.equal(await owed(sale, "psp_clearing"), 0, "the buyer got the money once");
  });
});

test("after a refund of a part whose answer came late, the rest can be refunded", async () => {
  const sale = await sell(), at = bank("timeout");
  await wantsRefund(sale);
  const first = await ask(sale, at, PART);
  await work(at);
  assert.equal((await getOutboxCommand(db, first.command.id)).status, "reconciling");
  await report(sale, "succeeded", { amount: PART, ref: `refund-${first.attempt.idempotencyKey}` });
  await ask(sale, at);
  assert.equal((await getOutboxCommand(db, first.command.id)).status, "completed", "it was sent, so it is not called cancelled");
  await work(at);
  assert.deepEqual(at.sent.map((refund) => refund.amount), [PART, FULL - PART]);
});

test("a failed refund of an extra payment does not return an order that a chargeback on the other payment holds", async () => {
  const sale = await sell(), extra = await payAgain(sale), at = bank();
  await report(sale, "opened");
  await report(extra, "opened");
  await report(extra, "won");
  const queued = await ask(extra, at);
  await work(at);
  await report(extra, "failed", { ref: `refund-${queued.attempt.idempotencyKey}` });
  assert.equal((await attemptOf(queued)).status, "failed");
  assert.deepEqual(await stateOf(sale), { order: "disputed", payout: 0, seller: SELLER, reserves: 1 });
});

test("two clicks at the same moment give one refund", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const failed = await ask(sale, at);
  await work(at);
  await report(sale, "failed", { ref: `refund-${failed.attempt.idempotencyKey}` });
  const both = await Promise.all([ask(sale, at), ask(sale, at, undefined, peer)]);
  assert.equal(both[0].attempt.id, both[1].attempt.id);
  assert.deepEqual(both.map((result) => result.duplicate).sort(), [false, true]);
  at.available = 0;
  assert.equal((await ask(sale, at)).duplicate, true, "a later click needs no balance, because it sends nothing");
  assert.deepEqual(await alertsFor(sale, "insufficient_refund_balance"), []);
  at.available = Number.MAX_SAFE_INTEGER;
  await work(at);
  assert.equal(at.sent.length, 2);
});

test("while a refund runs, a refund of another amount is refused and not taken for the same one", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  await ask(sale, at);
  await report(sale, "lost", { amount: PART });
  await assert.rejects(ask(sale, at), /already active/);
});

test("a refund is asked for again only after the queue closed the failed one", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  await report(sale, "failed", { ref: `refund-${queued.attempt.idempotencyKey}` });
  await db.execute("UPDATE outbox_commands SET status = 'processing' WHERE id = $1", [queued.command.id]);
  await assert.rejects(ask(sale, at), /still closing/);
  await db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE id = $1", [queued.command.id]);
  await ask(sale, at);
  await work(at);
  assert.equal(at.sent.length, 2);
});

// ---- A refund that Neo stopped ----

test("a refund that is stopped before it is sent gives everything back, and can be repeated", async (t) => {
  for (const [name, stop, reason] of [
    ["the provider has too little money", async (at) => { at.available = 1; }, /balance/],
    ["the provider refuses it", async (at) => { at.answer = "refused"; }, /not allowed/],
    ["refunds are switched off", async () => undefined, /kill switch/],
  ] as Array<[string, (at: Bank) => Promise<void>, RegExp]>) await t.test(name, async () => {
    const sale = await sell("delivered"), at = bank();
    await report(sale, "opened", { amount: PART });
    await report(sale, "lost", { amount: PART });
    assert.equal((await getOrder(db, sale.order.id)).status, "delivered");
    const queued = await ask(sale, at);
    await stop(at);
    await work(at, { enabled: !name.includes("switched off") });
    const stopped = await attemptOf(queued);
    assert.equal(stopped.status, "failed");
    assert.match(stopped.failureReason!, reason);
    assert.deepEqual(await stateOf(sale), { order: "delivered", payout: 0, seller: LEFT, reserves: 0 });
    await transitionOrderStatus(db, sale.order.id, "completed", system);
    assert.equal((await stateOf(sale)).payout, LEFT, "the seller is paid what is left");
    at.available = Number.MAX_SAFE_INTEGER; at.answer = "pending";
    const before = at.sent.length;
    await ask(sale, at);
    await work(at);
    assert.equal(at.sent.length, before + 1);
  });
});

test("a refusal of a second call says nothing about the first one", async () => {
  const sale = await sell(), at = bank("too many requests");
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  at.answer = "refused";
  await work(at, { later: HOUR });
  assert.equal(at.sent.length, 2);
  assert.equal((await attemptOf(queued)).status, "processing");
  assert.equal((await stateOf(sale)).reserves, 1);
});

test("a chargeback that ended while a refund ran does not hold the order after the refund failed", async (t) => {
  for (const [end, amount, seller] of [["won", FULL, SELLER], ["lost", PART, LEFT]] as const) for (const how of ["the provider says so", "Neo stops it"] as const) await t.test(`${end}, ${how}`, async () => {
    const sale = await sell(), at = bank();
    // The chargeback opens first, so the refund waits, or it opens while the refund is at the provider.
    if (how === "Neo stops it") await report(sale, "opened", { amount });
    else await db.execute("UPDATE orders SET status = 'disputed' WHERE id = $1", [sale.order.id]);
    const queued = await ask(sale, at, 1_000_00);
    if (how === "the provider says so") {
      await work(at);
      await db.execute("UPDATE orders SET status = 'completed' WHERE id = $1", [sale.order.id]);
      await report(sale, "opened", { amount });
    }
    await report(sale, end, { amount });
    assert.equal((await stateOf(sale)).order, "disputed", "the refund still runs");
    if (how === "Neo stops it") { at.available = 1; await work(at, { later: HOUR }); }
    else await report(sale, "failed", { amount: 1_000_00, ref: `refund-${queued.attempt.idempotencyKey}` });
    assert.equal((await attemptOf(queued)).status, "failed");
    assert.deepEqual(await stateOf(sale), { order: "completed", payout: seller, seller, reserves: 0 });
  });
});

// ---- A chargeback on the same money ----

test("a refund waits while a chargeback on the same payment is open, and staff can read why", async (t) => {
  const waits = async (sale: Pick<Sale, "payment">, at: Bank, queued: Awaited<ReturnType<typeof ask>>) => {
    await work(at);
    await work(at, { later: HOUR });
    assert.deepEqual(at.sent, []);
    const shown = (await paymentAdjustmentOperationsPage(db)).attempts.find((attempt) => attempt.id === queued.attempt.id)!;
    assert.equal(shown.status, "queued");
    assert.match(shown.failureReason!, /^Waiting: a chargeback on this payment is open\. Neo sends the refund when the chargeback has ended/);
  };
  for (const [end, amount] of [["won", FULL], ["lost", FULL], ["lost", PART]] as const) for (const isExtra of [false, true]) await t.test(`${end} for ${amount / 100}, extra payment: ${isExtra}`, async () => {
    const sale = await sell(), target = isExtra ? await payAgain(sale) : sale, at = bank();
    await report(target, "opened", { amount });
    const queued = await ask(target, at);
    assert.match(queued.attempt.failureReason!, /^Waiting/, "staff read it at once");
    await waits(target, at, queued);
    await report(target, end, { amount });
    await work(at, { later: 2 * HOUR });
    assert.deepEqual(at.sent.map((refund) => refund.amount), end === "won" ? [FULL] : []);
    const attempt = await attemptOf(queued);
    assert.deepEqual([attempt.status, attempt.failureReason === undefined], end === "won" ? ["reconciling", true] : ["failed", false]);
    if (!isExtra) assert.equal((await stateOf(sale)).seller, end === "won" ? SELLER : amount === FULL ? 0 : LEFT);
  });
  await t.test("one that was queued before the chargeback opened", async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await report(sale, "opened");
    await waits(sale, at, queued);
  });
});

test("staff can count another refund while Neo's own one waits for that answer, and Neo then sends only what is left", async () => {
  const sale = await sell(), at = bank();
  await confirm(sale.payment, "tx-2");
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  assert.equal((await report(sale, "succeeded", { amount: PART, ref: "from-the-dashboard" })).outcome, "conflict");
  await work(at);
  assert.equal(at.sent.length, 0);
  assert.match((await attemptOf(queued)).failureReason!, /^Waiting: first answer the open question about this payment/);
  const question = await db.queryOne<{ id: string }>("SELECT id FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_held' AND entity_id LIKE $1 || ':%' AND status = 'open'", [sale.payment.id]);
  await decideChargedTwice(db, { actor: admin, alertId: question!.id, decision: "count", note: "It was about the order's own charge." });
  await work(at, { later: HOUR });
  assert.equal(at.sent.length, 0, "all of it no longer fits");
  await ask(sale, at);
  await work(at, { later: 2 * HOUR });
  assert.deepEqual(at.sent.map((refund) => refund.amount), [FULL - PART]);
});

/** Another link of the same order is paid as well, so its money belongs to the buyer. */
async function payAgain(sale: Sale) {
  const id = randomUUID(), providerReference = `second-${id}`;
  await db.execute(`INSERT INTO payments (${(await columns()).join(", ")}) SELECT ${(await columns()).map((name) => name === "id" ? "$1" : ["provider_reference", "neo_reference"].includes(name) ? "$2" : name === "status" ? "'expired'" : name === "created_at" ? "'2026-01-01T00:00:00.000Z'"
    : ["confirmed_at", "provider_transaction_id"].includes(name) ? "NULL" : name).join(", ")} FROM payments WHERE id = $3`, [id, providerReference, sale.payment.id]);
  await confirm({ ...sale.payment, providerReference }, "tx-extra");
  const payment = await getPayment(db, id);
  assert.equal(payment.status, "confirmed");
  return { payment };
}
const columns = async () => (await db.query<{ name: string }>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'payments' ORDER BY ordinal_position")).map((row) => row.name);
