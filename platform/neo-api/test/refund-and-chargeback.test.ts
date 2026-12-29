import assert from "node:assert/strict";
import { createHmac, randomInt, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { after, afterEach, before, test } from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { decideChargedTwice, deliverPaymentRefundCommand, getPaymentAdjustmentAttempt, paymentAdjustmentOperationsPage, pollPaymentAdjustmentAttempt, processPaymentAdjustmentEvent, queuePaymentRefund, recoverStuckRefunds, settleMaybeSentRefund, type PaymentRefundCommandPayload } from "../src/commerce/payment-adjustments";
import { merchantPayoutReadSnapshot, payoutLedgerForMerchant } from "../src/commerce/payouts";
import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { OrderStatus } from "../src/shared/domain";
import { AmbiguousProviderError, getOutboxCommand, runDurableWorkerOnce, type OutboxCommand } from "../src/shared/durable-queue";
import { createFlutterwavePaymentProvider, createPaystackPaymentProvider, getPayment, initiatePayment, mockPaymentProvider, processPaymentWebhookEvent, RefundMismatchError, type PaymentProvider, type PaymentRecord, type PaymentRefundStatusResult } from "../src/shared/payments";
import { createRuntimeWorkerHandlers, type RuntimeWorkerDependencies } from "../src/shared/provider-runtime";
import { createDomainQueueDirectory, defineDomainQueueRegistration, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import { runOperationsConvergenceScan } from "../src/shared/operations/convergence-scanner";
import { payoutWaitReason, postPayoutTransferJournal } from "../src/shared/finance/ledger";
import { queuePayoutTransfer } from "../src/shared/payout-execution";
import { createMockPayoutProvider } from "../src/shared/payout-provider";
import { refreshPayoutVerification, reviewPayoutVerification, startPayoutVerification } from "../src/shared/payout-verification";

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

// Counted, not random: a run makes so many shops that two random numbers would sometimes be the same.
let lastShopNumber = 1_000_000;

async function sell(status: OrderStatus = "completed") {
  const number = ++lastShopNumber;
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

const http = (status: number, message: string) => () => Object.assign(new Error(`Paystack refund failed: ${message}`), { status });
type Answer = "pending" | "succeeded" | "refused" | "timeout" | "too many requests" | (() => Error);
/** A payment provider that writes down what it was asked to send. */
function bank(answer: Answer = "pending", available = Number.MAX_SAFE_INTEGER) {
  const sent = new Array<{ amount: number; key: string }>();
  const provider: PaymentProvider = { ...mockPaymentProvider,
    getRefundBalance: (currency) => {
      if (bankOf.balanceError) throw bankOf.balanceError;
      return { currency, available: bankOf.available, observedAt: new Date().toISOString() };
    },
    getRefundStatus: (request) => ({ providerReference: request.providerReference, status: "succeeded", observedAt: new Date().toISOString(), rawPayload: {} }),
    createRefund: (request) => {
      sent.push({ amount: request.amount, key: request.idempotencyKey });
      if (bankOf.answer === "refused") throw Object.assign(new Error("Paystack refund failed: Refunds are not allowed for this transaction"), { status: 400 });
      if (bankOf.answer === "too many requests") throw Object.assign(new Error("Paystack refund failed: rate limit"), { status: 429 });
      if (bankOf.answer === "timeout") throw new AmbiguousProviderError("The provider did not answer in time.", `refund-${request.idempotencyKey}`);
      if (typeof bankOf.answer === "function") throw bankOf.answer();
      return { providerReference: `refund-${request.idempotencyKey}`, status: bankOf.answer, rawPayload: {} };
    } };
  const bankOf = { sent, provider, answer, available, balanceError: undefined as Error | undefined };
  return bankOf;
}
type Bank = ReturnType<typeof bank>;

const ask = (sale: Pick<Sale, "payment">, at: Bank, amount?: number, on = db) => queuePaymentRefund(on, { actor: admin, paymentId: sale.payment.id, provider: at.provider, amount,
  owners: amount ? { merchant: amount, creator: 0, courier: 0, neo: 0 } : undefined, reason: "The buyer gets the money back.", refundsEnabled: true });
const wantsRefund = (sale: Sale) => db.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [sale.order.id]);
const attemptOf = async (queued: Awaited<ReturnType<typeof ask>>) => await getPaymentAdjustmentAttempt(db, queued.attempt.id);

/** Runs the queue until nothing is due, as the worker does. `later` moves its clock. */
async function work(at: Bank, { later = 0, enabled = true, on = db } = {}) {
  // An unfinished search is that much older then.
  if (later) await on.execute("UPDATE financial_operations_alerts SET created_at = $1 WHERE entity_id LIKE '%:search:%' AND status = 'open'", [new Date(Date.now() - later).toISOString()]);
  for (let turn = 0; turn < 20; turn++) {
    const now = new Date(Date.now() + later + 5_000).toISOString();
    const { outbox } = await runDurableWorkerOnce(on, { inbox: () => undefined, outbox: async (command) => command.commandType === "payment_refund"
      ? await deliverPaymentRefundCommand(on, command as OutboxCommand<PaymentRefundCommandPayload>, at.provider, enabled) : undefined }, { now });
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

// ---- One refund is asked for once ----

/** What staff and the seller see of a refund that may have been sent: one alert, the hold stays, and nothing is asked again. */
async function assertMaybeSent(sale: Sale, queued: Awaited<ReturnType<typeof ask>>) {
  assert.equal((await attemptOf(queued)).status, "reconciling", "it is not called failed, because nobody knows");
  assert.equal((await getOutboxCommand(db, queued.command.id)).status, "reconciling");
  const alerts = await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id);
  assert.deepEqual(alerts.map((alert) => alert.severity), ["critical"]);
  assert.match(alerts[0]!.message, new RegExp(`does not know if it was made: .*Neo does not ask again.*Its note is ${queued.attempt.idempotencyKey}\\.`));
  assert.deepEqual(await alertsFor(sale, "refund_not_sent", queued.attempt.id), []);
  assert.deepEqual([(await stateOf(sale)).reserves, (await stateOf(sale)).payout], [1, 0]);
}

test("a refund that may have reached the provider is never asked for again, whatever the message says", async (t) => {
  for (const [name, error] of [
    ["500", http(500, "Internal Server Error")], ["502", http(502, "Bad Gateway")], ["503", http(503, "Service Temporarily Unavailable")], ["504", http(504, "Gateway Timeout")],
    ["500 that speaks of a rate limit", http(500, "rate limit, try again later")], ["408", http(408, "Request Timeout")], ["409", http(409, "Conflict")], ["200 without a refund", http(200, "OK")],
    ["lost connection", () => new TypeError("fetch failed")], ["time-out", () => new DOMException("The operation was aborted due to timeout", "TimeoutError")], ["an unknown error", () => new Error("something else")],
  ] as Array<[string, () => Error]>) await t.test(name, async () => {
    const sale = await sell(), at = bank(error);
    await wantsRefund(sale);
    const queued = await ask(sale, at, PART);
    for (let hour = 0; hour < 6; hour++) await work(at, { later: hour * HOUR });
    assert.equal(at.sent.length, 1);
    await assertMaybeSent(sale, queued);
    assert.equal((await ask(sale, at, PART)).duplicate, true, "staff cannot start a second one either");
    // The provider's event ends it, and the alert with it.
    await report(sale, "succeeded", { amount: PART, ref: `TRF_${queued.attempt.id}` });
    assert.equal((await attemptOf(queued)).status, "succeeded");
    assert.deepEqual(await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id), []);
  });
});

test("a clear refusal ends the refund, also when its words sound like a lost connection", async (t) => {
  for (const [name, error] of [
    ["400", http(400, "Refunds need a connection to your bank account")], ["401", http(401, "Invalid key")], ["404", http(404, "Transaction not found, network")], ["422", http(422, "Amount timeout")],
  ] as Array<[string, () => Error]>) await t.test(name, async () => {
    const sale = await sell(), at = bank(error);
    await wantsRefund(sale);
    const queued = await ask(sale, at, PART);
    await work(at);
    await work(at, { later: HOUR });
    assert.equal(at.sent.length, 1);
    assert.equal((await attemptOf(queued)).status, "failed");
    assert.equal((await stateOf(sale)).reserves, 0);
  });
});

test("after too many requests Neo asks later, and checks the payment again first", async (t) => {
  const refusedOnce = async () => {
    const sale = await sell(), at = bank("too many requests");
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await work(at);
    const attempt = await attemptOf(queued);
    assert.deepEqual([at.sent.length, attempt.status, attempt.startedAt], [1, "queued", undefined], "nothing was made, so it is not called sent");
    assert.match(attempt.failureReason!, /^Not sent yet: Paystack refund failed: rate limit\. Neo tries again every 15 minutes\.$/);
    at.answer = "pending";
    return { sale, at, queued };
  };
  await t.test("it is sent", async () => {
    const { at, queued } = await refusedOnce();
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status], [2, "reconciling"]);
  });
  await t.test("a loss came between", async () => {
    const { sale, at, queued } = await refusedOnce();
    await report(sale, "lost", { amount: PART });
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await stateOf(sale)).reserves], [1, "failed", 0]);
  });
  await t.test("refunds were switched off", async () => {
    const { sale, at, queued } = await refusedOnce();
    await work(at, { later: HOUR, enabled: false });
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await stateOf(sale)).reserves], [1, "failed", 0]);
  });
});

/** The worker died after it marked the refund as started. The queue gives the command to the next worker. */
async function workerDied(queued: Awaited<ReturnType<typeof ask>>) {
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'processing', failure_reason = NULL, provider_reference = NULL WHERE id = $1", [queued.attempt.id]);
  await db.execute("UPDATE outbox_commands SET status = 'processing', completed_at = NULL, lease_owner = 'dead', lease_expires_at = $1 WHERE id = $2", [new Date(Date.now() - 1000).toISOString(), queued.command.id]);
}

test("a refund is not asked for again after the worker stopped during the call", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  await workerDied(queued);
  await db.execute("UPDATE financial_operations_alerts SET status = 'resolved' WHERE entity_id = $1", [queued.attempt.id]);
  await work(at);
  assert.equal(at.sent.length, 1);
  await assertMaybeSent(sale, queued);
});

test("the provider's reference is kept when its answer could not be saved", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  let isBroken = true;
  const failing = new Proxy(db, { get: (target, key) => {
    const value = target[key as keyof AppDatabase] as unknown;
    if (key !== "execute") return typeof value === "function" ? value.bind(target) : value;
    return async (sql: string, values: never) => {
      if (isBroken && sql.includes("SET status = 'reconciling', provider_reference = $1, provider_case_reference = $1")) { isBroken = false; throw new Error("the connection was lost"); }
      return await target.execute(sql, values);
    };
  } });
  await assert.rejects(deliverPaymentRefundCommand(failing, queued.command, at.provider, true), AmbiguousProviderError);
  const attempt = await attemptOf(queued);
  assert.deepEqual([attempt.status, attempt.providerReference], ["reconciling", `refund-${queued.attempt.idempotencyKey}`]);
  assert.match((await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id))[0]!.message, /Check there if this refund exists \(refund-/);
});

type Listed = { id?: number; status?: string; amount?: number | string; currency?: string; merchant_note?: string; reference?: string };
/** Neo's real adapters in front of a stand-in for the provider's API. `made` is what the provider has. */
async function realProvider(name: "paystack" | "flutterwave", { post, list }: { post: () => Response | Promise<Response>; list: (page: number) => Listed[] | Response }) {
  const sale = await sell();
  await db.execute("UPDATE payments SET provider = $1 WHERE id = $2", [name, sale.payment.id]);
  await wantsRefund(sale);
  const calls = { posts: 0, lists: new Array<URL>() };
  const provider = name === "paystack" ? createPaystackPaymentProvider({ secretKey: "test-key" }) : createFlutterwavePaymentProvider({ secretKey: "test-key", webhookSecret: "test-hash" });
  const at = { ...bank(), provider };
  const during = async <T>(action: () => Promise<T>): Promise<T> => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname.includes("/balance")) return Response.json(name === "paystack" ? { status: true, data: [{ currency: "NGN", balance: 1e12 }] } : { status: "success", data: { available_balance: 1e10, currency: "NGN" } });
      if (init?.method === "POST") { calls.posts++; return await post(); }
      calls.lists.push(url);
      const answer = list(Number(url.searchParams.get("page")));
      return answer instanceof Response ? answer : Response.json({ status: true, data: answer });
    }) as typeof fetch;
    try { return await action(); } finally { globalThis.fetch = realFetch; }
  };
  const queued = await during(() => ask(sale, at, PART));
  const run = (later = 0) => during(() => work(at, { later }));
  return { sale, calls, queued, run, provider, during, key: queued.attempt.idempotencyKey };
}
const unavailable = () => new Response("<h1>503 Service Temporarily Unavailable</h1>", { status: 503, statusText: "Service Temporarily Unavailable" });

test("Neo finds a Paystack refund whose answer never arrived by its own note, and takes over the reference", async (t) => {
  for (const [status, expected, reserves] of [["pending", "reconciling", 1], ["processed", "succeeded", 0], ["failed", "failed", 0]] as const) await t.test(status, async () => {
    let made: Listed[] = [];
    const id = randomInt(1e6, 9e8);
    const real = await realProvider("paystack", { post: unavailable, list: () => made });
    await real.run();
    assert.equal(real.calls.posts, 1);
    assert.equal((await alertsFor(real.sale, "refund_outcome_unknown", real.queued.attempt.id)).length, 1);
    await real.run(HOUR);
    const waiting = await attemptOf(real.queued);
    assert.deepEqual([real.calls.posts, real.calls.lists.length, waiting.status], [1, 1, "reconciling"], "an empty list proves nothing");
    made = [{ id: 70, status: "processed", amount: PART, currency: "NGN", merchant_note: "Refund by hand" }, { id, status, amount: PART, currency: "NGN", merchant_note: real.key }];
    await real.run(2 * HOUR);
    const attempt = await attemptOf(real.queued);
    assert.deepEqual([real.calls.posts, attempt.status, attempt.providerReference], [1, expected, String(id)]);
    assert.equal((await getOutboxCommand(db, real.queued.command.id)).status, "completed");
    assert.deepEqual(await alertsFor(real.sale, "refund_outcome_unknown", real.queued.attempt.id), [], "staff need not look any more");
    assert.equal((await stateOf(real.sale)).reserves, reserves);
    assert.deepEqual([...real.calls.lists[0]!.searchParams.keys()], ["from", "to", "perPage", "page"], "only what Paystack documents");
  });
  await t.test("after the worker stopped during the call", async () => {
    const real = await realProvider("paystack", { post: () => Response.json({ status: true, data: { id: 72, status: "pending" } }), list: () => [{ id: 72, status: "pending", amount: PART, currency: "NGN", merchant_note: real.key }] });
    await real.run();
    await workerDied(real.queued);
    await real.run();
    assert.deepEqual([real.calls.posts, (await attemptOf(real.queued)).providerReference], [1, "72"]);
  });
  await t.test("on the second page", async () => {
    const other = { id: 1, status: "processed", amount: PART, currency: "NGN", merchant_note: "another" };
    const real = await realProvider("paystack", { post: unavailable, list: (page) => page === 1 ? Array.from({ length: 100 }, () => other) : [{ ...other, id: 73, merchant_note: real.key }] });
    await real.run();
    await real.run(HOUR);
    assert.deepEqual([real.calls.lists.length, (await attemptOf(real.queued)).providerReference], [2, "73"]);
  });
});

test("Neo does not take over a Paystack refund when it is not sure, and stops looking after a day", async (t) => {
  for (const [name, list] of [
    ["another amount", (key: string) => [{ id: 1, status: "processed", amount: PART + 1, currency: "NGN", merchant_note: key }]],
    ["another currency", (key: string) => [{ id: 1, status: "processed", amount: PART, currency: "GHS", merchant_note: key }]],
    ["the same note twice", (key: string) => [1, 2].map((id) => ({ id, status: "processed", amount: PART, currency: "NGN", merchant_note: key }))],
    ["the list fails", () => unavailable()],
  ] as Array<[string, (key: string) => Listed[] | Response]>) await t.test(name, async () => {
    const real = await realProvider("paystack", { post: unavailable, list: () => list(real.key) });
    await real.run();
    await real.run(HOUR);
    assert.deepEqual([real.calls.posts, real.calls.lists.length], [1, 1]);
    assert.equal((await attemptOf(real.queued)).providerReference, undefined);
    assert.equal((await getOutboxCommand(db, real.queued.command.id)).status, "pending", "it looks again later");
    await db.execute("UPDATE payment_adjustment_attempts SET updated_at = $1 WHERE id = $2", [new Date(Date.now() - 25 * HOUR).toISOString(), real.queued.attempt.id]);
    await real.run(2 * HOUR);
    await real.run(3 * HOUR);
    assert.deepEqual([real.calls.posts, real.calls.lists.length], [1, 2]);
    await assertMaybeSent(real.sale, real.queued);
  });
});

test("Flutterwave's documentation promises no protection against a second refund, so Neo asks once and does not search", async () => {
  const real = await realProvider("flutterwave", { post: unavailable, list: () => [] });
  for (let hour = 0; hour < 3; hour++) await real.run(hour * HOUR);
  assert.deepEqual([real.calls.posts, real.calls.lists.length], [1, 0]);
  await assertMaybeSent(real.sale, real.queued);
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

// ---- Errors of the database ----

type Fault = "before" | "after" | "twice" | "gone" | "lock lost";
/** Breaks the database at its n-th call from now on: once, two times in a row, for the rest, or only the connection that holds the lock. */
function breakDatabase(kind: Fault, at: number) {
  const real = { query: db.query, execute: db.execute, transaction: db.transaction, withAdvisoryLock: db.withAdvisoryLock };
  const inTransaction = new AsyncLocalStorage<true>(), inLock = new AsyncLocalStorage<{ isDead: boolean }>();
  const state = { calls: 0, isHit: false };
  const next = () => {
    const call = ++state.calls, lock = inLock.getStore();
    let isBad = kind === "gone" ? call >= at : call === at || (kind === "twice" && call === at + 1);
    state.isHit ||= isBad;
    if (kind === "lock lost" && lock) isBad = lock.isDead ||= isBad;
    const check = (isDone: boolean) => { if (isBad && (isDone || kind !== "after")) throw new Error("Connection terminated unexpectedly"); };
    return { before: () => check(false), after: () => check(true) };
  };
  const call = async (action: () => Promise<unknown>) => { const step = next(); step.before(); const value = await action(); step.after(); return value; };
  Object.assign(db, {
    query: (sql: string, values?: unknown[]) => call(() => real.query.call(db, sql, values)),
    execute: (sql: string, values?: unknown[]) => call(() => real.execute.call(db, sql, values)),
    transaction: async (action: (on: AppDatabase) => Promise<unknown>) => {
      if (inTransaction.getStore()) return await real.transaction.call(db, action);
      await call(async () => undefined);
      let commit!: ReturnType<typeof next>;
      const value = await real.transaction.call(db, async (on) => { const result = await inTransaction.run(true, async () => await action(on)); commit = next(); commit.before(); return result; });
      commit.after();
      return value;
    },
    withAdvisoryLock: async (key: string, action: () => Promise<unknown>) => await inLock.run(inLock.getStore() ?? { isDead: false }, async () => {
      const lock = next();
      lock.before();
      try { return await real.withAdvisoryLock.call(db, key, async () => { lock.after(); return await action(); }); }
      finally { await call(async () => undefined); }
    }),
  });
  return { state, repair: () => { for (const key of Object.keys(real)) delete (db as unknown as Record<string, unknown>)[key]; } };
}

/** A provider whose list of refunds can be searched. `isMade` says if it made the refund that it was asked for. */
function searchable(answer: Answer, isMade = true) {
  const at = Object.assign(bank(answer), { searches: 0, isMade, found: "pending" as "pending" | "succeeded" });
  at.provider.findRefund = async ({ idempotencyKey }) => {
    at.searches++;
    return at.isMade && at.sent.some((refund) => refund.key === idempotencyKey) ? { providerReference: `refund-${idempotencyKey}`, status: at.found, observedAt: new Date().toISOString(), rawPayload: {} } : undefined;
  };
  return at;
}

for (const [name, answer, kinds] of [
  ["the provider made it but gave no answer", http(503, "Service Temporarily Unavailable"), ["before", "after", "twice", "gone", "lock lost"]],
  ["the provider took it", "pending", ["before"]],
] as Array<[string, Answer, Fault[]]>) for (const kind of kinds) test(`an error at any database call of a delivery neither loses the refund nor sends it twice: ${name}, ${kind}`, async () => {
  let call = 1;
  for (; ; call++) {
    const sale = await sell("paid"), at = searchable(answer);
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    const broken = breakDatabase(kind, call);
    await work(at).catch((error: Error) => assert.match(error.message, /^Connection terminated/)).finally(broken.repair);
    if (!broken.state.isHit) break;
    assert.notEqual((await getOutboxCommand(db, queued.command.id)).status, "dead_letter", `call ${call}`);
    if ((await attemptOf(queued)).status === "reconciling" && !(await attemptOf(queued)).providerReference) {
      assert.equal((await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id)).length, 1, `call ${call}: staff are told`);
    }
    for (const later of [90_000, HOUR, 2 * HOUR]) await work(at, { later });
    const attempt = await attemptOf(queued);
    assert.deepEqual([at.sent.length, attempt.status, attempt.providerReference], [1, "reconciling", `refund-${queued.attempt.idempotencyKey}`], `call ${call}`);
    // When only the answer could not be saved, staff were told to look for this reference, and the provider's event ends it.
    const isTold = (await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id)).length === 1;
    assert.equal((await getOutboxCommand(db, queued.command.id)).status, isTold ? "reconciling" : "completed", `call ${call}`);
    if (isTold) assert.equal(answer, "pending", `call ${call}: a refund that was found needs no person`);
  }
  assert.ok(call > 25, "every call was broken once");
});

test("an error at any database call of a search does not lose what the search found, nor count it twice", async (t) => {
  for (const kind of ["before", "after", "gone"] as const) await t.test(kind, async () => {
    let call = 1;
    for (; ; call++) {
      const sale = await sell("paid"), at = searchable(http(503, "Service Temporarily Unavailable"));
      at.found = "succeeded";
      await wantsRefund(sale);
      const queued = await ask(sale, at);
      await work(at);
      const broken = breakDatabase(kind, call);
      await work(at, { later: HOUR }).catch((error: Error) => assert.match(error.message, /^Connection terminated/)).finally(broken.repair);
      if (!broken.state.isHit) break;
      assert.notEqual((await getOutboxCommand(db, queued.command.id)).status, "dead_letter", `call ${call}`);
      for (const later of [HOUR + 90_000, 2 * HOUR]) await work(at, { later });
      assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status], [1, "succeeded", "completed"], `call ${call}`);
      assert.deepEqual([await owed(sale, "psp_clearing"), (await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id)).length], [0, 0], `call ${call}`);
    }
    assert.ok(call > 40, "every call was broken once");
  });
});

test("a refund that was made at once is counted, also when that could not be saved the first time", async () => {
  const sale = await sell(), at = bank("succeeded");
  await wantsRefund(sale);
  const queued = await ask(sale, at), { execute } = db;
  let isBroken = true;
  db.execute = async (sql, values) => { if (isBroken && sql.includes("INSERT INTO payment_adjustment_evidence")) { isBroken = false; throw new Error("deadlock detected"); } return await execute.call(db, sql, values); };
  try { await work(at); } finally { delete (db as Partial<AppDatabase>).execute; }
  assert.deepEqual([isBroken, at.sent.length, (await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status], [false, 1, "succeeded", "completed"]);
  assert.deepEqual(await stateOf(sale), refunded);
});

test("a refund of a provider that Neo no longer uses is told to staff, and not looked for elsewhere", async () => {
  const at = searchable("pending"), { sale, queued } = await oldRow(at, ["processing", "dead_letter", true]);
  await db.execute("UPDATE payment_adjustment_attempts SET provider = 'flutterwave' WHERE id = $1", [queued.attempt.id]);
  await recoverStuckRefunds(db);
  await work(at);
  assert.deepEqual([at.sent.length, at.searches], [1, 0]);
  await assertMaybeSent(sale, queued);
  assert.doesNotMatch((await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id))[0]!.message, /Neo looks for it/);
});

test("the alert about a stuck refund closes when the refund ended without being sent", async () => {
  const sale = await sell(), at = bank("pending", 1);
  await wantsRefund(sale);
  const queued = await ask(sale, { ...at, provider: { ...at.provider, getRefundBalance: (currency) => ({ currency, available: Number.MAX_SAFE_INTEGER, observedAt: new Date().toISOString() }) } });
  await db.execute(`INSERT INTO financial_operations_alerts (id, alert_type, entity_type, entity_id, severity, status, message, details_json, created_at)
    VALUES ($1, 'refund_stuck', 'payment_adjustment_attempt', $2, 'critical', 'open', 'A test', '{}', $3)`, [randomUUID(), queued.attempt.id, new Date().toISOString()]);
  await work(at);
  assert.deepEqual([(await attemptOf(queued)).status, await alertsFor(sale, "refund_stuck", queued.attempt.id)], ["failed", []]);
});

test("an unclear answer about the balance is not taken for a sent refund", async () => {
  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  at.balanceError = new AmbiguousProviderError("The balance did not arrive in time.");
  await work(at);
  assert.deepEqual([(await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status], ["queued", "pending"]);
  at.balanceError = undefined;
  await work(at, { later: HOUR });
  assert.equal(at.sent.length, 1);
});

test("when the search fails, staff read why the refund is unclear and not why the search failed", async () => {
  const sale = await sell(), at = searchable("pending");
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  await workerDied(queued);
  at.provider.findRefund = async () => { throw new Error("the list does not answer"); };
  await work(at);
  assert.match((await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id))[0]!.message, /does not know if it was made: The worker stopped before the provider's answer was saved\./);
});

test("a reference that came with an unclear answer is kept", async () => {
  const sale = await sell(), at = bank("timeout");
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  assert.equal((await attemptOf(queued)).providerReference, `refund-${queued.attempt.idempotencyKey}`);
});

test("while the database stays unreachable the refund waits, and after two hours a developer is told", async () => {
  const sale = await sell(), at = searchable("pending");
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  const unreachable = async (later: number) => {
    const { withAdvisoryLock } = db;
    db.withAdvisoryLock = async (key, action) => { if (key.startsWith("payment-adjustment:")) throw new Error("remaining connection slots are reserved"); return await withAdvisoryLock.call(db, key, action) as never; };
    try { await work(at, { later }); } finally { delete (db as Partial<AppDatabase>).withAdvisoryLock; }
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status], [0, "queued", "pending"]);
    return await alertsFor(sale, "refund_stuck", queued.attempt.id);
  };
  assert.deepEqual(await unreachable(0), []);
  await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ retryingSince: new Date(Date.now() - 3 * HOUR).toISOString() }), queued.command.id]);
  const [alert] = await unreachable(HOUR);
  assert.match(alert!.message, /remaining connection slots are reserved\. Neo had not sent it when this happened, so the buyer had no money from it\. .* Neo tries again by itself/);
  at.answer = http(503, "Service Temporarily Unavailable");
  await work(at, { later: 2 * HOUR });
  assert.deepEqual((await getOutboxCommand(db, queued.command.id)).response, {}, "the two hours do not go on while Neo looks for the refund");
  await report(sale, "succeeded", { ref: `refund-${queued.attempt.idempotencyKey}` });
  assert.deepEqual(await alertsFor(sale, "refund_stuck", queued.attempt.id), [], "it closes with the refund");
});

test("a worker that lost its connection during the call still saves the reference, although another worker already told staff", async () => {
  const sale = await sell(), at = searchable("pending", false);
  await wantsRefund(sale);
  const queued = await ask(sale, at), { createRefund } = at.provider, { withAdvisoryLock, execute } = db;
  at.provider.createRefund = async (request) => {
    delete (db as Partial<AppDatabase>).withAdvisoryLock;
    await assert.rejects(deliverPaymentRefundCommand(db, queued.command, at.provider, true), /worker stopped before the provider's answer/);
    db.execute = async () => { delete (db as Partial<AppDatabase>).execute; throw new Error("Connection terminated unexpectedly"); };
    return await createRefund!.call(at.provider, request);
  };
  // The first lock is the one of the connection that dies, so it holds nothing back.
  db.withAdvisoryLock = async (key, action) => key.startsWith("payment-adjustment:") ? await action() : await withAdvisoryLock.call(db, key, action) as never;
  try { await assert.rejects(deliverPaymentRefundCommand(db, queued.command, at.provider, true), AmbiguousProviderError); }
  finally { delete (db as Partial<AppDatabase>).withAdvisoryLock; db.execute = execute; delete (db as Partial<AppDatabase>).execute; }
  assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await attemptOf(queued)).providerReference], [1, "reconciling", `refund-${queued.attempt.idempotencyKey}`]);
});

for (const hasEnded of [true, false]) test(`a worker that lost its connection does not put back a refund that another worker sent meanwhile, which ${hasEnded ? "has saved it" : "still waits for the answer"}`, async () => {
  const sale = await sell(), at = searchable(http(503, "Service Temporarily Unavailable"));
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  const slow = { ...at.provider, getRefundBalance: async (currency: "NGN") => {
    // This worker's lock is gone while it still asks for the balance, and its lease ends.
    await deliverPaymentRefundCommand(db, queued.command, at.provider, true).catch(() => undefined);
    if (!hasEnded) await workerDied(queued);
    return await at.provider.getRefundBalance!(currency);
  } } as PaymentProvider;
  const { withAdvisoryLock } = db;
  let locks = 0;
  db.withAdvisoryLock = async (key, action) => key.startsWith("payment-adjustment:") && ++locks === 1 ? await action() : await withAdvisoryLock.call(db, key, action) as never;
  try { await deliverPaymentRefundCommand(db, queued.command, slow, true).catch(() => undefined); } finally { delete (db as Partial<AppDatabase>).withAdvisoryLock; }
  assert.deepEqual([at.sent.length, (await attemptOf(queued)).status], [1, "reconciling"]);
  await work(at, { later: HOUR });
  assert.deepEqual([at.sent.length, (await attemptOf(queued)).providerReference], [1, `refund-${queued.attempt.idempotencyKey}`]);
});

// ---- The search ----

/** What somebody else does during a search. It must not have to wait until the search ends. */
const meanwhile = (action: Promise<unknown>) => Promise.race([action, new Promise<string>((resolve) => { setTimeout(resolve, 5_000, "waited for the search"); })]);

test("a reference that arrives while Neo looks for a refund stays", async () => {
  const sale = await sell(), at = searchable(http(503, "Service Temporarily Unavailable"));
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  const search = at.provider.findRefund!;
  at.provider.findRefund = async (request) => { await meanwhile(report(sale, "pending", { ref: "TRF_event", on: peer })); return await search(request); };
  await work(at, { later: HOUR });
  assert.deepEqual([(await attemptOf(queued)).providerReference, (await getOutboxCommand(db, queued.command.id)).status], ["TRF_event", "completed"]);
});

test("events and staff go on while Neo looks for a refund, and what they did stays", async () => {
  const sale = await sell(), at = searchable(http(503, "Service Temporarily Unavailable"));
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  await work(at);
  const search = at.provider.findRefund!;
  let outcome: unknown;
  at.provider.findRefund = async (request) => {
    outcome = await meanwhile(report(sale, "succeeded", { ref: `refund-${queued.attempt.idempotencyKey}`, on: peer }).then((result) => result.outcome));
    return await search(request);
  };
  await work(at, { later: HOUR });
  assert.equal(outcome, "applied");
  assert.deepEqual([(await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status], ["succeeded", "completed"]);
  assert.deepEqual(await stateOf(sale), refunded);
});

test("when a search takes longer than the worker may hold the command, the next worker takes over without an error", async (t) => {
  for (const isMade of [true, false]) await t.test(`the provider made it: ${isMade}`, async () => {
    const sale = await sell(), at = searchable(http(503, "Service Temporarily Unavailable"), isMade);
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await work(at);
    const search = at.provider.findRefund!;
    const slow = { ...at, provider: { ...at.provider, findRefund: async (request) => {
      assert.notEqual(await meanwhile(work(at, { later: HOUR + 60_000, on: peer })), "waited for the search");
      return await search(request);
    } } as PaymentProvider };
    await work(slow, { later: HOUR });
    assert.equal(at.searches, 2);
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status], [1, "reconciling", isMade ? "completed" : "pending"]);
    assert.equal((await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id)).length, isMade ? 0 : 1);
  });
});

test("one search takes at most ten seconds in total, however many pages there are", async () => {
  const other = { id: 1, status: "processed", amount: PART, currency: "NGN", merchant_note: "another" };
  const real = await realProvider("paystack", { post: unavailable, list: () => Array.from({ length: 100 }, () => other) });
  await real.run();
  const { timeout } = AbortSignal, limits: number[] = [];
  AbortSignal.timeout = (ms) => { limits.push(ms); return timeout.call(AbortSignal, ms); };
  try { await real.run(HOUR); } finally { AbortSignal.timeout = timeout; }
  assert.deepEqual([limits, real.calls.lists.length], [[10_000], 20]);
});

// ---- Refunds that earlier versions left behind ----

const OLD_ROWS = [
  ["processing", "dead_letter", true], ["processing", "reconciling", true], ["reconciling", "reconciling", true], ["reconciling", "dead_letter", true], ["queued", "dead_letter", true], ["queued", "dead_letter", false],
] as const;
/** What an earlier version left when a database error or a lost answer ended the command: nobody was told, and nothing runs. */
async function oldRow(at: Bank, [status, command, hasStarted]: typeof OLD_ROWS[number]) {
  const sale = await sell();
  await wantsRefund(sale);
  const queued = await ask(sale, at), then = new Date(Date.now() - 90 * 24 * HOUR).toISOString();
  await db.execute("UPDATE payment_adjustment_attempts SET status = $1, started_at = $2, updated_at = $3 WHERE id = $4", [status, hasStarted ? then : null, then, queued.attempt.id]);
  await db.execute("UPDATE outbox_commands SET status = $1, error_message = 'deadlock detected', updated_at = $2 WHERE id = $3", [command, then, queued.command.id]);
  if (hasStarted) at.sent.push({ amount: FULL, key: queued.attempt.idempotencyKey });
  return { sale, queued };
}

test("a refund that an earlier version left without a result goes on, and is never sent a second time", async (t) => {
  for (const row of OLD_ROWS.filter((kind) => kind[2])) for (const isMade of [true, false]) await t.test(`${row.join(", ")}, the provider made it: ${isMade}`, async () => {
    const at = searchable("pending", isMade), { sale, queued } = await oldRow(at, row);
    assert.equal(await recoverStuckRefunds(db), 1);
    await work(at);
    const attempt = await attemptOf(queued);
    assert.deepEqual([at.sent.length, at.searches, attempt.status, attempt.providerReference], [1, 1, "reconciling", isMade ? `refund-${queued.attempt.idempotencyKey}` : undefined]);
    assert.equal((await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id)).length, isMade ? 0 : 1);
    if (isMade) return;
    await work(at, { later: HOUR });
    assert.equal(at.searches, 2, "it has a whole day to be found, although it is old");
    await db.execute("UPDATE payment_adjustment_attempts SET updated_at = $1 WHERE id = $2", [new Date(Date.now() - 25 * HOUR).toISOString(), queued.attempt.id]);
    await work(at, { later: 2 * HOUR });
    await assertMaybeSent(sale, queued);
    assert.equal(await recoverStuckRefunds(db), 0, "staff know about it, so it does not start again");
  });
});

test("an old refund that was certainly never sent ends, and staff can repeat it", async () => {
  const at = searchable("pending"), { sale, queued } = await oldRow(at, ["queued", "dead_letter", false]);
  assert.equal(await recoverStuckRefunds(db), 1);
  assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await stateOf(sale)).reserves], [0, "failed", 0]);
  assert.match((await alertsFor(sale, "refund_not_sent", queued.attempt.id))[0]!.message, /an error had stopped it before it was sent \(deadlock detected\)\. Nothing went back to the buyer/);
  assert.equal(await recoverStuckRefunds(db), 0);
  assert.equal((await ask(sale, at)).duplicate, false);
  await work(at);
  assert.equal(at.sent.length, 1);
});

test("a refund that had started is not sent, also when its row says that it waits", async () => {
  const at = searchable("pending", false), { sale, queued } = await oldRow(at, ["queued", "dead_letter", true]);
  await db.execute("UPDATE outbox_commands SET status = 'retry', next_attempt_at = created_at WHERE id = $1", [queued.command.id]);
  await work(at);
  assert.deepEqual([at.sent.length, at.searches, (await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id)).length], [1, 1, 1]);
});

test("an old refund whose result arrives just before Neo takes it up stays as it is", async () => {
  const at = searchable("pending"), { sale, queued } = await oldRow(at, ["processing", "dead_letter", true]), { withAdvisoryLock } = db;
  db.withAdvisoryLock = async (key, action) => {
    delete (db as Partial<AppDatabase>).withAdvisoryLock;
    await report(sale, "succeeded", { ref: `refund-${queued.attempt.idempotencyKey}`, on: peer });
    return await withAdvisoryLock.call(db, key, action) as never;
  };
  try { assert.equal(await recoverStuckRefunds(db), 1); } finally { delete (db as Partial<AppDatabase>).withAdvisoryLock; }
  assert.deepEqual([(await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status], ["succeeded", "dead_letter"]);
});

test("the worker takes up old refunds when it starts", async () => {
  const at = searchable("pending"), { queued } = await oldRow(at, ["queued", "dead_letter", false]);
  let isDone!: () => void;
  const firstRound = new Promise<void>((resolve) => { isDone = resolve; });
  const server = createAppServer({ db, paymentProvider: at.provider, onWorkerStateChange: (isRunning) => { if (!isRunning) isDone(); }, env: { APP_ENV: "test", APP_URL: "http://localhost", PROCESS_ROLE: "worker",
    MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, RUN_LIVE_INTEGRATION_TESTS: false } });
  server.listen(0, "127.0.0.1");
  try { await firstRound; } finally { await new Promise((resolve) => { server.close(resolve); }); }
  assert.equal((await attemptOf(queued)).status, "failed");
});

test("many old refunds reach staff a few at a time, and one that cannot go on does not stop the others", async () => {
  const at = searchable("pending"), rows = [];
  for (let index = 0; index < 7; index++) rows.push(await oldRow(at, OLD_ROWS[index % 2 ? 0 : 5]!));
  const first = rows[0]!, { transaction } = db;
  let isBroken = true;
  db.transaction = async (action, options) => { if (isBroken) { isBroken = false; throw new Error("deadlock detected"); } return await transaction.call(db, action, options) as never; };
  try { assert.equal(await recoverStuckRefunds(db), 5); } finally { delete (db as Partial<AppDatabase>).transaction; }
  assert.equal((await alertsFor(first.sale, "refund_stuck", first.queued.attempt.id)).length, 1);
  assert.deepEqual([await recoverStuckRefunds(db), await recoverStuckRefunds(db)], [3, 0], "the one with the error comes again");
  assert.deepEqual([(await attemptOf(first.queued)).status, await alertsFor(first.sale, "refund_stuck", first.queued.attempt.id)], ["failed", []]);
  // A refund that runs in the normal way is not touched, and looking costs one question to the database.
  const sale = await sell();
  await wantsRefund(sale);
  const queued = await ask(sale, at), broken = breakDatabase("before", 0);
  try { assert.equal(await recoverStuckRefunds(db), 0); } finally { broken.repair(); }
  assert.deepEqual([broken.state.calls, (await attemptOf(queued)).updatedAt], [1, queued.attempt.updatedAt]);
});

// ---- The scan of operations ----

test("in blocking mode the scan does not hold back the repeat of a refund that ended as failed", async (t) => {
  const scan = async (queued: Awaited<ReturnType<typeof ask>>) => {
    const old = new Date(Date.now() - HOUR).toISOString();
    await db.execute("UPDATE payment_adjustment_attempts SET updated_at = $1 WHERE id = $2", [old, queued.attempt.id]);
    await db.execute("UPDATE outbox_commands SET updated_at = $1 WHERE id = $2", [old, queued.command.id]);
    await runOperationsConvergenceScan(db, { idempotencyKey: randomUUID(), ownerAdminId: admin.actorId, mode: "blocking" });
    return (await db.query<{ detector: string }>("SELECT detector FROM operations_convergence_cases WHERE source_id IN ($1, $2) AND status = 'open' ORDER BY detector", [queued.command.id, queued.attempt.id])).map((row) => row.detector);
  };
  for (const [how, answer, command] of [["the provider reported it", "pending", "completed"], ["the provider reported it after its answer was lost", "timeout", "reconciling"], ["the provider refused it", "refused", "dead_letter"]] as const) await t.test(how, async () => {
    const sale = await sell(), at = bank(answer);
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await work(at);
    if (answer !== "refused") await report(sale, "failed", { ref: `refund-${queued.attempt.idempotencyKey}` });
    assert.deepEqual([(await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status], ["failed", command]);
    assert.deepEqual(await scan(queued), []);
    at.answer = "pending";
    await wantsRefund(sale);
    const repeat = await ask(sale, at);
    await work(at);
    assert.deepEqual([repeat.duplicate, at.sent.length, (await attemptOf(repeat)).status], [false, 2, "reconciling"]);
  });
  for (const [status, command, found] of [["reconciling", "completed", ["missing_callback", "partial_effect"]], ["processing", "dead_letter", ["aged_command", "missing_callback"]], ["reconciling", "reconciling", ["missing_callback", "missing_callback"]]] as const) await t.test(`still found: a refund that is ${status} although its command is ${command}`, async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await db.execute("UPDATE payment_adjustment_attempts SET status = $1 WHERE id = $2", [status, queued.attempt.id]);
    await db.execute("UPDATE outbox_commands SET status = $1 WHERE id = $2", [command, queued.command.id]);
    assert.deepEqual(await scan(queued), found);
  });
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

test("a refund that Neo cannot send for a while is tried again, and ends as failed after two hours", async (t) => {
  for (const [name, fail, repair, reason] of [
    ["one failed look at the balance", (_sale, at) => { at.balanceError = new Error("Paystack balance lookup failed: Internal Server Error"); }, (_sale, at) => { at.balanceError = undefined; }, /balance lookup failed: Internal Server Error/],
    ["the provider says too many requests", (_sale, at) => { at.answer = "too many requests"; }, (_sale, at) => { at.answer = "pending"; }, /rate limit/],
    ["operations blocked refunds of this order", async (sale) => await block(sale), async (sale) => { await db.execute("UPDATE operations_effect_blocks SET status = 'released', released_at = activated_at WHERE scope_id = $1", [sale.order.id]); }, /temporarily blocked/],
  ] as Array<[string, (sale: Sale, at: Bank) => unknown, (sale: Sale, at: Bank) => unknown, RegExp]>) for (const isRepaired of [true, false]) await t.test(`${name}, repaired in time: ${isRepaired}`, async () => {
    const sale = await sell(), at = bank();
    await report(sale, "opened", { amount: PART });
    await report(sale, "lost", { amount: PART });
    const queued = await ask(sale, at);
    await fail(sale, at);
    await work(at);
    await work(at, { later: HOUR });
    const waiting = await attemptOf(queued), command = await getOutboxCommand(db, queued.command.id);
    assert.deepEqual([waiting.status, waiting.startedAt, command.status], ["queued", undefined, "pending"]);
    assert.match(waiting.failureReason!, reason);
    assert.match(waiting.failureReason!, /^Not sent yet: .*Neo tries again every 15 minutes\.$/);
    const before = at.sent.length;
    if (isRepaired) {
      await repair(sale, at);
      await work(at, { later: 2 * HOUR });
      assert.deepEqual([at.sent.length, (await attemptOf(queued)).status], [before + 1, "reconciling"]);
      return;
    }
    const { retryingSince } = command.response as { retryingSince: string };
    await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ retryingSince: new Date(Date.parse(retryingSince) - 2 * HOUR).toISOString() }), command.id]);
    await work(at, { later: 2 * HOUR });
    assert.equal((await attemptOf(queued)).status, "failed");
    const [alert] = await alertsFor(sale, "refund_not_sent", queued.attempt.id);
    assert.match(alert!.message, /Neo tried again for two hours\. Nothing went back to the buyer/);
    assert.deepEqual(await stateOf(sale), { order: "completed", payout: LEFT, seller: LEFT, reserves: 0 });
    await repair(sale, at);
    const sent = at.sent.length, repeat = await ask(sale, at);
    assert.equal(repeat.duplicate, false);
    await work(at, { later: 3 * HOUR });
    assert.equal(at.sent.length, sent + 1);
  });
  await t.test("the two hours begin again after a refund waited for a chargeback", async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ retryingSince: new Date(Date.now() - 9 * HOUR).toISOString() }), queued.command.id]);
    await report(sale, "opened", { amount: PART });
    await work(at);
    await report(sale, "won", { amount: PART });
    at.balanceError = new Error("Paystack balance lookup failed: Bad Gateway");
    await work(at, { later: HOUR });
    assert.equal((await attemptOf(queued)).status, "queued");
  });
});

async function block(sale: Sale) {
  const id = randomUUID(), now = new Date().toISOString();
  await db.execute(`INSERT INTO operations_convergence_cases (id, detector, source_type, source_id, severity, status, owner_admin_id, occurrence_count, summary, evidence_json, first_seen_at, last_seen_at, created_at, updated_at)
    VALUES ($1, 'missing_callback', 'test', $1, 'critical', 'open', $2, 1, 'A test', '{}', $3, $3, $3, $3)`, [id, admin.actorId, now]);
  await db.execute("INSERT INTO operations_effect_blocks (case_id, effect_type, scope_type, scope_id, status, activated_at, updated_at) VALUES ($1, 'payment_refund', 'order', $2, 'active', $3, $3)", [id, sale.order.id, now]);
}

test("a repeat is not sent when the refund that it repeats succeeded after all", async (t) => {
  const failedFirst = async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    const first = await ask(sale, at, PART);
    await work(at);
    await report(sale, "failed", { amount: PART, ref: `refund-${first.attempt.idempotencyKey}` });
    return { sale, at, first };
  };
  const succeed = (sale: Sale, first: Awaited<ReturnType<typeof ask>>) => report(sale, "succeeded", { amount: PART, ref: `refund-${first.attempt.idempotencyKey}` });
  for (const [name, amount] of [["for the same amount", PART], ["for another amount", 1_000_00]] as const) await t.test(name, async () => {
    const { sale, at, first } = await failedFirst();
    const repeat = await ask(sale, at, amount);
    assert.equal((await succeed(sale, first)).outcome, "applied");
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(first)).status, (await attemptOf(repeat)).status, (await stateOf(sale)).reserves], [1, "succeeded", "failed", 0]);
    const [alert] = await alertsFor(sale, "refund_not_sent", repeat.attempt.id);
    assert.equal(alert?.severity, "critical");
    assert.match(alert!.message, /an earlier refund of NGN 5000\.00 on this payment, which the provider had reported as failed, succeeded after all\. The buyer has the money of that earlier refund\. Queue a new refund only if the buyer should get more\./);
    // Staff now know it, so what they ask for next is really meant.
    await ask(sale, at, amount);
    await work(at);
    assert.deepEqual(at.sent.map((refund) => refund.amount), [PART, amount]);
  });
  await t.test("a refund of the rest after a refund that simply succeeded is sent", async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    const first = await ask(sale, at, PART);
    await work(at);
    await succeed(sale, first);
    await ask(sale, at);
    await work(at);
    assert.deepEqual(at.sent.map((refund) => refund.amount), [PART, FULL - PART]);
  });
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

// ---- An amount that Neo could not count ----

const heldReason = "Neo is checking a refund or chargeback on this payment. The payout can be sent after that.";
for (const isOldId of [false, true]) test(`while an amount that Neo could not count is open, no refund and no payout goes out, alert id ${isOldId ? "of earlier versions" : "with its event"}`, async (t) => {
  for (const isPartlyLost of [true, false]) await t.test(`a part was lost: ${isPartlyLost}`, async () => {
    const sale = await sell(), at = bank();
    if (isPartlyLost) await report(sale, "lost", { amount: PART, ref: "first" });
    const left = isPartlyLost ? LEFT : SELLER;
    assert.equal((await merchantPayoutReadSnapshot(db, sale.merchantId)).availableBalance, left);
    if (!isPartlyLost) await wantsRefund(sale);
    const queued = await ask(sale, at, 1_000_00);
    assert.equal((await report(sale, "lost", { amount: FULL + 1, ref: "second" })).outcome, "conflict");
    await db.execute("UPDATE financial_operations_alerts SET entity_id = $1 WHERE alert_type = 'payment_adjustment_conflict' AND entity_id LIKE $2 || '%'", [isOldId ? sale.payment.id : `${sale.payment.id}:event-9`, sale.payment.id]);
    await work(at);
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status], [0, "queued"]);
    assert.match((await attemptOf(queued)).failureReason!, /^Waiting: first check the amount on this payment that Neo could not count, and close its alert "payment_adjustment_conflict" under Open operations alerts\./);
    // Without the refund, the alert alone still holds the payout, on the web, in WhatsApp and before a transfer.
    await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE id = $1", [queued.command.id]);
    await db.execute("UPDATE payment_adjustment_attempts SET status = 'cancelled' WHERE id = $1", [queued.attempt.id]);
    const { releaseSettlementReserve } = await import("../src/shared/finance/ledger");
    await releaseSettlementReserve(db, { paymentId: sale.payment.id, providerCaseReference: `refund-attempt:${queued.attempt.id}`, occurredAt: new Date().toISOString() });
    await db.execute("UPDATE orders SET status = 'completed' WHERE id = $1", [sale.order.id]);
    // The page does not list a partly lost payment that is unsure.
    const shown = (await payoutLedgerForMerchant(db, sale.merchantId)).items.map(({ payout }) => [payout.status, payout.amount, payout.reason]);
    assert.deepEqual(shown, isPartlyLost ? [] : [["held", 0, heldReason]]);
    const snapshot = await merchantPayoutReadSnapshot(db, sale.merchantId);
    assert.deepEqual([snapshot.availableBalance, snapshot.heldBalance], [0, left]);
    assert.match(snapshot.waitingReason!, /^Neo is checking a refund or chargeback on one of your payments\./);
    await db.execute("UPDATE payouts SET status = 'eligible', amount = $1 WHERE order_id = $2", [left, sale.order.id]);
    const row = await db.queryOne<{ owner: string; payout: string }>("SELECT merchants.owner_user_id AS owner, payouts.id AS payout FROM merchants JOIN payouts ON payouts.recipient_id = merchants.id WHERE merchants.id = $1", [sale.merchantId]);
    await assert.rejects(queuePayoutTransfer(db, { actor: { actorType: "user", actorId: row!.owner }, payoutId: row!.payout, provider: createMockPayoutProvider(), transfersEnabled: true }), isPartlyLost ? /requires a confirmed payment/ : /checking a refund or chargeback/);
    // Closed by staff: the money moves again.
    await db.execute("UPDATE financial_operations_alerts SET status = 'resolved' WHERE alert_type = 'payment_adjustment_conflict' AND entity_id LIKE $1 || '%'", [sale.payment.id]);
    assert.deepEqual((await stateOf(sale)).payout, left);
    const after = await merchantPayoutReadSnapshot(db, sale.merchantId);
    assert.deepEqual([after.availableBalance, after.waitingReason], [left, undefined]);
    if (!isPartlyLost) await wantsRefund(sale);
    await ask(sale, at, 1_000_00);
    await work(at, { later: 2 * HOUR });
    assert.equal(at.sent.length, 1);
  });
});

test("an amount that Neo could not count on an extra payment does not hold the seller's payout", async (t) => {
  for (const status of ["lost", "succeeded"] as const) for (const isOldId of [false, true]) await t.test(`${status}, alert id ${isOldId ? "of earlier versions" : "with its event"}`, async () => {
    const sale = await sell(), extra = await payAgain(sale);
    assert.equal((await report(extra, status, { amount: FULL + 1 })).outcome, "conflict");
    assert.deepEqual(await db.query("SELECT status, amount FROM payouts WHERE order_id = $1", [sale.order.id]), [{ status: "eligible", amount: SELLER }], "a transfer that is queued stays queued");
    await db.execute("UPDATE financial_operations_alerts SET entity_id = $1 WHERE alert_type = 'payment_adjustment_conflict' AND entity_id LIKE $2 || '%'", [isOldId ? extra.payment.id : `${extra.payment.id}:event`, extra.payment.id]);
    assert.deepEqual(await stateOf(sale), { order: "completed", payout: SELLER, seller: SELLER, reserves: 0 });
    const { availableBalance, waitingReason } = await merchantPayoutReadSnapshot(db, sale.merchantId);
    assert.deepEqual([availableBalance, waitingReason], [SELLER, undefined]);
  });
  await t.test("nor does an open chargeback on it", async () => {
    const sale = await sell(), extra = await payAgain(sale);
    await report(extra, "opened");
    assert.equal((await stateOf(sale)).payout, SELLER);
    assert.equal((await merchantPayoutReadSnapshot(db, sale.merchantId)).waitingReason, undefined);
  });
});

test("a refund that failed took no money, so it holds nothing, however large it was", async (t) => {
  for (const lost of [0, PART, FULL]) await t.test(`lost before: ${lost}`, async () => {
    const sale = await sell(), left = lost === FULL ? 0 : lost ? LEFT : SELLER;
    if (lost) await report(sale, "lost", { amount: lost, ref: "first" });
    assert.equal((await report(sale, "failed", { amount: FULL + 1, ref: "by-hand" })).outcome, "applied");
    assert.deepEqual(await alertsFor(sale, "payment_adjustment_conflict"), []);
    assert.deepEqual(await stateOf(sale), { order: left ? "completed" : "refunded", payout: left, seller: left, reserves: 0 });
    assert.equal((await merchantPayoutReadSnapshot(db, sale.merchantId)).waitingReason, undefined);
  });
});

test("a chargeback that is won after everything already went back ends, and nobody waits for it", async (t) => {
  for (const how of ["a refund by Neo", "another chargeback"] as const) await t.test(how, async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    if (how === "a refund by Neo") {
      const queued = await ask(sale, at);
      await work(at);
      await report(sale, "opened");
      await report(sale, "succeeded", { ref: `refund-${queued.attempt.idempotencyKey}` });
    } else {
      await report(sale, "opened");
      await report(sale, "lost", { ref: "another" });
    }
    assert.equal((await stateOf(sale)).reserves, 1);
    assert.equal((await merchantPayoutReadSnapshot(db, sale.merchantId)).waitingReason, undefined, "a refunded payment pays nothing out, so there is nothing to wait for");
    assert.equal((await report(sale, "won")).outcome, "applied");
    assert.deepEqual(await stateOf(sale), refunded);
    assert.deepEqual(await alertsFor(sale, "payment_adjustment_conflict"), []);
  });
});

test("a chargeback that is lost after everything already went back ends too, and staff check it", async (t) => {
  for (const [name, other, reserves] of [["all of it was gone", FULL, 0], ["a part was left", FULL - PART, 1]] as const) await t.test(name, async () => {
    const sale = await sell();
    await report(sale, "opened");
    await report(sale, "lost", { amount: other, ref: "another" });
    assert.equal((await stateOf(sale)).reserves, 1);
    const before = await owed(sale, "merchant_payable%");
    assert.equal((await report(sale, "lost")).outcome, "conflict");
    assert.deepEqual([(await stateOf(sale)).reserves, await owed(sale, "merchant_payable%")], [reserves, before], "a reserve that still holds money stays until staff have looked");
    assert.equal((await alertsFor(sale, "payment_adjustment_conflict")).length, 1);
  });
});

test("the reserve of a loss that Neo could not count ends when the rest of the payment goes back another way", async (t) => {
  for (const isOpenAgain of [false, true]) await t.test(`the chargeback opened again: ${isOpenAgain}`, async () => {
    const sale = await sell();
    await report(sale, "opened");
    await report(sale, "lost", { amount: PART, ref: "another" });
    assert.equal((await report(sale, "lost")).outcome, "conflict");
    assert.equal((await stateOf(sale)).reserves, 1);
    if (isOpenAgain) await report(sale, "opened", { amount: PART });
    assert.equal((await report(sale, "succeeded", { amount: FULL - PART, ref: "by-hand" })).outcome, "applied");
    assert.deepEqual(await stateOf(sale), { ...refunded, reserves: isOpenAgain ? 1 : 0 });
  });
});

// ---- Staff settle a refund without a result ----

type Queued = Awaited<ReturnType<typeof ask>>;
/** A refund that Neo asked for `hours` ago. The provider answered with an error, and no event came. */
async function noResult({ amount, hours = 25, target }: { amount?: number; hours?: number; target?: Pick<Sale, "payment"> } = {}) {
  const sale = await sell(), at = bank(http(503, "Service Unavailable"));
  if (!target) await wantsRefund(sale);
  const queued = await ask(target ?? sale, at, amount);
  await work(at);
  assert.equal(at.sent.length, 1);
  await askedAgo(queued, hours);
  return { sale, at, queued, amount: queued.attempt.amount };
}
/** The reference that this refund has at the provider. No two refunds share one. */
const refOf = (queued: Queued) => `R-${queued.attempt.id}`;
const askedAgo = (queued: Queued, hours: number) => db.execute("UPDATE payment_adjustment_attempts SET started_at = $1 WHERE id = $2", [new Date(Date.now() - hours * HOUR).toISOString(), queued.attempt.id]);
/** What the provider says when Neo asks about a reference. */
const knows = (at: Bank, sale: Pick<Sale, "payment">, amount: number, answer: Partial<PaymentRefundStatusResult> = {}) => {
  at.provider.getRefundStatus = ({ providerReference, idempotencyKey }) => ({ providerReference, status: "pending", amount, currency: "NGN", observedAt: new Date().toISOString(), rawPayload: {}, ...answer,
    details: { note: idempotencyKey, ...(answer.details ?? { transactionId: "tx-1", paymentReference: sale.payment.providerReference }) } });
};
const settle = (queued: Queued, at: { provider: PaymentProvider }, answer: "found" | "absent", { reference = refOf(queued), note = "I looked in the dashboard.", actor = admin as { actorType: "admin"; actorId: string }, on = db } = {}) =>
  settleMaybeSentRefund(on, { actor, attemptId: queued.attempt.id, provider: at.provider, answer, reference: answer === "found" ? reference : undefined, note });
/** Everything that a refused answer may not change. */
const everything = async (sale: Pick<Sale, "payment">) => JSON.stringify(await Promise.all([
  "SELECT * FROM payment_adjustment_attempts WHERE payment_id = $1 ORDER BY id", "SELECT * FROM payment_adjustment_evidence WHERE payment_id = $1 ORDER BY id", "SELECT * FROM settlement_reserve_lots WHERE payment_id = $1 ORDER BY id",
  "SELECT * FROM financial_operations_alerts WHERE entity_id LIKE $1 || '%' OR entity_id IN (SELECT id FROM payment_adjustment_attempts WHERE payment_id = $1) ORDER BY id", "SELECT * FROM outbox_commands WHERE aggregate_id = $1 ORDER BY id",
  "SELECT id FROM financial_journal_transactions WHERE source_id = $1 ORDER BY id", "SELECT COUNT(*) FROM audit_logs WHERE $1 <> ''", "SELECT * FROM orders WHERE id = (SELECT order_id FROM payments WHERE id = $1)",
].map((sql) => db.query(sql, [sale.payment.id]))));
const refuses = async (sale: Pick<Sale, "payment">, action: () => Promise<unknown>, reason: RegExp) => {
  const before = await everything(sale);
  await assert.rejects(action(), reason);
  assert.equal(await everything(sale), before, "nothing was changed");
};
const auditsOf = async (queued: Queued) => (await db.query<{ action: string; after_snapshot: string }>("SELECT action, after_snapshot FROM audit_logs WHERE entity_id = $1 AND action IN ('payment.refund_found_by_staff', 'payment.refund_not_at_provider')", [queued.attempt.id]));
/** An event as the provider sends it. */
const say = (sale: Pick<Sale, "payment">, status: "pending" | "succeeded" | "failed", { amount = PART, ref = randomUUID() as string, on = db } = {}) =>
  processPaymentAdjustmentEvent(on, { provider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: sale.payment.providerReference, providerCaseReference: ref, adjustmentType: "refund", status, amount, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } });
/** What happens some hours from now. */
const inHours = async (hours: number, action: () => Promise<unknown>) => { const { now } = Date; Date.now = () => now() + hours * HOUR; try { await action(); } finally { Date.now = now; } };
const afterAll = (sale: Sale, queued: Queued) => alertsFor(sale, "refund_made_after_all", queued.attempt.id);

test("staff give the reference of a refund that is at the provider, and Neo goes on with its result", async (t) => {
  for (const [status, expected, reserves] of [["pending", "reconciling", 1], ["succeeded", "succeeded", 0], ["failed", "failed", 0]] as const) await t.test(status, async () => {
    // This works at once, not only after a day.
    const { sale, at, queued, amount } = await noResult({ amount: PART, hours: 0 });
    knows(at, sale, amount, { status });
    await settle(queued, at, "found", { reference: ` ${refOf(queued)} ` });
    const attempt = await attemptOf(queued);
    assert.deepEqual([attempt.status, attempt.providerReference, (await stateOf(sale)).reserves], [expected, refOf(queued), reserves]);
    assert.deepEqual(await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id), []);
    const audits = await auditsOf(queued);
    assert.deepEqual(audits.map((audit) => audit.action), ["payment.refund_found_by_staff"]);
    assert.deepEqual([JSON.parse(audits[0]!.after_snapshot).note, JSON.parse(audits[0]!.after_snapshot).reference], ["I looked in the dashboard.", refOf(queued)]);
    await refuses(sale, () => settle(queued, at, "found"), /no longer waits for an answer: it is (reconciling|succeeded|failed), and its reference at the provider is R-[0-9a-f-]+\. Nothing was changed\./);
    await work(at, { later: HOUR });
    assert.equal(at.sent.length, 1, "it is never sent again");
    // The event of the same refund comes as well, and a poll works for one that was pending.
    if (status === "pending") { knows(at, sale, amount, { status: "succeeded" }); await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider: at.provider, note: "Later." }); }
    if (status !== "failed") {
      assert.equal((await report(sale, "succeeded", { amount: PART, ref: refOf(queued) })).outcome, "observed");
      assert.equal(await owed(sale, "psp_clearing"), PART - FULL, "it is counted once");
    }
  });
  await t.test("on an extra payment", async () => {
    const other = await sell(), extra = await payAgain(other), { queued, at } = await noResult({ target: extra });
    knows(at, extra, FULL, { status: "succeeded", details: { transactionId: "tx-extra" } });
    await settle(queued, at, "found");
    assert.deepEqual([(await attemptOf(queued)).status, await owed(extra, "buyer_refund_payable")], ["succeeded", 0]);
    assert.deepEqual(await stateOf(other), { order: "completed", payout: SELLER, seller: SELLER, reserves: 0 });
  });
  await t.test("after the worker stopped during the call and none took over", async () => {
    const { sale, at, queued, amount } = await noResult({ amount: PART });
    await workerDied(queued);
    knows(at, sale, amount, { status: "succeeded" });
    await settle(queued, at, "found");
    assert.equal((await attemptOf(queued)).status, "succeeded");
  });
});

test("Neo refuses a reference that is not this refund, and says why", async (t) => {
  const { sale, at, queued, amount } = await noResult({ amount: PART });
  const others = await noResult({ amount: PART });
  knows(others.at, others.sale, PART); await settle(others.queued, others.at, "found", { reference: "R-other" });
  assert.equal((await say(others.sale, "succeeded", { ref: "R-event", amount: 1 })).outcome, "conflict");
  // Two events that Neo tied to no refund: a failure on another payment, and a success on this one.
  for (const [on, status, ref] of [[others.sale, "failed", "R-failed"], [sale, "succeeded", "R-succeeded"]] as const) await db.execute(
    `INSERT INTO payment_adjustment_evidence (${(await evidenceColumns()).join(", ")}) SELECT ${(await evidenceColumns()).map((name) => name === "id" || name === "provider_event_id" ? `$1 || '${name}'` : name === "payment_id" ? "$2" : name === "provider_status" ? "$3" : name === "outcome" ? "'observed'" : name === "provider_case_reference" ? "$4" : name === "payment_adjustment_attempt_id" ? "NULL" : name).join(", ")}
     FROM payment_adjustment_evidence WHERE provider_case_reference = 'R-event'`, [randomUUID(), on.payment.id, status, ref]);
  for (const [name, answer, reason, input] of [
    ["the provider does not know it", { status: "not_found" }, /did not take the reference R-[0-9a-f-]+: the provider does not know it\. Nothing was changed\./],
    ["another refund is answered", { providerReference: "R-9" }, /another refund \(R-9\)/],
    ["the note of another refund", { details: { transactionId: "tx-1", note: "payment:other:refund:1:v1" } }, /does not have the note of this one/],
    ["no note, as a refund that somebody made in the dashboard", { details: { transactionId: "tx-1", note: undefined } }, /has no note, and Neo sends one with every refund, so somebody else made it/],
    ["a currency that Neo does not know", { currency: undefined, details: { transactionId: "tx-1", currency: "USD" } }, /is in USD, and this one is in NGN/],
    ["another amount", { amount: PART + 1 }, /is for NGN 5000\.01, and this one is for NGN 5000\.00/],
    ["another amount, only in the details", { amount: undefined, details: { amount: 1, transactionId: "tx-1" } }, /is for NGN 0\.01/],
    ["no amount", { amount: undefined }, /did not say its amount/],
    ["another currency", { currency: "GHS" }, /is in GHS, and this one is in NGN/],
    ["another transaction on the same link", { details: { transactionId: "tx-2", paymentReference: sale.payment.providerReference } }, /for another payment/],
    ["another payment, named by its reference", { details: { paymentReference: "other" } }, /for another payment/],
    ["no payment", { details: {} }, /did not say which payment/],
    ["Neo has it for another refund", {}, /already has it for another refund/, { reference: "R-other" }],
    ["Neo has it from a failure on another payment", {}, /already has it for another refund/, { reference: "R-failed" }],
    ["Neo has it from a success on this payment", {}, /already has it for another refund/, { reference: "R-succeeded" }],
    ["Neo has it from an event", {}, /already has it for another refund/, { reference: "R-event" }],
    ["no reference", {}, /reference of the refund is required/, { reference: " " }],
    ["no note", {}, /Note about what the provider showed is required/, { note: " " }],
  ] as Array<[string, Partial<PaymentRefundStatusResult>, RegExp, { reference?: string; note?: string }?]>) await t.test(name, async () => {
    knows(at, sale, amount, answer);
    await refuses(sale, () => settle(queued, at, "found", input), reason);
  });
  await t.test("the provider does not answer", async () => {
    at.provider.getRefundStatus = () => { throw new Error("Paystack refund status failed: Bad Gateway"); };
    await refuses(sale, () => settle(queued, at, "found"), /could not check it with the provider now \(Paystack refund status failed: Bad Gateway\)/);
  });
  await t.test("without the right role, and with another provider", async () => {
    knows(at, sale, amount);
    const support = await createUser(db, { phoneNumber: "+2348033333399", roles: ["support_admin"] });
    for (const answer of ["found", "absent"] as const) {
      await refuses(sale, () => settle(queued, at, answer, { actor: { actorType: "admin", actorId: support.id } }), /admin access is required/);
      await refuses(sale, () => settle(queued, { provider: { ...at.provider, name: "paystack" } }, answer), /different provider/);
    }
  });
  await t.test("the right one is still taken after that", async () => {
    knows(at, sale, amount, { details: { transactionId: "tx-1", note: queued.attempt.idempotencyKey } });
    await settle(queued, at, "found");
    assert.equal((await attemptOf(queued)).providerReference, refOf(queued));
  });
});

test("staff say that the provider has no such refund, and the money, the order and the payout go on", async (t) => {
  await t.test("a refund can be queued again and is sent once more", async () => {
    const { sale, at, queued } = await noResult();
    await settle(queued, at, "absent");
    const attempt = await attemptOf(queued);
    assert.deepEqual([attempt.status, attempt.failureReason], ["failed", "Staff checked with the provider: it has no such refund."]);
    assert.deepEqual(await stateOf(sale), { order: "refund_requested", payout: 0, seller: SELLER, reserves: 0 });
    assert.deepEqual(await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id), []);
    assert.equal((await getOutboxCommand(db, queued.command.id)).status, "cancelled");
    assert.deepEqual((await auditsOf(queued)).map((audit) => [audit.action, JSON.parse(audit.after_snapshot).note]), [["payment.refund_not_at_provider", "I looked in the dashboard."]]);
    for (const answer of ["absent", "found"] as const) await refuses(sale, () => settle(queued, at, answer), /no longer waits for an answer: it is failed\. Nothing was changed\./);
    at.answer = "pending";
    const again = await ask(sale, at);
    assert.equal(again.duplicate, false);
    await work(at);
    assert.equal(at.sent.length, 2);
    await say(sale, "succeeded", { amount: FULL, ref: `refund-${again.attempt.idempotencyKey}` });
    assert.deepEqual([await stateOf(sale), await owed(sale, "psp_clearing")], [refunded, 0]);
    assert.deepEqual(await afterAll(sale, queued), [], "nothing speaks of the first one");
  });
  await t.test("an order that only waited for this refund goes back, and the seller can be paid", async () => {
    const { sale, at, queued } = await noResult({ amount: 1_000_00 });
    await db.execute("UPDATE orders SET status = 'completed' WHERE id = $1", [sale.order.id]);
    await report(sale, "opened");
    await report(sale, "lost", { amount: PART });
    assert.equal((await stateOf(sale)).order, "disputed");
    await settle(queued, at, "absent");
    assert.deepEqual(await stateOf(sale), { order: "completed", payout: LEFT, seller: LEFT, reserves: 0 });
  });
  await t.test("an extra payment stays held for the buyer", async () => {
    const other = await sell(), extra = await payAgain(other), { queued, at } = await noResult({ target: extra });
    await settle(queued, at, "absent");
    assert.deepEqual([(await attemptOf(queued)).status, await owed(extra, "buyer_refund_payable")], ["failed", FULL]);
    assert.deepEqual(await stateOf(other), { order: "completed", payout: SELLER, seller: SELLER, reserves: 0 });
  });
});

test("Neo refuses to end a refund while the provider can still have it", async (t) => {
  await t.test("within a day after the call", async () => {
    const { sale, at, queued } = await noResult({ hours: 23.9 });
    await refuses(sale, () => settle(queued, at, "absent"), /too early to say that the provider has no such refund.*Nothing was changed/);
  });
  await t.test("without a note", async () => {
    const { sale, at, queued } = await noResult();
    await refuses(sale, () => settle(queued, at, "absent", { note: "" }), /Note about what the provider showed is required/);
  });
  await t.test("when its reference is known", async () => {
    const { sale, at, queued } = await noResult();
    await db.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1 WHERE id = $2", [refOf(queued), queued.attempt.id]);
    await refuses(sale, () => settle(queued, at, "absent"), /its reference at the provider is R-/);
  });
  await t.test("when it was not sent yet", async () => {
    const sale = await sell(), at = bank();
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await db.execute("UPDATE payment_adjustment_attempts SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = $1", [queued.attempt.id]);
    await refuses(sale, () => settle(queued, at, "absent"), /it is queued/);
  });
  await t.test("when the provider reported it as pending without a reference", async () => {
    const { sale, at, queued } = await noResult({ amount: PART });
    await say(sale, "pending", { ref: `no-reference:${sale.payment.providerReference}` });
    assert.equal((await attemptOf(queued)).providerReference, undefined);
    await refuses(sale, () => settle(queued, at, "absent"), /too early/);
  });
  await t.test("when the last search finds it, or fails", async () => {
    const { sale, at, queued, amount } = await noResult();
    const searches = new Array<unknown>();
    at.provider.findRefund = async (request) => { searches.push(request); return { providerReference: "R-7", status: "succeeded", observedAt: new Date().toISOString(), rawPayload: {} }; };
    await refuses(sale, () => settle(queued, at, "absent"), /the provider does have this refund: its reference is R-7\. Nothing was changed/);
    assert.deepEqual(searches, [{ idempotencyKey: queued.attempt.idempotencyKey, amount, currency: "NGN", startedAt: (await attemptOf(queued)).startedAt }]);
    at.provider.findRefund = async () => { throw new Error("Paystack refund list failed: Bad Gateway"); };
    await refuses(sale, () => settle(queued, at, "absent"), /that search failed: Paystack refund list failed: Bad Gateway\. Nothing was changed\. Try again later\. If it fails again, look for the note payment:\S+ at the provider yourself: if the refund is there, enter its reference here\. If it is not there, ask a developer\. The money stays on hold until then\./);
    at.provider.findRefund = async () => undefined;
    await settle(queued, at, "absent");
    assert.equal((await attemptOf(queued)).status, "failed");
  });
});

/** A refund that staff ended, because the provider did not have it. */
const ended = async (amount = PART) => { const made = await noResult({ amount: amount === FULL ? undefined : amount }); await settle(made.queued, made.at, "absent"); made.at.answer = "pending"; return made; };
type Shown = { id: string; message: string; facts?: { left: number; isTooMuch: boolean; isEndedRefund: boolean }; waitsFor?: string; isOwnRefund?: boolean; stillOpen?: string };
/** Neo sent the ended refund and a repeat, and the event does not say which one it is about. */
const WHICH = "payment_adjustment_conflict";
/** What staff see on the page, and an answer to it. */
const alertOf = async (sale: Sale, type: string) => (await paymentAdjustmentOperationsPage(db)).alerts.filter((alert) => alert.alert_type === type && String(alert.entity_id).startsWith(sale.payment.id)).at(-1) as undefined | Shown;
const answer = async (sale: Sale, type: string, decision: "count" | "close" | "leave") => { const alert = (await alertOf(sale, type))!; await decideChargedTwice(db, { actor: admin, alertId: alert.id, decision, left: alert.facts?.left, note: "Checked." }); return alert; };

test("a refund that staff ended succeeds after all: it is counted once, a waiting repeat stops, and staff get a critical alert", async (t) => {
  for (const again of [PART, 1_000_00]) await t.test(`a repeat of ${again / 100} waits`, async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, again);
    const event = { ref: `TRF_${queued.attempt.id}` };
    assert.equal((await say(sale, "succeeded", event)).outcome, "applied");
    assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status], ["succeeded", "queued"]);
    const [alert] = await afterAll(sale, queued);
    assert.equal(alert?.severity, "critical");
    assert.match(alert!.message, /has the refund of NGN 5000\.00 on payment .* after all \(TRF_[0-9a-f-]+\), although staff had recorded that it does not\. It succeeded, and Neo counted it once\. The repeat that waits is not sent\./);
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, (await stateOf(sale)).reserves, await owed(sale, "psp_clearing")], [1, "failed", 0, PART - FULL]);
    assert.match((await alertsFor(sale, "refund_not_sent", repeat.attempt.id))[0]!.message, /an earlier refund of NGN 5000\.00 on this payment, which staff had recorded as not made, succeeded after all\. The buyer has the money/);
    assert.equal((await say(sale, "succeeded", event)).outcome, "observed", "a second event of the same refund");
    assert.equal(await owed(sale, "psp_clearing"), PART - FULL);
  });
  await t.test("no repeat was queued", async () => {
    const { sale, queued } = await ended();
    await say(sale, "succeeded");
    assert.equal((await attemptOf(queued)).status, "succeeded");
    assert.match((await afterAll(sale, queued))[0]!.message, /Do not refund it again\./);
  });
  await t.test("everything was refunded, and the seller gets nothing", async () => {
    const { sale } = await ended(FULL);
    await say(sale, "succeeded", { amount: FULL });
    assert.deepEqual(await stateOf(sale), refunded);
  });
  await t.test("the repeat was already sent: both count, each once, in any order", async () => {
    for (const isFirstFirst of [true, false]) {
      const { sale, at, queued } = await ended(), repeat = await ask(sale, at, PART);
      await work(at);
      assert.equal(at.sent.length, 2);
      const first = { ref: `TRF_${queued.attempt.id}` }, second = { ref: `refund-${repeat.attempt.idempotencyKey}` };
      const outcomes = [];
      for (const event of isFirstFirst ? [first, second] : [second, first]) outcomes.push((await say(sale, "succeeded", event)).outcome);
      const what = `first first ${isFirstFirst}`;
      assert.deepEqual([outcomes, (await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).payout], [isFirstFirst ? ["conflict", "applied"] : ["applied", "conflict"], "failed", PART - FULL, 0], "Neo does not count the first one by itself");
      await answer(sale, WHICH, "count");
      assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status, await owed(sale, "psp_clearing")], ["succeeded", "succeeded", 2 * PART - FULL], what);
      const alerts = await afterAll(sale, queued);
      assert.ok(alerts.some((alert) => alert.severity === "critical" && /Neo also asked for a refund of NGN 5000\.00 after that, so the buyer can get the money twice/.test(alert.message)), what);
    }
  });
  for (const [name, end] of [
    ["staff end the repeat as well", async (_sale, at, repeat) => { await askedAgo(repeat, 25); await settle(repeat, at, "absent"); return "failed"; }],
    ["the repeat succeeds", async (sale) => { await say(sale, "succeeded", { ref: `TRF_second_${sale.payment.id}` }); return "succeeded"; }],
    ["staff find the repeat", async (sale, at, repeat) => { knows(at, sale, PART, { status: "failed" }); await settle(repeat, at, "found", { reference: `TRF_second_${sale.payment.id}` }); return "failed"; }],
  ] as Array<[string, (sale: Sale, at: Bank, repeat: Queued) => Promise<string>]>) await t.test(`the repeat got no answer either, the first one failed, and then ${name}`, async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, PART);
    at.answer = http(503, "Service Unavailable");
    await work(at);
    await say(sale, "failed", { ref: `TRF_first_${sale.payment.id}` });
    assert.deepEqual([(await attemptOf(repeat)).status, (await stateOf(sale)).reserves], ["reconciling", 1], "the first failure does not end the repeat");
    const expected = await end(sale, at, repeat);
    assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status, (await stateOf(sale)).reserves, await owed(sale, "psp_clearing")], ["failed", expected, 0, expected === "succeeded" ? PART - FULL : -FULL]);
  });
  for (const isTwice of [true, false]) await t.test(`the repeat's failure went to no refund${isTwice ? " on a payment that was charged twice" : ""}, and staff give its reference`, async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, PART), ref = `TRF_repeat_${sale.payment.id}`;
    at.answer = http(503, "Service Unavailable");
    await work(at);
    if (isTwice) await confirm(sale.payment, "tx-2");
    assert.equal((await say(sale, "failed", { ref })).outcome, isTwice ? "observed" : "applied");
    assert.deepEqual([(await attemptOf(repeat)).status, (await attemptOf(queued)).providerReference], ["reconciling", undefined]);
    for (const note of [undefined, queued.attempt.idempotencyKey]) {
      knows(at, sale, PART, { status: "failed", details: { transactionId: "tx-1", note } });
      await refuses(sale, () => settle(repeat, at, "found", { reference: ref }), note ? /does not have the note of this one/ : /has no note, .* Nothing was changed\./);
    }
    knows(at, sale, PART, { status: "failed", details: { transactionId: "tx-1", note: repeat.attempt.idempotencyKey } });
    await settle(repeat, at, "found", { reference: ref });
    assert.deepEqual([(await attemptOf(repeat)).status, (await attemptOf(repeat)).providerReference, (await attemptOf(queued)).status, (await attemptOf(queued)).providerReference, (await stateOf(sale)).reserves], ["failed", ref, "failed", undefined, 0]);
  });
  await t.test("staff count a refund that is not the ended one, which the provider had reported as failed", async () => {
    const { sale, queued } = await ended();
    await say(sale, "failed", { ref: `TRF_first_${sale.payment.id}` });
    await processPaymentAdjustmentEvent(db, { provider: "mock", countedByStaff: true, actor: admin, event: { kind: "adjustment", eventId: randomUUID(), providerReference: sale.payment.providerReference, providerCaseReference: `TRF_other_${sale.payment.id}`, adjustmentType: "refund", status: "succeeded", amount: PART, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } });
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing")], ["failed", PART - FULL]);
    await say(sale, "succeeded", { ref: `TRF_first_${sale.payment.id}` });
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing")], ["succeeded", 2 * PART - FULL], "and the first one still counts if it succeeds later");
  });
  await t.test("a failure that does not say which one it is about does not end the repeat", async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, PART);
    await work(at);
    await say(sale, "failed", { ref: "unknown" });
    assert.deepEqual([(await attemptOf(repeat)).status, (await attemptOf(queued)).status, (await stateOf(sale)).reserves], ["reconciling", "failed", 1]);
    await say(sale, "failed", { ref: `refund-${repeat.attempt.idempotencyKey}` });
    assert.deepEqual([(await attemptOf(repeat)).status, (await stateOf(sale)).reserves], ["failed", 0]);
  });
  for (const decision of ["count", "close"] as const) await t.test(`the repeat was already counted from the provider's answer, an event does not say which one it is, and staff ${decision}`, async () => {
    const { sale, at, queued } = await ended(), event = { ref: "TRF_which" };
    at.answer = "succeeded";
    await ask(sale, at, PART);
    await work(at);
    assert.equal((await say(sale, "succeeded", event)).outcome, "conflict");
    const alert = (await alertOf(sale, WHICH))!;
    assert.match(alert.message, /Neo sent more than one refund on this payment, and the provider did not say which one this is about\. .* Neo already counted a refund of NGN 5000\.00/);
    assert.deepEqual([alert.facts!.isEndedRefund, alert.waitsFor, (await stateOf(sale)).payout, await owed(sale, "psp_clearing")], [true, undefined, 0, PART - FULL]);
    await answer(sale, WHICH, decision);
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), await alertOf(sale, WHICH)], decision === "count" ? ["succeeded", 2 * PART - FULL, undefined] : ["failed", PART - FULL, undefined]);
  });
  await t.test("more came back than was left", async () => {
    const { sale, at, queued } = await ended(FULL), repeat = await ask(sale, at);
    await work(at);
    await say(sale, "succeeded", { amount: FULL, ref: `refund-${repeat.attempt.idempotencyKey}` });
    assert.equal((await say(sale, "succeeded", { amount: FULL })).outcome, "conflict");
    assert.equal((await answer(sale, WHICH, "count")).facts!.left, 0);
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale), await owed(sale, "psp_clearing"), await owed(sale, "buyer_refund_payable")], ["succeeded", refunded, FULL, -FULL]);
    assert.equal((await alertsFor(sale, "refund_exceeded_payment")).length, 1);
  });
  await t.test("the provider first reports it as pending", async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, PART);
    await say(sale, "pending", { ref: `TRF_${queued.attempt.id}` });
    assert.match((await afterAll(sale, queued))[0]!.message, /Its result is not known yet\. .* new refunds of this payment wait\. The repeat that waits is not sent\./);
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status], [1, "failed"]);
    assert.match((await alertsFor(sale, "refund_not_sent", repeat.attempt.id))[0]!.message, /which staff had recorded as not made, is at the provider after all\. Wait for the result/);
    await say(sale, "succeeded", { ref: `TRF_${queued.attempt.id}` });
    assert.deepEqual([(await attemptOf(queued)).status, (await afterAll(sale, queued)).length], ["succeeded", 1], "the alert that its result is not known is closed");
  });
  await t.test("a refund of another amount is not this one", async () => {
    const { sale, queued } = await ended();
    assert.equal((await say(sale, "succeeded", { amount: 1_000_00 })).outcome, "applied");
    assert.deepEqual([(await attemptOf(queued)).status, await afterAll(sale, queued)], ["failed", []]);
  });
  await t.test("the link was charged twice, so staff say which charge it is about", async () => {
    const { sale, at, queued } = await ended();
    await confirm(sale.payment, "tx-2");
    const repeat = await ask(sale, at, PART);
    assert.equal((await say(sale, "succeeded")).outcome, "conflict");
    const question = await db.queryOne<{ id: string; message: string }>("SELECT id, message FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_held' AND entity_id LIKE $1 || ':%' AND status = 'open'", [sale.payment.id]);
    assert.match(question!.message, /staff recorded that the provider has no such refund\. If this is that refund, choose "Count it against the order", or /);
    await decideChargedTwice(db, { actor: admin, alertId: question!.id, decision: "count", note: "It is Neo's own refund." });
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await attemptOf(repeat)).status, (await afterAll(sale, queued)).length, await owed(sale, "psp_clearing")], [1, "succeeded", "failed", 1, PART - FULL]);
  });

  await t.test("the link was charged twice and only a part is left: staff count that part once", async () => {
    const { sale, queued } = await ended(), event = { ref: `TRF_${queued.attempt.id}` };
    assert.equal((await report(sale, "lost", { amount: FULL - 1_000_00, ref: `big-${queued.attempt.id}` })).outcome, "applied");
    await confirm(sale.payment, "tx-2");
    assert.equal((await say(sale, "succeeded", event)).outcome, "conflict");
    const alert = await answer(sale, "payment_adjustment_held", "count");
    assert.ok(alert.facts!.isTooMuch);
    assert.match(alert.message, /or "The buyer got it: count what is left" if the page shows that instead\./);
    assert.deepEqual([(await attemptOf(queued)).status, (await afterAll(sale, queued)).length, await owed(sale, "psp_clearing")], ["succeeded", 1, 0]);
    assert.equal((await say(sale, "succeeded", event)).outcome, "observed", "a second event of the same refund");
    assert.deepEqual([await owed(sale, "psp_clearing"), await alertsFor(sale, "refund_exceeded_payment")], [0, []]);
  });
  for (const [amount, lost, counted] of [[4_000_00, 0, 4_000_00], [4_000_00, FULL - 1_000_00, 1_000_00]] as const) for (const decision of ["count", "close"] as const) await t.test(`the provider names it with another amount, ${lost ? "a part is left" : "all of it is left"}, and staff ${decision}`, async () => {
    const { sale, queued } = await ended(), event = { ref: `TRF_${queued.attempt.id}` };
    if (lost) await report(sale, "lost", { amount: lost, ref: `big-${queued.attempt.id}` });
    await say(sale, "pending", event);
    assert.equal((await say(sale, "succeeded", { ...event, amount })).outcome, "conflict");
    if (decision === "close") {
      // That refund is open again, so closing would forget the money. After its result staff can close the alert.
      await refuses(sale, () => answer(sale, "payment_adjustment_conflict", "close"), /names Neo's own refund here, and that refund has no other result yet/);
      await say(sale, "failed", event);
      assert.equal((await attemptOf(queued)).status, "failed");
      await answer(sale, "payment_adjustment_conflict", "close");
      return assert.deepEqual([await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], [lost - FULL, 0]);
    }
    const alert = await answer(sale, "payment_adjustment_conflict", decision), gone = lost + counted;
    assert.equal(alert.facts!.isTooMuch, lost > 0);
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], ["succeeded", gone - FULL, 0]);
    assert.equal((await say(sale, "succeeded", { ...event, amount })).outcome, "conflict");
    assert.equal((await alertOf(sale, "payment_adjustment_conflict"))!.facts, undefined, "it is counted, so it can only be closed");
    await answer(sale, "payment_adjustment_conflict", "close");
    assert.equal((await say(sale, "succeeded", event)).outcome, "observed");
    assert.equal(await owed(sale, "psp_clearing"), gone - FULL);
  });
  await t.test("staff count it while a repeat of another amount waits without a result: they settle the repeat first", async () => {
    const { sale, at, queued } = await ended();
    await confirm(sale.payment, "tx-2");
    at.answer = http(503, "Service Unavailable");
    const repeat = await ask(sale, at, 1_000_00);
    await work(at);
    await askedAgo(repeat, 25);
    assert.equal((await say(sale, "succeeded")).outcome, "conflict");
    await refuses(sale, () => answer(sale, "payment_adjustment_held", "count"), /Poll it first, or if it has no reference, answer the form of that refund on this page\./);
    await settle(repeat, at, "absent");
    await answer(sale, "payment_adjustment_held", "count");
    assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status, await owed(sale, "psp_clearing")], ["succeeded", "failed", PART - FULL]);
  });
  await t.test("a wrong amount came while Neo still waited, and staff can count it after they ended the refund", async () => {
    const { sale, at, queued } = await noResult({ amount: PART });
    assert.equal((await say(sale, "succeeded", { amount: 4_000_00 })).outcome, "conflict");
    for (const decision of ["count", "close"] as const) await refuses(sale, () => answer(sale, "payment_adjustment_conflict", decision), /Neo's own refund of this payment is still waiting for an answer/);
    await settle(queued, at, "absent");
    await answer(sale, "payment_adjustment_conflict", "count");
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], ["succeeded", 4_000_00 - FULL, 0]);
  });
  await t.test("Neo learns only after an uncounted amount that it is about the ended refund, and still counts it once", async () => {
    const { sale, queued } = await ended(), event = { ref: `TRF_${queued.attempt.id}` };
    await report(sale, "lost", { amount: FULL - 1_000_00, ref: `big-${queued.attempt.id}` });
    assert.equal((await say(sale, "succeeded", { ...event, amount: 4_000_00 })).outcome, "conflict");
    await say(sale, "pending", event);
    await answer(sale, "payment_adjustment_conflict", "count");
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing")], ["succeeded", 0]);
    assert.equal((await say(sale, "succeeded", event)).outcome, "observed");
    assert.equal(await owed(sale, "psp_clearing"), 0);
  });
  await t.test("the ended refund is known under one reference, and staff count another refund of the same amount", async () => {
    const { sale, queued } = await ended(), event = { ref: `TRF_${queued.attempt.id}` };
    await say(sale, "pending", event);
    await confirm(sale.payment, "tx-2");
    assert.equal((await say(sale, "succeeded")).outcome, "conflict");
    await refuses(sale, () => answer(sale, "payment_adjustment_held", "count"), /still waiting for an answer/);
    assert.equal((await say(sale, "succeeded", event)).outcome, "applied");
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing")], ["succeeded", PART - FULL]);
    await answer(sale, "payment_adjustment_held", "count");
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing")], ["succeeded", 2 * PART - FULL]);
  });
  await t.test("staff count a chargeback of the same amount, which is not the ended refund", async () => {
    const { sale, queued } = await ended();
    await confirm(sale.payment, "tx-2");
    assert.equal((await report(sale, "lost", { amount: PART })).outcome, "conflict");
    await answer(sale, "payment_adjustment_held", "count");
    assert.deepEqual([(await attemptOf(queued)).status, await afterAll(sale, queued), await owed(sale, "psp_clearing")], ["failed", [], PART - FULL]);
    assert.equal((await say(sale, "succeeded")).outcome, "conflict");
    await answer(sale, "payment_adjustment_held", "count");
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing")], ["succeeded", 2 * PART - FULL]);
  });
  await t.test("while staff queue the repeat", async () => {
    const { sale, at } = await ended();
    const { getRefundBalance } = at.provider;
    at.provider.getRefundBalance = async (currency) => { await say(sale, "succeeded"); return await getRefundBalance!(currency); };
    await assert.rejects(ask(sale, at, PART), /counted just now\. No refund was queued/);
    await work(at);
    assert.equal(at.sent.length, 1);
  });
});

test("a refund that staff ended is open again from the moment the provider reports it as pending, until its result", async (t) => {
  /** The bank took PART, the refund of the rest was ended by staff, and the seller could be paid what is left. */
  const partlyLost = async () => {
    const sale = await sell(), at = searchable(http(503, "Service Unavailable"), false);
    await report(sale, "lost", { amount: PART });
    const queued = await ask(sale, at);
    await work(at);
    await askedAgo(queued, 25);
    await settle(queued, at, "absent");
    assert.deepEqual(await stateOf(sale), free);
    at.answer = "pending";
    return { sale, at, queued, amount: FULL - PART, event: { ref: `TRF_${queued.attempt.id}`, amount: FULL - PART } };
  };
  const free = { order: "completed", payout: LEFT, seller: LEFT, reserves: 0 }, held = { ...free, payout: 0, reserves: 1 };
  const payoutRow = async (sale: Sale) => { const { status, amount } = (await db.queryOne<{ status: string; amount: number }>("SELECT status, amount FROM payouts WHERE order_id = $1", [sale.order.id]))!; return { status, amount }; };
  const seller = async (sale: Sale) => ({ actorType: "user" as const, actorId: (await db.queryOne<{ id: string }>("SELECT owner_user_id AS id FROM merchants WHERE id = $1", [sale.merchantId]))!.id });
  /** Neo knows and accepts the bank account of the seller, and what the provider charged for the payment. */
  const approveBank = async (sale: Sale) => {
    await db.execute("UPDATE payments SET provider_fee = 0 WHERE id = $1", [sale.payment.id]);
    const seen = { actor: await seller(sale), encryptionSecret: "refund-test-secret-with-32-characters", ownerId: sale.merchantId, ownerType: "merchant" as const, provider: createMockPayoutProvider() };
    const { attempt } = await startPayoutVerification(db, { ...seen, callbackUrl: "https://app.example.test/payout-verification", consent: true, source: "web" });
    await refreshPayoutVerification(db, { ...seen, attemptId: attempt.id });
    await reviewPayoutVerification(db, { actor: admin, attemptId: attempt.id, decision: "approve", notes: "Approved.", ownerId: sale.merchantId, ownerType: "merchant" });
  };
  const payOut = async (sale: Sale) => {
    await payoutLedgerForMerchant(db, sale.merchantId);
    const payout = await db.queryOne<{ id: string }>("SELECT id FROM payouts WHERE order_id = $1", [sale.order.id]);
    return await queuePayoutTransfer(db, { actor: await seller(sale), payoutId: payout!.id, provider: createMockPayoutProvider(), transfersEnabled: true });
  };
  for (const [name, ref, result] of [["fails", "TRF", "failed"], ["succeeds", "TRF", "succeeded"], ["fails, without any reference", "no-reference:", "failed"], ["succeeds, without any reference", "no-reference:", "succeeded"]] as const) await t.test(`it ${name}`, async () => {
    const { sale, at, queued, amount } = await partlyLost(), event = { amount, ref: ref === "TRF" ? `TRF_${queued.attempt.id}` : `${ref}${sale.payment.providerReference}` };
    await approveBank(sale);
    const { attempt: transfer } = await payOut(sale);
    for (let times = 0; times < 2; times++) await say(sale, "pending", event);
    assert.deepEqual([await payoutRow(sale), (await db.queryOne<{ status: string }>("SELECT status FROM payout_transfer_attempts WHERE id = $1", [transfer.id]))!.status], [{ status: "held", amount: 0 }, "cancelled"], "a transfer that was not sent yet stops");
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], ["reconciling", held]);
    await assert.rejects(payOut(sale), /Only an eligible payout can enter processing; current status is held/);
    assert.equal((await ask(sale, at)).duplicate, true, "no second refund is queued");
    await assert.rejects(ask(sale, at, 1_000_00), /already active/);
    await work(at, { later: HOUR });
    assert.equal(at.sent.length, 1);
    const [alert, ...more] = await afterAll(sale, queued);
    assert.deepEqual([alert!.severity, more.length], ["critical", 0]);
    assert.match(alert!.message, /Until it is, Neo counts this refund as open again: the seller's payout and new refunds of this payment wait\. Do not refund it again\./);
    await refuses(sale, () => settle(queued, at, "absent"), /too early/);
    for (const outcome of ["applied", "observed"]) if (result === "succeeded" || outcome === "applied") assert.equal((await say(sale, result, event)).outcome, outcome);
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale), await owed(sale, "psp_clearing")], [result, result === "failed" ? free : refunded, result === "failed" ? PART - FULL : 0]);
    const last = await afterAll(sale, queued);
    assert.equal(last.length, 1);
    assert.match(last[0]!.message, result === "failed" ? /It then failed, so the buyer did not get this money.*queue a new refund\./ : /It succeeded, and Neo counted it once\. Do not refund it again\./);
    if (result === "succeeded") return;
    assert.equal((await payOut(sale)).attempt.amount, LEFT, "the seller can be paid again");
    assert.equal((await ask(sale, at)).duplicate, false, "a new refund can be queued");
    await work(at);
    assert.equal(at.sent.length, 2);
  });
  await t.test("staff poll it", async () => {
    const { sale, at, queued, amount, event } = await partlyLost();
    await say(sale, "pending", event);
    for (const status of ["not_found", "pending", "succeeded"] as const) {
      knows(at, sale, amount, { status });
      await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider: at.provider, note: "Later." });
      assert.deepEqual(await stateOf(sale), status === "succeeded" ? refunded : held);
    }
    assert.match((await afterAll(sale, queued))[0]!.message, /It succeeded, and Neo counted it once/);
  });
  await t.test("the seller was paid before", async () => {
    for (const result of ["failed", "succeeded"] as const) {
      const { sale, queued, event } = await partlyLost();
      await db.execute("UPDATE payouts SET status = 'paid', amount = $1 WHERE order_id = $2", [LEFT, sale.order.id]);
      await postPayoutTransferJournal(db, { attemptId: randomUUID(), paymentId: sale.payment.id, recipientType: "merchant", recipientId: sale.merchantId, amount: LEFT, currency: "NGN", occurredAt: new Date().toISOString() });
      await say(sale, "pending", event);
      assert.equal((await attemptOf(queued)).status, "reconciling");
      await say(sale, result, event);
      assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves, await owed(sale, "psp_clearing")], [result, 0, LEFT + (result === "succeeded" ? 0 : PART - FULL)]);
      assert.equal((await db.query("SELECT 1 FROM settlement_negative_balances WHERE owner_id = $1 AND amount > 0", [sale.merchantId])).length, result === "succeeded" ? 1 : 0);
    }
  });
  await t.test("less is left than the refund, and then nothing", async () => {
    for (const lost of [FULL - 1_000_00, FULL]) {
      const { sale, queued } = await ended(FULL), event = { ref: `TRF_${queued.attempt.id}`, amount: FULL };
      await report(sale, "lost", { amount: lost });
      const before = await stateOf(sale);
      await say(sale, "pending", event);
      assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves], ["reconciling", lost === FULL ? 0 : 1]);
      await say(sale, "failed", event);
      assert.deepEqual(await stateOf(sale), before);
    }
  });
  await t.test("a repeat waits: it ends at once, and after the first one failed another can be sent", async () => {
    const { sale, at, queued, event } = await partlyLost(), repeat = await ask(sale, at);
    await say(sale, "pending", event);
    assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status, await stateOf(sale)], ["reconciling", "failed", held]);
    assert.match((await alertsFor(sale, "refund_not_sent", repeat.attempt.id))[0]!.message, /which staff had recorded as not made, is at the provider after all\. Wait for the result of that earlier refund\. Queue a new one only if it fails\./);
    await work(at);
    assert.equal(at.sent.length, 1);
    await say(sale, "failed", event);
    assert.deepEqual(await stateOf(sale), free);
    const third = await ask(sale, at);
    await work(at);
    assert.deepEqual([third.duplicate, at.sent.length], [false, 2]);
  });
  for (const [name, end, status] of [
    ["fails", (sale, _at, repeat) => say(sale, "failed", { ref: `refund-${repeat.attempt.idempotencyKey}`, amount: 1_000_00 }), "failed"],
    ["succeeds", (sale, _at, repeat) => say(sale, "succeeded", { ref: `refund-${repeat.attempt.idempotencyKey}`, amount: 1_000_00 }), "succeeded"],
    ["got no answer, and staff end it too", async (_sale, at, repeat) => { await askedAgo(repeat, 25); await settle(repeat, at, "absent"); }, "failed"],
  ] as Array<[string, (sale: Sale, at: Bank, repeat: Queued) => Promise<unknown>, string]>) await t.test(`the repeat was already sent and ${name}: after that the first one is open again`, async () => {
    const { sale, at, queued, event } = await partlyLost();
    if (name.startsWith("got")) at.answer = http(503, "Service Unavailable");
    const repeat = await ask(sale, at, 1_000_00);
    await work(at);
    assert.equal((await say(sale, "pending", event)).outcome, "conflict");
    assert.deepEqual(await afterAll(sale, queued), [], "Neo does not say that it is there");
    await answer(sale, WHICH, "count");
    assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status, (await stateOf(sale)).payout], ["failed", "reconciling", 0], "only one can be open");
    assert.match((await afterAll(sale, queued))[0]!.message, /Neo also asked for a refund of NGN 1000\.00 after that, so the buyer can get the money twice/);
    await end(sale, at, repeat);
    assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status, (await stateOf(sale)).payout, (await stateOf(sale)).reserves], ["reconciling", status, 0, 1]);
    await say(sale, "succeeded", event);
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale), await owed(sale, "psp_clearing")], ["succeeded", refunded, status === "succeeded" ? 1_000_00 : 0], "the buyer has both, and each is counted");
  });

  await t.test("while a repeat runs, a pending event and then a failure under a reference that Neo does not know end nothing", async () => {
    const { sale, at } = await ended(), ref = "TRF_of_one_of_the_two";
    const repeat = await ask(sale, at, PART);
    await work(at);
    for (const status of ["pending", "failed"] as const) await say(sale, status, { ref });
    const { status, providerCaseReference } = await attemptOf(repeat);
    assert.deepEqual([status, providerCaseReference === ref, (await stateOf(sale)).reserves], ["reconciling", false, 1], "the repeat may still pay the buyer");
    await say(sale, "succeeded", { ref: `refund-${repeat.attempt.idempotencyKey}` });
    assert.deepEqual([(await attemptOf(repeat)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], ["succeeded", PART - FULL, 0]);
  });
  await t.test("both refunds succeed and no event has a reference: the second success is a question", async () => {
    const { sale, at, queued } = await ended(), ref = `no-reference:${sale.payment.providerReference}`;
    at.answer = http(503, "Service Unavailable");
    const repeat = await ask(sale, at, PART);
    await work(at);
    assert.deepEqual([(await say(sale, "succeeded", { ref })).outcome, (await say(sale, "succeeded", { ref })).outcome], ["applied", "conflict"]);
    assert.match((await afterAll(sale, queued))[0]!.message, /did not say which one .* Check with the provider that the buyer did not get both/);
    await answer(sale, WHICH, "count");
    assert.deepEqual([(await attemptOf(repeat)).status, (await attemptOf(queued)).status, await owed(sale, "psp_clearing")], ["succeeded", "succeeded", 2 * PART - FULL]);
  });
  await t.test("one repeat is counted and the next one is not sent yet: a success without a reference goes to neither", async () => {
    const amount = 3_000_00, { sale, at } = await ended(amount);
    at.answer = "succeeded";
    const repeat = await ask(sale, at, amount);
    await work(at);
    assert.equal((await say(sale, "succeeded", { amount, ref: `refund-${repeat.attempt.idempotencyKey}` })).outcome, "observed");
    const next = await ask(sale, at, amount);
    assert.equal((await say(sale, "succeeded", { amount })).outcome, "conflict");
    assert.deepEqual([(await attemptOf(next)).status, await owed(sale, "psp_clearing")], ["queued", amount - FULL]);
  });
  for (const hasFailed of [false, true]) await t.test(`staff say that it is there while a repeat of another amount runs${hasFailed ? ", and it fails before the repeat does: it stays ended" : ": it opens when the repeat has ended"}`, async () => {
    const { sale, at, queued } = await ended(), ref = `TRF_first_${hasFailed}`, repeat = await ask(sale, at, 1_000_00);
    await work(at);
    await say(sale, "pending", { ref });
    await answer(sale, WHICH, "count");
    assert.equal((await attemptOf(queued)).status, "failed", "only one refund can be open");
    if (hasFailed) await say(sale, "failed", { ref });
    await say(sale, "failed", { ref: `refund-${repeat.attempt.idempotencyKey}`, amount: 1_000_00 });
    assert.deepEqual([(await attemptOf(repeat)).status, (await attemptOf(queued)).status, (await stateOf(sale)).reserves], ["failed", hasFailed ? "failed" : "reconciling", hasFailed ? 0 : 1]);
  });
  await t.test("staff said that it is there, and its success has only its other reference: it is counted once", async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, 1_000_00);
    await work(at);
    await say(sale, "pending", { ref: "TRF_answered" });
    await answer(sale, WHICH, "count");
    // Two different ids are two refunds, so this one is not the repeat.
    const [first, other] = [1, 2].map(() => String(randomInt(1e6, 1e12))) as [string, string];
    await db.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1 WHERE id = $2", [other, repeat.attempt.id]);
    const event = { kind: "adjustment", eventId: randomUUID(), providerReference: sale.payment.providerReference, providerCaseReference: first, providerRefundId: first, adjustmentType: "refund", status: "succeeded", amount: PART, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } as const;
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome, "conflict");
    assert.equal((await alertOf(sale, WHICH))!.facts!.isEndedRefund, true);
    await say(sale, "failed", { ref: other, amount: 1_000_00 });
    assert.equal((await attemptOf(queued)).status, "reconciling");
    knows(at, sale, PART, { status: "succeeded" });
    await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider: at.provider, note: "Now." });
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing")], ["succeeded", PART - FULL]);
    await answer(sale, WHICH, "close");
    assert.deepEqual([await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves, await alertOf(sale, WHICH)], [PART - FULL, 0, undefined]);
  });
  await t.test("staff ended two refunds of one amount, and Neo learns that the event is about the second: staff count that one", async () => {
    const { sale, at, queued } = await ended(), ref = "TRF_of_the_second";
    at.answer = http(503, "Service Unavailable");
    const second = await ask(sale, at, PART);
    await work(at);
    await askedAgo(second, 25);
    await settle(second, at, "absent");
    assert.equal((await say(sale, "succeeded", { ref })).outcome, "conflict");
    await db.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1, provider_case_reference = $1 WHERE id = $2", [ref, second.attempt.id]);
    await answer(sale, WHICH, "count");
    assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(second)).status, await owed(sale, "psp_clearing")], ["failed", "succeeded", PART - FULL]);
  });
  await t.test("staff say that it is there, but the event was about the repeat: a poll shows that, and does not count the repeat again", async () => {
    const { sale, at, queued } = await ended();
    at.answer = "succeeded";
    const repeat = await ask(sale, at, PART);
    await work(at);
    await say(sale, "pending", { ref: "TRF_of_the_repeat" });
    await answer(sale, WHICH, "count");
    const poll = () => pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider: at.provider, note: "Now." });
    knows(at, sale, PART, { status: "succeeded", details: { note: repeat.attempt.idempotencyKey } });
    await assert.rejects(poll(), /has the reference TRF_of_the_repeat for another refund of Neo.*No money was counted/);
    const { status, providerReference, providerCaseReference } = await attemptOf(queued);
    assert.deepEqual([status, providerReference, providerCaseReference, await owed(sale, "psp_clearing")], ["reconciling", undefined, undefined, PART - FULL]);
    knows(at, sale, PART, { status: "succeeded" });
    await settle(queued, at, "found");
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], ["succeeded", 2 * PART - FULL, 0]);
  });
  await t.test("late events of a counted refund do not go to an equal one that waits without a result", async () => {
    const amount = 3_000_00, sale = await sell(), at = bank("succeeded");
    await wantsRefund(sale);
    await ask(sale, at, amount);
    await work(at);
    at.answer = http(503, "Service Unavailable");
    const second = await ask(sale, at, amount);
    await work(at);
    assert.equal((await say(sale, "pending", { amount, ref: "TRF_of_the_counted_one" })).outcome, "observed");
    const { providerCaseReference } = (await db.queryOne<{ providerCaseReference: string }>("SELECT provider_case_reference AS \"providerCaseReference\" FROM payment_adjustment_attempts WHERE payment_id = $1 AND status = 'succeeded'", [sale.payment.id]))!;
    assert.notEqual(providerCaseReference, "TRF_of_the_counted_one", "a pending event can be about either");
    assert.equal((await say(sale, "succeeded", { amount, ref: "TRF_of_the_counted_one" })).outcome, "observed");
    assert.deepEqual([(await attemptOf(second)).status, await owed(sale, "psp_clearing")], ["reconciling", amount - FULL]);
    await say(sale, "succeeded", { amount });
    assert.deepEqual([(await attemptOf(second)).status, await owed(sale, "psp_clearing")], ["succeeded", 2 * amount - FULL]);
  });
  for (const hasSearch of [true, false]) await t.test(`the first one was counted for the repeat, and then staff open it again: they can end it${hasSearch ? ", although the search finds it" : ""}, and its money counts once`, async () => {
    const { sale, at, queued } = await ended(), first = String(randomInt(1e6, 1e12)), other = `TRF_${first}`;
    at.answer = http(503, "Service Unavailable");
    const repeat = await ask(sale, at, PART);
    await work(at);
    const event = { kind: "adjustment", eventId: randomUUID(), providerReference: sale.payment.providerReference, providerCaseReference: other, providerRefundId: first, adjustmentType: "refund", status: "succeeded", amount: PART, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } as const;
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome, "applied");
    await say(sale, "pending", { ref: `no-reference:${sale.payment.providerReference}` });
    await answer(sale, WHICH, "count");
    assert.deepEqual([(await attemptOf(repeat)).status, (await attemptOf(queued)).status], ["succeeded", "reconciling"]);
    if (hasSearch) at.provider.findRefund = async () => ({ providerReference: first, caseReference: other, status: "succeeded", observedAt: new Date().toISOString(), rawPayload: {} });
    await inHours(25, async () => {
      await refuses(sale, () => settle(queued, at, "found", { reference: other }), /already has it for another refund\. If the provider shows it with the note of this one \(payment:.*\), its money is already counted there, so end this one with "The provider has no such refund"/);
      await settle(queued, at, "absent");
    });
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], ["failed", PART - FULL, 0]);
  });
  await t.test("the first one was counted for the repeat under one of its two references: staff cannot count it again with the other one", async () => {
    const { sale, at, queued } = await ended(), first = String(randomInt(1e6, 1e12)), other = `TRF_${first}`;
    at.answer = http(503, "Service Unavailable");
    await ask(sale, at, PART);
    await work(at);
    assert.equal((await say(sale, "succeeded", { ref: other })).outcome, "applied");
    await say(sale, "pending", { ref: `no-reference:${sale.payment.providerReference}` });
    await answer(sale, WHICH, "count");
    knows(at, sale, PART, { status: "succeeded", caseReference: other });
    await refuses(sale, () => settle(queued, at, "found", { reference: first }), new RegExp(`did not take the reference ${other}: Neo already has it for another refund`));
    await inHours(25, () => settle(queued, at, "absent"));
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], ["failed", PART - FULL, 0]);
  });
  for (const result of ["succeeded", "failed"] as const) await t.test(`a success without a known reference comes while the repeat runs, and Neo can poll the repeat, which ${result}: staff poll it and then answer`, async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, PART);
    await work(at);
    assert.equal((await say(sale, "succeeded")).outcome, "conflict");
    assert.match((await alertOf(sale, WHICH))!.waitsFor!, /still waiting for an answer\. Poll it first/);
    assert.deepEqual([(await attemptOf(repeat)).status, await owed(sale, "psp_clearing")], ["reconciling", -FULL]);
    knows(at, sale, PART, { status: result });
    await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: repeat.attempt.id, provider: at.provider, note: "Now." });
    await answer(sale, WHICH, result === "succeeded" ? "close" : "count");
    assert.deepEqual([(await attemptOf(repeat)).status, (await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], [result, result === "succeeded" ? "failed" : "succeeded", PART - FULL, 0]);
  });
  await t.test("one repeat is counted and the next one waits without a result: a success without a known reference goes to neither", async () => {
    const amount = 3_000_00, { sale, at } = await ended(amount);
    at.answer = "succeeded";
    await ask(sale, at, amount);
    await work(at);
    at.answer = http(503, "Service Unavailable");
    const next = await ask(sale, at, amount);
    await work(at);
    assert.equal((await say(sale, "succeeded", { amount })).outcome, "conflict");
    await askedAgo(next, 25);
    await settle(next, at, "absent");
    await answer(sale, WHICH, "close");
    assert.deepEqual([await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], [amount - FULL, 0]);
  });
  for (const learnt of ["the answer", "an event"] as const) await t.test(`everything went back, which Neo learnt from ${learnt}: a late pending event is only written down, and other news still reaches staff`, async () => {
    const sale = await sell(), at = bank(learnt === "the answer" ? "succeeded" : "pending"), ref = `no-reference:${sale.payment.providerReference}`;
    await wantsRefund(sale);
    const queued = await ask(sale, at);
    await work(at);
    if (learnt === "an event") await say(sale, "succeeded", { ref: `refund-${queued.attempt.idempotencyKey}`, amount: FULL });
    const before = await stateOf(sale);
    for (const late of [ref, ref, "TRF_unknown"]) assert.equal((await say(sale, "pending", { ref: late, amount: FULL })).outcome, "observed");
    assert.deepEqual([await alertOf(sale, WHICH), await stateOf(sale), (await attemptOf(queued)).status, await owed(sale, "psp_clearing")], [undefined, before, "succeeded", 0]);
    assert.equal((await say(sale, "pending", { amount: 1_000_00 })).outcome, "conflict", "Neo counted no refund of this amount");
    if (learnt === "the answer") assert.equal((await say(sale, "succeeded", { amount: FULL })).outcome, "observed", "its own event");
    assert.equal((await say(sale, "succeeded", { amount: FULL })).outcome, "conflict", "a second refund");
  });
  await t.test("a late pending event of a counted refund does not go to the next one, which was not sent yet", async () => {
    const sale = await sell(), at = bank("succeeded");
    await wantsRefund(sale);
    await ask(sale, at, PART);
    await work(at);
    await say(sale, "succeeded", { ref: "the-first-by-its-other-name" });
    const second = await ask(sale, at, PART);
    assert.equal((await say(sale, "pending", { ref: "TRF_of_the_first" })).outcome, "observed");
    const { status, providerReference } = await attemptOf(second);
    assert.deepEqual([status, providerReference], ["queued", undefined]);
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(second)).status, await owed(sale, "psp_clearing")], [2, "succeeded", 2 * PART - FULL]);
  });
  for (const end of ["failed", "succeeded"] as const) await t.test(`the repeat ${end}, and then late events of it come without a reference: the first one stays ended, and staff say so`, async () => {
    const { sale, at, queued, amount } = await partlyLost(), ref = `no-reference:${sale.payment.providerReference}`;
    const repeat = await ask(sale, at);
    await work(at);
    assert.equal((await say(sale, "pending", { ref, amount })).outcome, "observed", "while the repeat runs, the event is about it");
    await say(sale, end, { ref: `refund-${repeat.attempt.idempotencyKey}`, amount });
    const before = await stateOf(sale);
    assert.deepEqual([(await say(sale, "pending", { ref, amount })).outcome, (await say(sale, "pending", { ref, amount })).outcome], ["conflict", "observed"], "one question is enough");
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).payout, (await stateOf(sale)).reserves], ["failed", 0, 0]);
    assert.equal((await say(sale, "failed", { ref, amount })).outcome, "applied");
    assert.equal((await attemptOf(queued)).status, "failed");
    await answer(sale, WHICH, "close");
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale), await alertOf(sale, WHICH)], ["failed", before, undefined]);
    // The same question again, and now staff find the first one.
    await say(sale, "pending", { ref, amount });
    await answer(sale, WHICH, "count");
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).payout], ["reconciling", 0]);
    assert.equal((await say(sale, "pending", { ref, amount })).outcome, "observed", "it is open already");
    assert.equal((await say(sale, "succeeded", { amount })).outcome, "conflict", "its success is not counted by itself either");
    await refuses(sale, () => answer(sale, WHICH, "count"), /answer the form of that refund on this page/);
  });
  for (const provider of ["mock", "flutterwave"] as const) await t.test(`it was opened again by mistake at ${provider}: after one day staff can end it again`, async () => {
    const { sale, at, queued, amount } = await partlyLost(), ref = `no-reference:${sale.payment.providerReference}`;
    await say(sale, "pending", { ref, amount });
    for (const table of ["payments", "payment_adjustment_attempts"]) await db.execute(`UPDATE ${table} SET provider = $1 WHERE id = $2`, [provider, table === "payments" ? sale.payment.id : queued.attempt.id]);
    if (provider === "flutterwave") { at.provider.name = provider; delete at.provider.findRefund; }
    await inHours(23, () => refuses(sale, () => settle(queued, at, "absent"), /too early/));
    if (provider === "mock") {
      at.isMade = true;
      await inHours(25, () => refuses(sale, () => settle(queued, at, "absent"), /the provider does have this refund: its reference is/));
      at.isMade = false;
    }
    await inHours(25, () => settle(queued, at, "absent"));
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], ["failed", free], "the old event does not open it once more");
  });
  await t.test("it was opened again with a reference: staff can end it only if the provider does not know that one, or has it for another refund", async () => {
    const { sale, at, queued, amount, event } = await partlyLost(), end = () => settle(queued, at, "absent");
    await say(sale, "pending", event);
    assert.match((await paymentAdjustmentOperationsPage(db)).maybeSent.find(({ attempt }) => attempt.id === queued.attempt.id)!.noReference!, /Neo already has a reference for this refund \(TRF_.*Poll it/);
    await inHours(25, async () => {
      await refuses(sale, () => settle(queued, at, "found"), /Neo already has a reference for this refund/);
      for (const [details, reason] of [[undefined, /does know the reference/], [{ note: queued.attempt.idempotencyKey }, /does know the reference/]] as const) { knows(at, sale, amount, { status: "pending", details }); await refuses(sale, end, reason); }
      at.provider.getRefundStatus = async () => { throw new Error("Bad Gateway"); };
      await refuses(sale, end, /once more, and that failed: Bad Gateway/);
      knows(at, sale, amount, { status: "pending", details: { note: "payment:other:refund:1:v1" } });
      await end();
    });
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], ["failed", free]);
  });
  await t.test("it fails, turns up as pending again, fails again, and then succeeds", async () => {
    const { sale, queued, event } = await partlyLost();
    for (let times = 0; times < 2; times++) {
      await say(sale, "pending", event);
      assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], ["reconciling", held]);
      await say(sale, "failed", event);
      assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], ["failed", free]);
    }
    await say(sale, "succeeded", event);
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], ["succeeded", refunded]);
    assert.ok((await afterAll(sale, queued)).some((alert) => /It succeeded, and Neo counted it once/.test(alert.message)));
  });
  await t.test("without a reference, on a link that was charged twice, and its success became a question: staff give the reference", async () => {
    const { sale, at, queued } = await ended(), ref = `TRF_${queued.attempt.id}`;
    at.answer = "succeeded";
    await ask(sale, at, PART);
    await work(at);
    await say(sale, "pending", { ref: `no-reference:${sale.payment.providerReference}` });
    await answer(sale, WHICH, "count");
    await confirm(sale.payment, "tx-2");
    assert.equal((await say(sale, "succeeded", { ref })).outcome, "conflict");
    await refuses(sale, () => answer(sale, "payment_adjustment_held", "count"), /answer the form of that refund on this page/);
    knows(at, sale, PART, { status: "succeeded", details: { transactionId: "tx-1", note: "payment:other:refund:1:v1" } });
    await refuses(sale, () => settle(queued, at, "found", { reference: ref }), /does not have the note of this one/);
    knows(at, sale, PART, { status: "succeeded" });
    await settle(queued, at, "found", { reference: ref });
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), await alertOf(sale, "payment_adjustment_held")], ["succeeded", 2 * PART - FULL, undefined], "both are counted, and the question is answered");
  });
  await t.test("it failed while the repeat still ran, so it stays ended", async () => {
    const { sale, at, queued, event } = await partlyLost(), repeat = await ask(sale, at);
    await work(at);
    await say(sale, "pending", event); await say(sale, "failed", event);
    await say(sale, "failed", { ref: `refund-${repeat.attempt.idempotencyKey}`, amount: event.amount });
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], ["failed", free]);
  });

  await t.test("on an extra payment the seller's payout does not wait", async () => {
    const other = await sell(), extra = await payAgain(other), { queued, at } = await noResult({ target: extra }), event = { ref: `TRF_${queued.attempt.id}`, amount: FULL };
    await settle(queued, at, "absent");
    await payoutLedgerForMerchant(db, other.merchantId);
    const row = await payoutRow(other);
    await say(extra, "pending", event);
    assert.deepEqual([row, await payoutRow(other)], [{ status: "eligible", amount: SELLER }, row]);
    assert.deepEqual([(await attemptOf(queued)).status, (await ask(extra, at)).duplicate], ["reconciling", true]);
    assert.deepEqual(await stateOf(other), { order: "completed", payout: SELLER, seller: SELLER, reserves: 0 });
    await say(extra, "succeeded", event);
    assert.deepEqual([(await attemptOf(queued)).status, await owed(extra, "buyer_refund_payable")], ["succeeded", 0]);
  });
  for (const decision of ["count", "leave", "close"] as const) await t.test(`the link was charged twice, and staff choose "${decision}"`, async () => {
    const { sale, at, queued, event } = await partlyLost();
    await confirm(sale.payment, "tx-2");
    assert.equal((await say(sale, "pending", event)).outcome, "conflict");
    assert.match((await alertOf(sale, "payment_adjustment_held"))!.message, /reported a pending refund of .* staff recorded that the provider has no such refund\. If this is that refund, choose "Count it against the order"/);
    assert.equal((await stateOf(sale)).payout, 0, "the payout waits for the answer");
    await answer(sale, "payment_adjustment_held", decision);
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], decision === "count" ? ["reconciling", held] : ["failed", free]);
    if (decision !== "count") return;
    assert.equal((await ask(sale, at)).duplicate, true);
    await say(sale, "succeeded", event);
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale)], ["succeeded", refunded]);
  });
  await t.test("an error at any database call of the event changes nothing, and the event comes again", async () => {
    let call = 1;
    for (; ; call++) {
      const { sale, at, queued, event } = await partlyLost(), repeat = await ask(sale, at), before = await everything(sale), broken = breakDatabase("before", call);
      const failed = await say(sale, "pending", event).then(() => false, () => true).finally(broken.repair);
      if (!broken.state.isHit) break;
      if (failed && !(await afterAll(sale, queued)).length) assert.equal(await everything(sale), before, `call ${call}`);
      await say(sale, "pending", event);
      assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status, await stateOf(sale)], ["reconciling", "failed", held], `call ${call}`);
    }
    assert.ok(call > 5);
  });
});

test("an alert about an amount that went back waits for the result of Neo's own refund", async (t) => {
  const OTHER = 3_000_00, conflict = "payment_adjustment_conflict", waits = /Neo's own refund of this payment is still waiting for an answer.*Nothing was changed\./;
  const both = async () => { const made = await noResult({ amount: PART }); assert.equal((await say(made.sale, "succeeded", { amount: OTHER })).outcome, "conflict"); return made; };
  const early = async (sale: Sale) => {
    for (const decision of ["count", "close"] as const) await refuses(sale, () => answer(sale, conflict, decision), waits);
    assert.match((await alertOf(sale, conflict))!.waitsFor!, /answer the form of that refund on this page/);
  };
  for (const [result, counted] of [["absent", OTHER], ["succeeded", PART + OTHER], ["failed", OTHER]] as const) await t.test(`Neo's own refund is ${result}, and then staff count the other amount`, async () => {
    const { sale, at, queued, amount } = await both();
    await early(sale);
    if (result !== "absent") knows(at, sale, amount, { status: result });
    await settle(queued, at, result === "absent" ? "absent" : "found");
    assert.deepEqual([(await alertOf(sale, conflict))!.waitsFor, (await alertOf(sale, conflict))!.facts!.left, (await stateOf(sale)).payout], [undefined, result === "succeeded" ? FULL - PART : FULL, 0]);
    await answer(sale, conflict, "count");
    assert.deepEqual([await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves, await alertOf(sale, conflict)], [counted - FULL, 0, undefined]);
  });
  await t.test("the refund was opened again just now, with a reference: its day starts then and not with the call", async () => {
    const { sale } = await ended();
    await say(sale, "pending", { ref: "TRF_opened" });
    await say(sale, "succeeded", { amount: OTHER });
    await refuses(sale, () => answer(sale, conflict, "count"), waits);
    await inHours(25, () => answer(sale, conflict, "count"));
  });
  await t.test("a poll of Neo's own refund says that it succeeded with another amount: staff are asked once, and count it", async () => {
    const sale = await sell(), at = bank("pending");
    await report(sale, "lost", { amount: 1_000_00 });
    const queued = await ask(sale, at, PART);
    await work(at);
    knows(at, sale, 1_500_00, { status: "succeeded" });
    for (const _ of [1, 2]) await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider: at.provider, note: "Now." });
    const alert = (await alertOf(sale, conflict))!;
    assert.deepEqual([alert.isOwnRefund, (await alertsFor(sale, conflict)).length, (await attemptOf(queued)).status], [true, 1, "reconciling"]);
    await refuses(sale, () => answer(sale, conflict, "close"), /The provider names Neo's own refund here/);
    await answer(sale, conflict, "count");
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves, await owed(sale, "psp_clearing"), await alertOf(sale, conflict)], ["succeeded", 0, 1_000_00 + 1_500_00 - FULL, undefined]);
  });
  for (const poll of ["fails", "not_found", "pending", "another amount"] as const) await t.test(`Neo's own refund has a reference, and its poll says ${poll}: after one day staff can answer`, async () => {
    const sale = await sell(), at = bank("pending");
    await report(sale, "lost", { amount: 1_000_00 });
    const queued = await ask(sale, at, PART);
    await work(at);
    assert.equal((await say(sale, "succeeded", { amount: OTHER })).outcome, "conflict");
    knows(at, sale, poll === "another amount" ? 1 : PART, { status: poll === "not_found" ? poll : "pending" });
    if (poll === "fails") at.provider.getRefundStatus = async () => { throw new Error("Bad Gateway"); };
    await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider: at.provider, note: "Now." }).catch(() => undefined);
    await askedAgo(queued, 23);
    for (const decision of ["count", "close"] as const) await refuses(sale, () => answer(sale, conflict, decision), waits);
    await askedAgo(queued, 25);
    const alert = (await alertOf(sale, conflict))!;
    assert.equal(alert.waitsFor, undefined);
    assert.match(alert.stillOpen!, /Neo's own refund of NGN 5000\.00 on this payment \(refund-.*\) is still open: the provider has given no result since .* If you count it here and Neo's own refund succeeds later, Neo counts both\./);
    await answer(sale, conflict, "count");
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).payout, (await stateOf(sale)).reserves, await owed(sale, "psp_clearing")], ["reconciling", 0, 1, 1_000_00 + OTHER - FULL]);
    // Only a refund that the provider does not know has a form to end it.
    if (poll !== "not_found") return await refuses(sale, () => settle(queued, at, "absent"), /no longer waits/);
    await settle(queued, at, "absent");
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves], ["failed", 0]);
  });
  await t.test("staff close it after the result", async () => {
    const { sale, at, queued, amount } = await both();
    knows(at, sale, amount, { status: "succeeded" });
    await settle(queued, at, "found");
    await answer(sale, conflict, "close");
    assert.equal(await owed(sale, "psp_clearing"), PART - FULL);
  });
  await t.test("a chargeback does not wait for it", async () => {
    const { sale } = await noResult({ amount: PART });
    await report(sale, "lost", { amount: FULL - 1_000_00, ref: "one" });
    assert.equal((await report(sale, "lost", { amount: PART, ref: "two" })).outcome, "conflict");
    assert.equal((await alertOf(sale, conflict))!.waitsFor, undefined);
    await answer(sale, conflict, "close");
  });
  for (const isById of [false, true]) await t.test(`the provider names Neo's own refund ${isById ? "by its id" : "by its reference"} with another amount: staff can only count it`, async () => {
    const sale = await sell(), at = bank("pending");
    await wantsRefund(sale);
    const queued = await ask(sale, at, PART), ref = `refund-${queued.attempt.idempotencyKey}`;
    await work(at);
    const event = { kind: "adjustment", eventId: randomUUID(), providerReference: sale.payment.providerReference, providerCaseReference: isById ? "TRF_new" : ref, ...(isById && { providerRefundId: ref }), adjustmentType: "refund", status: "succeeded", amount: OTHER, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } as const;
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome, "conflict");
    await refuses(sale, () => answer(sale, conflict, "close"), /The provider names Neo's own refund here, and that refund has no other result yet/);
    assert.equal((await alertOf(sale, conflict))!.isOwnRefund, true);
    await answer(sale, conflict, "count");
    const { order, reserves } = await stateOf(sale);
    assert.deepEqual([(await attemptOf(queued)).status, order, reserves, await owed(sale, "psp_clearing"), await owed(sale, "merchant_payable_held")], ["succeeded", "refund_requested", 0, OTHER - FULL, 0]);
    assert.equal((await say(sale, "succeeded", { ref: event.providerCaseReference })).outcome, "observed", "it is counted once");
    assert.equal((await say(sale, "succeeded", { ref: event.providerCaseReference, amount: OTHER })).outcome, "conflict");
    await refuses(sale, () => answer(sale, conflict, "count"), /There is nothing to count here/);
    await answer(sale, conflict, "close");
  });
});

test("before a repeat is sent, Neo looks once more for the refund that staff ended", async (t) => {
  const again = async (amount?: number) => {
    const { sale, at, queued } = await ended(), search = { found: undefined as PaymentRefundStatusResult["status"] | undefined, error: undefined as Error | undefined, asked: new Array<string>(), during: async () => undefined as unknown };
    at.provider.findRefund = async ({ idempotencyKey }) => {
      search.asked.push(idempotencyKey);
      await search.during();
      if (search.error) throw search.error;
      return search.found && { providerReference: `found-${queued.attempt.id}`, status: search.found, observedAt: new Date().toISOString(), rawPayload: {} };
    };
    return { sale, at, queued, search, repeat: await ask(sale, at, amount ?? PART) };
  };
  for (const [found, first, second, sent] of [["pending", "reconciling", "failed", 1], ["succeeded", "succeeded", "failed", 1], ["failed", "failed", "reconciling", 2], [undefined, "failed", "reconciling", 2]] as const) await t.test(`it is ${found ?? "not there"}`, async () => {
    const { sale, at, queued, search, repeat } = await again();
    search.found = found;
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await attemptOf(repeat)).status, search.asked], [sent, first, second, [queued.attempt.idempotencyKey]]);
    if (sent === 2) return assert.deepEqual([await afterAll(sale, queued), (await attemptOf(queued)).providerReference], [[], undefined], "the first one stays as it was");
    assert.equal((await attemptOf(queued)).providerReference, `found-${queued.attempt.id}`);
    assert.equal((await afterAll(sale, queued)).length, 1);
    if (found === "pending") await processPaymentAdjustmentEvent(db, { provider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: sale.payment.providerReference, providerCaseReference: "TRF_later", providerRefundId: `found-${queued.attempt.id}`, adjustmentType: "refund", status: "succeeded", amount: PART, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } });
    assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves], ["succeeded", PART - FULL, 0]);
  });
  await t.test("the search fails: Neo tries again, and after an hour it sends the repeat", async () => {
    const { at, repeat, search } = await again();
    search.error = new Error("Paystack refund list failed: Bad Gateway");
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, search.asked.length], [1, "queued", 1]);
    assert.match((await attemptOf(repeat)).failureReason!, /Not sent yet: Neo first looks for the earlier refund that staff ended, and that search failed: Paystack refund list failed: Bad Gateway\. Neo tries again every 15 minutes\./);
    const hourAgo = new Date(Date.now() - HOUR).toISOString();
    await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ retryingSince: hourAgo, searchingSince: hourAgo }), repeat.command.id]);
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, search.asked.length], [2, 2]);
  });
  await t.test("the ended refund was already counted for another one: the search does not count it again, and the repeat is sent", async () => {
    const amount = 3_000_00, { sale, at, queued } = await ended(amount), ref = `TRF_${randomUUID()}`;
    at.answer = http(503, "Service Unavailable");
    await ask(sale, at, amount);
    await work(at);
    assert.equal((await say(sale, "succeeded", { amount, ref })).outcome, "applied");
    at.answer = "pending";
    at.provider.findRefund = async () => ({ providerReference: `id-${queued.attempt.id}`, caseReference: ref, status: "succeeded", observedAt: new Date().toISOString(), rawPayload: {} });
    const next = await ask(sale, at, amount);
    await work(at);
    assert.deepEqual([(await attemptOf(next)).status, (await attemptOf(queued)).status, at.sent.length, await owed(sale, "psp_clearing")], ["reconciling", "failed", 3, amount - FULL]);
  });
  await t.test("the hour of the search starts with its own first error, and another error does not end it", async () => {
    const { at, repeat, search } = await again(), { getRefundBalance } = at.provider;
    const since = async () => (await getOutboxCommand(db, repeat.command.id)).response as { retryingSince: string; searchingSince?: string };
    await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ retryingSince: new Date(Date.now() - 1.5 * HOUR).toISOString() }), repeat.command.id]);
    search.error = new Error("Bad Gateway");
    await work(at);
    const { searchingSince } = await since();
    assert.ok(Date.now() - Date.parse(searchingSince!) < 60_000);
    at.provider.getRefundBalance = async () => { throw new Error("balance down"); };
    await work(at, { later: HOUR });
    assert.equal((await since()).searchingSince, searchingSince);
    at.provider.getRefundBalance = getRefundBalance;
    await work(at, { later: 2 * HOUR });
    // Neo also looked while the balance was down, because a search that began must end before anything else can end the repeat.
    assert.deepEqual([at.sent.length, search.asked.length], [1, 3], "the repeat is not sent after the first failed search");
  });
  await t.test("the payment is not locked meanwhile, and an event that comes then stops the repeat", async () => {
    const { sale, at, queued, repeat, search } = await again();
    search.during = async () => { assert.equal(await meanwhile(say(sale, "pending", { ref: "TRF_meanwhile", on: peer }).then(() => "done")), "done"); };
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await attemptOf(repeat)).status], [1, "reconciling", "failed"]);
  });
  await t.test("a refund whose earlier one simply failed is sent without a search", async () => {
    const sale = await sell(), at = searchable("refused");
    await wantsRefund(sale);
    await ask(sale, at); await work(at);
    at.answer = "pending";
    await ask(sale, at); await work(at);
    assert.deepEqual([at.sent.length, at.searches], [2, 0]);
  });
  for (const found of ["pending", undefined] as const) await t.test(`an error at any database call, and the first one is ${found ?? "not there"}`, async () => {
    let call = 1;
    for (; ; call++) {
      const { at, queued, repeat, search } = await again();
      search.found = found;
      const broken = breakDatabase("before", call);
      await work(at).catch((error: Error) => assert.match(error.message, /^Connection terminated/)).finally(broken.repair);
      if (!broken.state.isHit) break;
      for (const later of [90_000, HOUR]) await work(at, { later });
      assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await attemptOf(repeat)).status], found ? [1, "reconciling", "failed"] : [2, "failed", "reconciling"], `call ${call}`);
    }
    assert.ok(call > 10);
  });
});

test("the search before a repeat finds what only a person can judge: the seller's payout waits until staff close the alert", async (t) => {
  const NOTE = "Paystack has more than one refund with Neo's note: 96, 97", ASIDE = 1_000_00;
  /** Staff ended a small refund. Then a chargeback took PART, so the rest could be paid to the seller. Now a repeat waits, and the search finds more than Neo sent. */
  const unclear = async () => {
    const { sale, at, queued } = await noResult({ amount: ASIDE });
    await db.execute("UPDATE orders SET status = 'completed' WHERE id = $1", [sale.order.id]);
    await report(sale, "opened");
    await report(sale, "lost", { amount: PART });
    await settle(queued, at, "absent");
    assert.equal((await stateOf(sale)).payout, LEFT, "without the repeat the seller can be paid");
    at.answer = "pending";
    at.provider.findRefund = async () => { throw new RefundMismatchError(NOTE); };
    return { sale, at, repeat: await ask(sale, at, ASIDE) };
  };
  const isHeld = async (sale: Sale) => {
    const { payout, reserves } = await stateOf(sale);
    assert.deepEqual([payout, reserves, Boolean(await payoutWaitReason(db, sale.payment.id)), (await alertsFor(sale, WHICH)).length], [0, 0, true, 1]);
  };
  await t.test("it waits, no other refund is sent, and closing the alert frees it", async () => {
    const { sale, at, repeat } = await unclear();
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status], [1, "failed"]);
    await isHeld(sale);
    const shown = (await alertOf(sale, WHICH))!;
    assert.equal(shown.facts, undefined, "Neo does not know an amount, so it offers none to count");
    assert.match(shown.message, /more than one refund with Neo's note: 96, 97\. .*The seller's payout and refunds of this payment wait while this alert is open\./);
    const next = await ask(sale, at, ASIDE);
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(next)).status], [1, "queued"]);
    assert.match((await attemptOf(next)).failureReason!, /^Waiting: first check the amount/);
    await refuses(sale, () => answer(sale, WHICH, "count"), /There is nothing to count here/);
    await answer(sale, WHICH, "close");
    // The provider still shows the same, so the next repeat stops too, with its own alert that can be closed as well.
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(next)).status], [1, "failed"]);
    await isHeld(sale);
    await answer(sale, WHICH, "close");
    assert.deepEqual(await stateOf(sale), { order: "completed", payout: LEFT, seller: LEFT, reserves: 0 });
  });
  for (const [name, change] of [
    ["the balance became too small", (at: Bank) => { at.provider.getRefundBalance = (currency) => ({ currency, available: 0, observedAt: new Date().toISOString() }); }],
    ["the balance cannot be read", (at: Bank) => { at.provider.getRefundBalance = () => { throw new Error("Bad Gateway"); }; }],
  ] as const) await t.test(`also when ${name} during the search`, async () => {
    const { sale, at, repeat } = await unclear();
    at.provider.findRefund = async () => { change(at); throw new RefundMismatchError(NOTE); };
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status], [1, "failed"]);
    assert.match((await alertsFor(sale, "refund_not_sent", repeat.attempt.id))[0]!.message, /The buyer may already have that money/);
    await isHeld(sale);
  });
  for (const kind of ["before", "after"] as const) await t.test(`an error at any database call after the search never frees the payout: ${kind}`, async () => {
    let call = 1;
    for (; call < 150; call++) {
      const { sale, at, repeat } = await unclear();
      let broken: ReturnType<typeof breakDatabase> | undefined;
      at.provider.findRefund = async () => { broken ??= breakDatabase(kind, call); throw new RefundMismatchError(NOTE); };
      await work(at).catch((error: Error) => assert.match(error.message, /^Connection terminated/)).finally(() => broken!.repair());
      if (!broken!.state.isHit) break;
      assert.equal((await stateOf(sale)).payout, 0, `call ${call}: right after the error`);
      for (const later of [90_000, HOUR]) await work(at, { later });
      assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status], [1, "failed"], `call ${call}`);
      await isHeld(sale);
    }
    assert.ok(call > 5 && call < 150, `every call was broken once (${call})`);
  });
  await t.test("on an extra payment only its own refunds wait, and the order's seller is paid", async () => {
    const other = await sell(), extra = await payAgain(other), { queued, at } = await noResult({ target: extra });
    await settle(queued, at, "absent");
    at.provider.findRefund = async () => { throw new RefundMismatchError(NOTE); };
    const repeat = await ask(extra, at);
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, (await alertsFor(extra, WHICH)).length], [1, "failed", 1]);
    assert.deepEqual(await stateOf(other), { order: "completed", payout: SELLER, seller: SELLER, reserves: 0 });
  });
});

test("what the search before a repeat finds unclear holds the payout, however the repeat ends", async (t) => {
  const NOTE = "Paystack has more than one refund with Neo's note: 96, 97", ASIDE = 1_000_00, OTHER = 2_000_00;
  type Found = "unclear" | "pending" | "failing" | "nothing";
  /** Staff ended two refunds, and a chargeback took PART. Now a repeat waits. `found` is what the search says about the older and the newer one. */
  const two = async (...found: [Found, Found]) => {
    const { sale, at, queued: older } = await noResult({ amount: ASIDE });
    await settle(older, at, "absent");
    const newer = await ask(sale, at, OTHER);
    await work(at);
    await askedAgo(newer, 25);
    await settle(newer, at, "absent");
    await db.execute("UPDATE orders SET status = 'completed' WHERE id = $1", [sale.order.id]);
    await report(sale, "opened");
    await report(sale, "lost", { amount: PART });
    assert.equal((await stateOf(sale)).payout, LEFT, "without the repeat the seller can be paid");
    at.answer = "pending";
    const search = { found, count: 0, during: (_asked: Queued) => undefined as unknown };
    at.provider.findRefund = async ({ idempotencyKey }) => {
      const queued = [older, newer].find((ended) => ended.attempt.idempotencyKey === idempotencyKey)!, says = search.found[queued === older ? 0 : 1];
      search.count++;
      await search.during(queued);
      if (says === "unclear") throw new RefundMismatchError(NOTE);
      if (says === "failing") throw new Error("Paystack refund list failed: Bad Gateway");
      return says === "pending" ? { providerReference: refOf(queued), status: "pending", observedAt: new Date().toISOString(), rawPayload: {} } : undefined;
    };
    return { sale, at, older, newer, search, repeat: await ask(sale, at, ASIDE) };
  };
  const holds = async (sale: Sale) => [(await stateOf(sale)).payout, Boolean(await payoutWaitReason(db, sale.payment.id)), (await alertsFor(sale, WHICH)).length];
  const longAgo = (repeat: Queued) => db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ retryingSince: new Date(Date.now() - 2 * HOUR - 1_000).toISOString() }), repeat.command.id]);

  for (const found of [["unclear", "pending"], ["pending", "unclear"]] as Array<[Found, Found]>) await t.test(`another refund is pending and ends the repeat: ${found}`, async () => {
    const { sale, at, older, newer, repeat } = await two(...found), [unclear, pending] = found[0] === "unclear" ? [older, newer] : [newer, older];
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, (await attemptOf(unclear)).status, (await attemptOf(pending)).status], [2, "failed", "failed", "reconciling"]);
    await say(sale, "failed", { ref: refOf(pending), amount: pending.attempt.amount });
    assert.deepEqual([(await attemptOf(pending)).status, ...await holds(sale)], ["failed", 0, true, 1], "nothing but the alert holds the payout now");
    await answer(sale, WHICH, "close");
    assert.deepEqual(await stateOf(sale), { order: "completed", payout: LEFT, seller: LEFT, reserves: 0 });
  });
  for (const [kind, ...found] of [["before", "unclear", "nothing"], ["before", "pending", "unclear"], ["after", "pending", "unclear"], ["gone", "pending", "unclear"]] as Array<[Fault, Found, Found]>) await t.test(`an error at any database call after the search, two hours after the first try: ${kind}, ${found}`, async () => {
    let call = 1;
    for (; call < 150; call++) {
      const { sale, at, older, newer, repeat, search } = await two(...found);
      await longAgo(repeat);
      let broken: ReturnType<typeof breakDatabase> | undefined;
      search.during = (asked) => { if (asked === newer) broken ??= breakDatabase(kind, call); };
      await work(at).catch((error: Error) => assert.match(error.message, /^Connection terminated/)).finally(() => broken!.repair());
      if (!broken!.state.isHit) break;
      const step = `call ${call}`;
      assert.equal((await stateOf(sale)).payout, 0, `${step}: right after the error`);
      for (const later of [90_000, HOUR]) await work(at, { later });
      if ((await attemptOf(older)).status === "reconciling") await say(sale, "failed", { ref: refOf(older), amount: ASIDE });
      const [payout, waits, alerts] = await holds(sale);
      // With the database gone, the alert about the search can stay as well: the repeat is over, so nothing searches again.
      assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, payout, waits, kind === "gone" ? Math.min(Number(alerts), 1) : alerts], [2, "failed", 0, true, 1], step);

    }
    assert.ok(call > 3 && call < 150, `every call was broken once (${call})`);
  });

  /** The first run finds something unclear, and the alert cannot be saved. In the stop alone, or at all. */
  const alertsFail = async (at: Bank, search: { count: number }, where: "in the stop" | "everywhere") => {
    const real = { execute: db.execute, transaction: db.transaction }, inTransaction = new AsyncLocalStorage<true>();
    db.execute = async (sql, values) => {
      if (search.count && /INSERT INTO financial_operations_alerts/.test(sql) && (where === "everywhere" || inTransaction.getStore())) throw new Error("Connection terminated unexpectedly");
      return await real.execute.call(db, sql, values);
    };
    db.transaction = async (action, options) => await real.transaction.call(db, async (on) => await inTransaction.run(true, async () => await action(on)), options) as never;
    try { await work(at); } finally { for (const key of ["execute", "transaction"]) delete (db as unknown as Record<string, unknown>)[key]; }
  };
  for (const next of ["the worker", "the check for old refunds"] as const) await t.test(`the alert could not be saved, and later the search fails and two hours are over: ${next} still holds the payout`, async () => {
    const { sale, at, repeat, search } = await two("unclear", "nothing");
    await longAgo(repeat);
    await alertsFail(at, search, "everywhere");
    assert.deepEqual([(await attemptOf(repeat)).status, (await stateOf(sale)).payout], ["queued", 0]);
    search.found = ["failing", "failing"];
    at.provider.getRefundBalance = () => { throw new Error("Bad Gateway"); };
    if (next === "the worker") await work(at, { later: 90_000 });
    else {
      await db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE id = $1", [repeat.command.id]);
      assert.equal(await recoverStuckRefunds(db), 1);
    }
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, ...await holds(sale)], [2, "failed", 0, true, 1]);
    assert.match((await alertOf(sale, WHICH))!.message, /with Neo's note: 96, 97/, "staff read what the first search found");
  });
  await t.test("the alert could not be saved, and then the search fails for an hour: the repeat is still not sent", async () => {
    const { sale, at, repeat, search } = await two("unclear", "nothing"), hourAgo = new Date(Date.now() - HOUR).toISOString();
    await alertsFail(at, search, "everywhere");
    await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ ...(await getOutboxCommand(db, repeat.command.id)).response as object, searchingSince: hourAgo }), repeat.command.id]);
    search.found = ["failing", "failing"];
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, ...await holds(sale)], [2, "failed", 0, true, 1]);
  });
  await t.test("a chargeback made the order disputed, and an event ends the repeat during the search: the order comes back", async () => {
    const { sale, at, newer, search, repeat } = await two("nothing", "nothing"), ref = `case-2-${sale.payment.id}`;
    for (const status of ["opened", "lost"] as const) await report(sale, status, { amount: ASIDE, ref });
    assert.equal((await stateOf(sale)).order, "disputed", "the repeat still waits");
    await db.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1 WHERE id = $2", [refOf(newer), newer.attempt.id]);
    search.during = async (asked) => { if (asked === newer) for (const status of ["pending", "failed"] as const) await say(sale, status, { ref: refOf(newer), amount: OTHER }); };
    await work(at);
    const { order, reserves } = await stateOf(sale);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, order, reserves, (await holds(sale))[1]], [2, "failed", "completed", 0, false]);
  });
  await t.test("staff close the alert before the repeat could be stopped: it stops then, and the alert does not come back", async () => {
    const { sale, at, search, repeat } = await two("unclear", "nothing");
    await alertsFail(at, search, "in the stop");
    assert.deepEqual([(await attemptOf(repeat)).status, ...await holds(sale)], ["queued", 0, true, 1]);
    await answer(sale, WHICH, "close");
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, ...await holds(sale)], [2, "failed", LEFT, false, 0]);
  });
  await t.test("both are unclear: each has its alert, and the payout waits for both answers", async () => {
    const { sale, at, repeat } = await two("unclear", "unclear");
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, ...await holds(sale)], [2, "failed", 0, true, 2]);
    assert.match((await alertOf(sale, WHICH))!.message, /the paid and the pending ones\. Close this alert only if none is pending and Neo has counted all that are paid\./);
    await answer(sale, WHICH, "close");
    assert.deepEqual(await holds(sale), [0, true, 1]);
    await answer(sale, WHICH, "close");
    assert.deepEqual(await holds(sale), [LEFT, false, 0]);
  });
  for (const found of [["unclear", "failing"], ["failing", "unclear"]] as Array<[Found, Found]>) await t.test(`the search for the other one fails: ${found}`, async () => {
    const { sale, at, repeat } = await two(...found);
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, ...await holds(sale)], [2, "failed", 0, true, 1]);
  });

  /** The provider reports this refund as pending and then as failed, in events of their own. Then somebody asks if the seller can be paid. */
  const reported = async (sale: Sale, queued: Queued) => {
    await say(sale, "pending", { ref: refOf(queued), amount: queued.attempt.amount });
    await say(sale, "failed", { ref: refOf(queued), amount: queued.attempt.amount });
    return await holds(sale);
  };
  for (const [found, slow, about, reference] of [[["unclear", "nothing"], "second", "second", "known"], [["nothing", "unclear"], "second", "first", "known"], [["nothing", "unclear"], "first", "first", "known"], [["nothing", "nothing"], "second", "second", "known"],
    [["unclear", "nothing"], "second", "second", "new"]] as Array<[[Found, Found], string, string, string]>)
    await t.test(`the ${slow} search is slow, and meanwhile the provider reports the ${about} refund as pending and failed, with a ${reference} reference: ${found}`, async () => {
      const { sale, at, older, newer, search, repeat } = await two(...found), told = about === "first" ? older : newer;
      // Neo has the reference of a refund that was open again before staff ended it once more. Then an event about it is no question for staff.
      if (reference === "known") await db.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1 WHERE id = $2", [refOf(told), told.attempt.id]);
      let meanwhile: { states: string[]; holds: Awaited<ReturnType<typeof holds>> } | undefined;
      search.during = async (asked) => {
        if (asked !== (slow === "first" ? older : newer)) return;
        const now = await reported(sale, told);
        meanwhile = { states: [(await attemptOf(repeat)).status, (await attemptOf(told)).status], holds: now };
      };
      await work(at);
      assert.deepEqual(meanwhile!.holds.slice(0, 2), [0, true], `before the search is over: ${JSON.stringify(meanwhile)}`);
      assert.deepEqual(meanwhile!.states, [reference === "known" ? "failed" : "queued", "failed"]);
      assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, (await attemptOf(told)).status], [2, "failed", "failed"]);
      const questions = Number(found.includes("unclear")) + Number(reference === "new");
      assert.deepEqual((await holds(sale))[2], questions);
      for (let answered = 0; answered < questions; answered++) await answer(sale, WHICH, "close");
      assert.deepEqual([await stateOf(sale), await holds(sale)], [{ order: "completed", payout: LEFT, seller: LEFT, reserves: 0 }, [LEFT, false, 0]], "nothing else holds it");
    });
  /** The database goes away when the search begins, for this run and the next tries, and nothing of the search is saved. */
  const outage = async (at: Bank, search: { during: (asked: Queued) => unknown }) => {
    let broken: ReturnType<typeof breakDatabase> | undefined;
    search.during = () => { broken ??= breakDatabase("gone", 1); };
    for (let turn = 0; turn < 3; turn++) await assert.rejects(work(at), /^Error: Connection terminated/);
    broken!.repair();
    search.during = () => undefined;
  };
  for (const says of ["unclear", "nothing", "failing"] as const) await t.test(`the database is gone for the whole search, and then two hours are over and the balance cannot be read: the next search says ${says}`, async () => {
    const { sale, at, search, repeat } = await two("unclear", "nothing");
    await longAgo(repeat);
    await outage(at, search);
    assert.deepEqual([(await attemptOf(repeat)).status, ...await holds(sale)], ["queued", 0, true, 1]);
    const asked = search.count;
    search.found = [says, "nothing"];
    at.provider.getRefundBalance = () => { throw new Error("Bad Gateway"); };
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, search.count - asked], [2, "failed", 2], "it searched before it ended");
    // Without an answer the alert about the search stays. With one, only what staff must judge holds the payout.
    assert.deepEqual(await holds(sale), says === "nothing" ? [LEFT, false, 0] : [0, true, 1]);
    if (says === "failing") {
      await assert.rejects(answer(sale, WHICH, "close"), /^Error: Neo still looks at the provider/);
      await db.execute("UPDATE financial_operations_alerts SET created_at = $1 WHERE entity_id LIKE $2 AND status = 'open'", [new Date(Date.now() - 2 * 60_000).toISOString(), `${sale.payment.id}:search:%`]);
    }
    if (says !== "nothing") await answer(sale, WHICH, "close");
    assert.deepEqual(await stateOf(sale), { order: "completed", payout: LEFT, seller: LEFT, reserves: 0 });
  });
  await t.test("the search fails for an hour: the repeat is sent as before, and no alert stays", async () => {
    const { sale, at, repeat } = await two("failing", "nothing");
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, ...await holds(sale)], [2, "queued", 0, true, 1]);
    const hourAgo = new Date(Date.now() - HOUR).toISOString();
    await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ retryingSince: hourAgo, searchingSince: hourAgo }), repeat.command.id]);
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, (await alertsFor(sale, WHICH)).length], [3, "reconciling", 0]);
  });
  await t.test("nothing is found: the repeat is sent once, also when it has to search twice", async () => {
    const { sale, at, search, repeat } = await two("nothing", "nothing");
    at.answer = "too many requests";
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status, (await alertsFor(sale, WHICH)).length], [3, "queued", 0]);
    at.answer = "pending";
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, search.count, (await attemptOf(repeat)).status, (await alertsFor(sale, WHICH)).length], [4, 4, "reconciling", 0]);
  });
  await t.test("staff cannot close the alert about the search while it runs, and what it then finds unclear holds the payout", async () => {
    const { sale, at, newer, search } = await two("nothing", "unclear");
    search.during = async (asked) => { if (asked === newer) await assert.rejects(answer(sale, WHICH, "close"), /^Error: Neo still looks at the provider/); };
    await work(at);
    assert.deepEqual([at.sent.length, ...await holds(sale)], [2, 0, true, 1]);
  });
});

test("two workers and one repeat: no search ends the hold of another search, and an old page of staff does not either", async (t) => {
  const NOTE = "Paystack has more than one refund with Neo's note: 96, 97", ASIDE = 1_000_00, SECOND = 1_000, MINUTE = 60 * SECOND, RealDate = Date;
  let shift = 0;
  /** Moves every clock of this process, because the queue here uses its own clock and its real time limit. */
  class MovedDate extends RealDate {
    constructor(...input: unknown[]) { if (input.length) super(...(input as [number])); else super(RealDate.now() + shift); }
    static now() { return RealDate.now() + shift; }
  }
  const door = () => { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { open, opened }; };
  type Says = "nothing" | "unclear" | "failing";
  type Look = (index: number) => Promise<Says> | Says;
  /** Staff ended some refunds and a chargeback took PART. Now a repeat waits. Neo knows the reference of the first of them. */
  const start = async (count: number) => {
    const { sale, at, queued } = await noResult({ amount: ASIDE }), ended = [queued];
    await settle(queued, at, "absent");
    for (let more = 1; more < count; more++) { const next = await ask(sale, at, ASIDE); await work(at); await askedAgo(next, 25); await settle(next, at, "absent"); ended.push(next); }
    await db.execute("UPDATE orders SET status = 'completed' WHERE id = $1", [sale.order.id]);
    await report(sale, "opened");
    await report(sale, "lost", { amount: PART });
    await db.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1 WHERE id = $2", [refOf(ended[0]!), ended[0]!.attempt.id]);
    at.answer = "pending";
    const before = at.sent.length, repeat = await ask(sale, at, ASIDE);
    /** One worker of its own process: it takes work from the queue until a refund comes, and its searches say what `look` says. */
    const worker = async (name: string, on: AppDatabase, look: Look) => {
      let took = false;
      const provider: PaymentProvider = { ...at.provider, findRefund: async ({ idempotencyKey }) => {
        const says = await look(ended.findIndex((one) => one.attempt.idempotencyKey === idempotencyKey));
        if (says === "unclear") throw new RefundMismatchError(NOTE);
        if (says === "failing") throw new Error("Bad Gateway");
        return undefined;
      } };
      for (let turn = 0; turn < 20 && !took; turn++) {
        const { outbox } = await runDurableWorkerOnce(on, { inbox: () => undefined, outbox: async (command) => {
          if (command.commandType !== "payment_refund") return undefined;
          took = true;
          // The real worker gives its handler a copy, too.
          return await deliverPaymentRefundCommand(on, structuredClone(command) as OutboxCommand<PaymentRefundCommandPayload>, provider, true);
        } }, { workerId: name });
        if (!outbox) break;
      }
      return took;
    };
    /** The provider reports the first refund as pending and then as failed. That ends a repeat that still waits. */
    let isTold = false;
    const tell = async () => { if (isTold) return; isTold = true; for (const status of ["pending", "failed"] as const) await say(sale, status, { ref: refOf(ended[0]!), amount: ASIDE }); };
    const now = async () => ({ repeat: (await attemptOf(repeat)).status, payout: (await stateOf(sale)).payout, alerts: (await alertsFor(sale, WHICH)).length });
    return { sale, at, ended, repeat, worker, tell, now, sent: () => at.sent.length - before };
  };
  const scene = async (name: string, run: () => Promise<void>) => await t.test(name, async () => {
    shift = 0;
    globalThis.Date = MovedDate as DateConstructor;
    try { await run(); } finally { globalThis.Date = RealDate; }
  });
  /** The first worker hangs in its last search for longer than its claim lasts, so another worker can take the refund. */
  const slowFirst = async (says: Says) => {
    const made = await start(3), last = door(), answer = door();
    const first = made.worker("first", db, async (index) => { if (index < 2) { shift += 9 * SECOND; return "nothing"; } last.open(); await answer.opened; return says; });
    await Promise.race([last.opened, first]);
    shift += 31 * SECOND;
    return { ...made, first, answer };
  };

  await scene("the second one is done first, and then the first one finds something unclear", async () => {
    const { first, answer, worker, tell, now, sent } = await slowFirst("unclear");
    let looked = 0;
    const took = await worker("second", peer, async () => { looked++; await tell(); return "nothing" as const; });
    await tell();
    const during = await now();
    answer.open();
    await first;
    assert.deepEqual({ took, looked, during, after: await now(), sent: sent() },
      { took: true, looked: 0, during: { repeat: "failed", payout: 0, alerts: 1 }, after: { repeat: "failed", payout: 0, alerts: 1 }, sent: 0 });
  });
  await scene("the first one is done first and finds nothing, while the second one still searches", async () => {
    const { first, answer, worker, tell, now, sent } = await slowFirst("nothing"), looks = door(), end = door();
    let isSearching = false;
    const second = worker("second", peer, async () => { isSearching = true; looks.open(); await end.opened; isSearching = false; return "unclear" as const; });
    await Promise.race([looks.opened, second]);
    await tell();
    answer.open();
    await first;
    const during = { isSearching, ...await now() };
    end.open();
    await second;
    assert.deepEqual({ during, after: await now(), sent: sent() },
      { during: { isSearching: false, repeat: "failed", payout: LEFT, alerts: 0 }, after: { repeat: "failed", payout: LEFT, alerts: 0 }, sent: 0 });
  });
  for (const [name, firstSays] of [["the refund had to wait after it, because the provider was busy", "nothing"], ["it failed", "failing"]] as Array<[string, Says]>)
    await scene(`staff answer a page about an earlier search during the next one, and ${name}`, async () => {
      const { sale, at, worker, tell, now } = await start(1);
      let page: Shown | undefined, refused = "", during: unknown;
      at.answer = "too many requests";
      await worker("first", db, async () => { page = await alertOf(sale, WHICH); return firstSays; });
      shift += 16 * MINUTE;
      await worker("second", peer, async () => {
        await decideChargedTwice(db, { actor: admin, alertId: page!.id, decision: "close", note: "None is pending." }).catch((error: Error) => { refused = error.message; });
        await tell();
        during = await now();
        return "unclear" as const;
      });
      assert.deepEqual({ refused, during, after: await now() },
        { refused: "This alert is already closed.", during: { repeat: "failed", payout: 0, alerts: 1 }, after: { repeat: "failed", payout: 0, alerts: 1 } });
    });
  for (const says of ["nothing", "unclear"] as const) await scene(`the first one is gone for good, and the next search says ${says}`, async () => {
    const { sale, worker, now, sent } = await slowFirst("nothing");
    const looks = new Array<number>(), look = async (index: number) => { looks.push(index); return says; };
    await worker("second", peer, look);
    const waits = { looks: looks.length, ...await now() };
    shift += 2 * MINUTE;
    await worker("second", peer, look);
    assert.deepEqual({ waits, looks, after: await now(), sent: sent() }, says === "nothing"
      ? { waits: { looks: 0, repeat: "queued", payout: 0, alerts: 1 }, looks: [0, 1, 2], after: { repeat: "reconciling", payout: 0, alerts: 0 }, sent: 1 }
      : { waits: { looks: 0, repeat: "queued", payout: 0, alerts: 1 }, looks: [0, 1, 2], after: { repeat: "failed", payout: 0, alerts: 3 }, sent: 0 });
    if (says === "nothing") return;
    for (let answered = 0; answered < 3; answered++) await answer(sale, WHICH, "close");
    assert.deepEqual([(await stateOf(sale)).payout, (await alertsFor(sale, WHICH)).length], [LEFT, 0]);
  });
  await scene("a search of many refunds takes more than two minutes, and no other worker takes over", async () => {
    const { worker, now, sent } = await start(3), last = door(), end = door();
    const first = worker("first", db, async (index): Promise<Says> => { if (index < 2) shift += 80 * SECOND; else { last.open(); await end.opened; } return "nothing"; });
    await Promise.race([last.opened, first]);
    let looked = 0;
    const second = async () => await worker("second", peer, () => { looked++; return "nothing"; });
    assert.equal(await second(), false, "the first one still has the refund");
    shift += 31 * SECOND;
    assert.equal(await second(), true, "it hangs, but it gave a sign a moment ago");
    end.open();
    await first;
    assert.deepEqual([looked, await now(), sent()], [0, { repeat: "reconciling", payout: 0, alerts: 0 }, 1]);
  });
  await scene("the first one slept for minutes, and another one took over: it stops, and what it had asked still counts", async () => {
    const { worker, tell, now, sent, ...made } = await start(3), asked = door(), answered = door(), second = { looks: door(), end: door() };
    const looks = new Array<number>();
    const first = worker("first", db, async (index): Promise<Says> => { looks.push(index); asked.open(); await answered.opened; return "unclear"; });
    await Promise.race([asked.opened, first]);
    shift += 3 * MINUTE;
    const other = worker("second", peer, async (index): Promise<Says> => { if (index === 2) { second.looks.open(); await second.end.opened; } return "nothing"; });
    await Promise.race([second.looks.opened, other]);
    await tell();
    const during = await now();
    answered.open();
    await first;
    const stopped = await now();
    second.end.open();
    await other;
    assert.deepEqual({ looks, during, stopped, after: await now(), sent: sent() }, { looks: [0], during: { repeat: "failed", payout: 0, alerts: 1 },
      stopped: { repeat: "failed", payout: 0, alerts: 2 }, after: { repeat: "failed", payout: 0, alerts: 1 }, sent: 0 });
    await answer(made.sale, WHICH, "close");
    assert.equal((await stateOf(made.sale)).payout, LEFT, "nothing else holds it");
  });
  await scene("each of four searches fails after nine seconds: no other worker takes the refund, and the repeat is sent after an hour, not before", async () => {
    const { repeat, worker, now, sent } = await start(4), minutes = new Array<number>(), from = Date.now();
    for (let run = 0; run < 8 && !sent(); run++) {
      let tookToo = false;
      await worker("first", db, async (index): Promise<Says> => { shift += 9 * SECOND; if (index === 3) tookToo = await worker("second", peer, () => "nothing"); return "failing"; });
      assert.deepEqual([tookToo, (await now()).payout], [false, 0]);
      if (!sent()) assert.ok(((await getOutboxCommand(db, repeat.command.id)).response as { searchingSince?: string }).searchingSince, "the hour goes on");
      minutes.push(Math.round((Date.now() - from) / MINUTE));
      shift += 16 * MINUTE;
    }
    assert.deepEqual([minutes, await now(), sent()], [[1, 17, 34, 50, 67], { repeat: "reconciling", payout: 0, alerts: 0 }, 1]);
  });
  await scene("a run that hung cannot end the claim of a later run, also when both have the same worker name", async () => {
    const { repeat, worker, now, sent } = await start(3), looks = [door(), door()] as const, ends = [door(), door()] as const;
    const run = (index: 0 | 1, on: AppDatabase, says: Says) => worker("same", on, async () => { looks[index].open(); await ends[index].opened; return says; });
    const first = run(0, db, "failing");
    await Promise.race([looks[0].opened, first]);
    shift += 3 * MINUTE;
    const second = run(1, peer, "nothing");
    await Promise.race([looks[1].opened, second]);
    const claim = async () => { const { status, leaseOwner, leaseExpiresAt, response } = await getOutboxCommand(db, repeat.command.id); return { status, leaseOwner, leaseExpiresAt, response }; };
    const before = await claim();
    ends[0].open();
    await first;
    assert.deepEqual([before.status, await claim()], ["processing", before]);
    ends[1].open();
    await second;
    assert.deepEqual([await now(), sent()], [{ repeat: "reconciling", payout: 0, alerts: 0 }, 1]);
  });
  /** The seller asks for the payout now. The bank account is approved. */
  const askPayout = async (sale: Sale) => {
    const seller = { actorType: "user" as const, actorId: (await db.queryOne<{ id: string }>("SELECT owner_user_id AS id FROM merchants WHERE id = $1", [sale.merchantId]))!.id }, payouts = createMockPayoutProvider();
    await payoutLedgerForMerchant(db, sale.merchantId);
    const { id } = (await db.queryOne<{ id: string }>("SELECT id FROM payouts WHERE order_id = $1", [sale.order.id]))!;
    const { attempt } = await queuePayoutTransfer(db, { actor: seller, payoutId: id, provider: payouts, transfersEnabled: true }).catch(() => ({ attempt: undefined }));
    return attempt ? attempt.amount : 0;
  };
  const approveBank = async (sale: Sale) => {
    await db.execute("UPDATE payments SET provider_fee = 0 WHERE id = $1", [sale.payment.id]);
    const { id } = (await db.queryOne<{ id: string }>("SELECT owner_user_id AS id FROM merchants WHERE id = $1", [sale.merchantId]))!;
    const seen = { actor: { actorType: "user" as const, actorId: id }, encryptionSecret: "refund-test-secret-with-32-characters", ownerId: sale.merchantId, ownerType: "merchant" as const, provider: createMockPayoutProvider() };
    const { attempt } = await startPayoutVerification(db, { ...seen, callbackUrl: "https://app.example.test/payout-verification", consent: true, source: "web" });
    await refreshPayoutVerification(db, { ...seen, attemptId: attempt.id });
    await reviewPayoutVerification(db, { actor: admin, attemptId: attempt.id, decision: "approve", notes: "Approved.", ownerId: sale.merchantId, ownerType: "merchant" });
  };
  const closeNow = async (sale: Sale) => await answer(sale, WHICH, "close").then(() => "closed", (error: Error) => error.message.replace(/Z\b.*/, "Z").replace(/\d{4}-\S+Z/, "TIME"));
  for (const order of ["staff, then the events", "the events, then staff"] as const) await scene(`staff close the alert of a search that runs now, from a new page: ${order}`, async () => {
    const { sale, worker, tell, now, sent } = await start(2);
    await approveBank(sale);
    let during: unknown, page: Shown | undefined;
    await worker("first", db, async (index): Promise<Says> => {
      if (index < 1) return "nothing";
      page = await alertOf(sale, WHICH);
      if (order === "the events, then staff") await tell();
      const said = await closeNow(sale);
      await tell();
      during = { said, ...await now(), paidOut: await askPayout(sale) };
      return "unclear";
    });
    assert.deepEqual({ during, after: await now(), sent: sent() }, { during: { said: "Neo still looks at the provider for the earlier refunds of this payment. You can answer this alert from TIME", repeat: "failed", payout: 0, alerts: 1, paidOut: 0 },
      after: { repeat: "failed", payout: 0, alerts: 1 }, sent: 0 });
    assert.match(page!.waitsFor!, /^Neo still looks at the provider/, "the page shows no buttons");
    assert.equal(await closeNow(sale), "closed", "the search is over, so staff can answer what it found");
    assert.deepEqual([(await now()).payout, await askPayout(sale)], [LEFT, LEFT]);
  });
  for (const isEnded of [true, false]) await scene(`staff close the alert of a search that stopped, and ${isEnded ? "the repeat has ended" : "the repeat still waits"}: the old search does not go on`, async () => {
    const { sale, worker, tell, now, sent } = await start(3), asked = door(), end = door(), looks = new Array<number>();
    const first = worker("first", db, async (index): Promise<Says> => { looks.push(index); asked.open(); await end.opened; return "nothing"; });
    await Promise.race([asked.opened, first]);
    if (isEnded) await tell();
    shift += 3 * MINUTE;
    assert.equal(await closeNow(sale), "closed");
    const closed = await now();
    end.open();
    await first;
    assert.deepEqual({ looks, closed, after: await now(), sent: sent() }, isEnded
      ? { looks: [0], closed: { repeat: "failed", payout: LEFT, alerts: 0 }, after: { repeat: "failed", payout: LEFT, alerts: 0 }, sent: 0 }
      : { looks: [0], closed: { repeat: "queued", payout: 0, alerts: 0 }, after: { repeat: "queued", payout: 0, alerts: 0 }, sent: 0 });
    if (isEnded) return;
    shift += 2 * MINUTE;
    await worker("first", db, () => "nothing");
    assert.deepEqual([await now(), sent()], [{ repeat: "reconciling", payout: 0, alerts: 0 }, 1]);
  });
  await scene("a search that hung goes on at the very moment when staff close its alert: its sign waits, and then it stops", async () => {
    const { sale, worker, tell, now, sent } = await start(3), asked = door(), end = door(), looks = new Array<number>();
    const first = worker("first", peer, async (index): Promise<Says> => { looks.push(index); asked.open(); await end.opened; return "nothing"; });
    await Promise.race([asked.opened, first]);
    await tell();
    shift += 3 * MINUTE;
    const { queryOne } = db;
    let isWaiting: unknown;
    // Between the check and the end of the staff action, the worker gets its answer and wants to go on.
    db.queryOne = async (sql, values) => {
      const row = await queryOne.call(db, sql, values);
      if (/^SELECT created_at FROM financial_operations_alerts WHERE id = /.test(sql)) {
        end.open();
        isWaiting = await Promise.race([first.then(() => "went on"), new Promise((resolve) => { setTimeout(resolve, 500, "waits"); })]);
      }
      return row as never;
    };
    const page = (await db.queryOne<{ id: string }>("SELECT id FROM financial_operations_alerts WHERE entity_id LIKE $1 AND status = 'open'", [`${sale.payment.id}:search:%`]))!;
    try { await decideChargedTwice(db, { actor: admin, alertId: page.id, decision: "close", note: "None is pending." }); } finally { db.queryOne = queryOne; end.open(); }
    await first;
    assert.deepEqual({ isWaiting, looks, ...await now(), sent: sent() }, { isWaiting: "waits", looks: [0], repeat: "failed", payout: LEFT, alerts: 0, sent: 0 });
  });
  for (const [firstSays, secondSays, order] of [["nothing", "unclear", "first"], ["nothing", "unclear", "second"], ["nothing", "nothing", "first"], ["nothing", "nothing", "second"], ["failing", "unclear", "first"]] as Array<[Says, Says, string]>)
    await scene(`the first one hangs in its last search until another one took over: it says ${firstSays}, the other ${secondSays}, and the ${order} one is done first`, async () => {
      const { repeat, worker, now, sent } = await start(3), looks = [door(), door()] as const, ends = [door(), door()] as const;
      // The hour of failed searches is over. So a search that fails does not stop the repeat any more.
      if (firstSays === "failing") await db.execute("UPDATE outbox_commands SET response_json = $1 WHERE id = $2", [JSON.stringify({ searchingSince: new Date(Date.now() - 2 * HOUR).toISOString() }), repeat.command.id]);
      const run = (name: string, on: AppDatabase, own: 0 | 1, says: Says) => worker(name, on, async (index): Promise<Says> => { if (index < 2) return "nothing"; looks[own].open(); await ends[own].opened; return says; });
      const first = run("first", db, 0, firstSays);
      await Promise.race([looks[0].opened, first]);
      shift += 3 * MINUTE;
      const second = run("second", peer, 1, secondSays);
      await Promise.race([looks[1].opened, second]);
      const all = [first, second] as const, [one, other] = order === "first" ? [0, 1] as const : [1, 0] as const;
      ends[one].open();
      await all[one];
      const between = { ...await now(), sent: sent() };
      ends[other].open();
      await all[other];
      const isSent = secondSays === "nothing", done = isSent ? { repeat: "reconciling", payout: 0, alerts: 0, sent: 1 } : { repeat: "failed", payout: 0, alerts: 1, sent: 0 };
      assert.deepEqual({ between, after: { ...await now(), sent: sent() } }, { between: order === "first" ? { repeat: "queued", payout: 0, alerts: 1, sent: 0 } : done, after: done });
    });
  await scene("one worker, and nothing is unclear: the repeat is sent at once, and nothing holds the payout when it has failed", async () => {
    const { sale, repeat, worker, now, sent } = await start(3);
    await worker("first", db, () => "nothing");
    assert.deepEqual([await now(), sent()], [{ repeat: "reconciling", payout: 0, alerts: 0 }, 1]);
    await say(sale, "failed", { ref: `refund-${repeat.attempt.idempotencyKey}`, amount: ASIDE });
    assert.deepEqual(await now(), { repeat: "failed", payout: LEFT, alerts: 0 });
  });
});

test("an old refund that met a database error is taken up again, after the others, and staff read what is true", async () => {
  for (const [row, text] of [[OLD_ROWS[5], /Neo had not sent it when this happened, so the buyer had no money from it/], [OLD_ROWS[0], /the provider may have made this refund/]] as const) {
    const at = searchable("pending", false), first = await oldRow(at, row!), second = await oldRow(at, OLD_ROWS[5]!), { transaction } = db;
    db.transaction = async () => { throw new Error("deadlock detected"); };
    try { assert.equal(await recoverStuckRefunds(db, 1), 1); } finally { db.transaction = transaction; delete (db as Partial<AppDatabase>).transaction; }
    assert.match((await alertsFor(first.sale, "refund_stuck", first.queued.attempt.id))[0]!.message, text);
    assert.equal(await recoverStuckRefunds(db, 1), 1);
    assert.deepEqual([(await attemptOf(second.queued)).status, (await attemptOf(first.queued)).status], ["failed", row![0]], "the other one goes first");
    assert.equal(await recoverStuckRefunds(db, 1), 1);
    await work(at);
    assert.equal((await attemptOf(first.queued)).status, row![2] ? "reconciling" : "failed");
    assert.equal(at.sent.length, row![2] ? 1 : 0);
    assert.equal(await recoverStuckRefunds(db), 0);
  }
});

test("staff, the worker and the provider's event at the same moment: one of them wins, on separate connections", async (t) => {
  const outcomes = async (...actions: Array<() => Promise<unknown>>) => (await Promise.allSettled(actions.map((action) => action()))).map((result) => result.status === "fulfilled" ? "ok" : String(result.reason.message));
  const slow = async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return undefined; };
  for (const order of [[0, 1], [1, 0]] as const) {
    for (const [name, answers] of [["two that say it is not there", ["absent", "absent"]], ["one that finds it and one that does not", ["found", "absent"]], ["two references", ["found", "found"]]] as const) await t.test(`${name}, ${order}`, async () => {
      const { sale, at, queued, amount } = await noResult({ amount: PART });
      knows(at, sale, amount, { status: "succeeded" }); at.provider.findRefund = slow;
      const both = order.map((index) => () => settle(queued, at, answers[index]!, { reference: `${refOf(queued)}-${index}`, on: index ? peer : db }));
      const results = await outcomes(...both);
      assert.deepEqual([results.filter((result) => result === "ok").length, results.filter((result) => /no longer waits for an answer/.test(result)).length], [1, 1]);
      assert.deepEqual([(await auditsOf(queued)).length, (await stateOf(sale)).reserves], [1, 0]);
    });
    await t.test(`the event of the refund, ${order}`, async () => {
      const { sale, at, queued } = await noResult({ amount: PART });
      at.provider.findRefund = slow;
      const both = [() => settle(queued, at, "absent"), () => say(sale, "succeeded", { on: peer })];
      const results = await outcomes(both[order[0]]!, both[order[1]]!);
      assert.ok(results.some((result) => result === "ok"));
      const isEnded = (await auditsOf(queued)).length === 1;
      assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves, (await afterAll(sale, queued)).length], ["succeeded", PART - FULL, 0, isEnded ? 1 : 0]);
    });
    await t.test(`the worker that looks for it, ${order}`, async () => {
      const { sale, at, queued } = await noResult({ amount: PART });
      await workerDied(queued);
      at.provider.findRefund = slow;
      const both = [() => settle(queued, at, "absent", { on: peer }), () => work(at)];
      const results = await outcomes(both[order[0]]!, both[order[1]]!);
      // The worker may have written down meanwhile that the refund waits. Then staff look again and say it once more.
      const said = results[order.indexOf(0)]!;
      if (said !== "ok") { assert.match(said, /changed while Neo asked the provider/); await settle(queued, at, "absent"); }
      assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await stateOf(sale)).reserves], [1, "failed", 0]);

      assert.equal((await ask(sale, at, PART)).duplicate, false, "and the queue is free for a new one");
      at.answer = "pending";
      await work(at);
      assert.equal(at.sent.length, 2);
    });
  }
});

test("staff wait for the provider without a lock, and what happens meanwhile makes the answer old", async (t) => {
  /** Runs `meanwhile` on another connection while the provider is asked. It cannot end if the payment is locked. */
  const during = async (answer: "found" | "absent", meanwhile: (input: Awaited<ReturnType<typeof noResult>>) => Promise<unknown>, died = false) => {
    const input = await noResult({ amount: PART }), { at, sale, queued } = input;
    if (died) await workerDied(queued);
    let calls = 0;
    const wait = async () => {
      calls++;
      let timer: NodeJS.Timeout | undefined;
      try { await Promise.race([meanwhile(input), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the payment is locked")), 5_000); })]); } finally { clearTimeout(timer); }
    };
    knows(at, sale, PART);
    const { getRefundStatus } = at.provider;
    at.provider.getRefundStatus = async (request) => { await wait(); return await getRefundStatus!(request); };
    at.provider.findRefund = async () => { await wait(); return undefined; };
    const result = await settle(queued, at, answer).then(() => "ok", (error: Error) => error.message);
    assert.equal(calls, 1);
    return { ...input, result };
  };
  for (const answer of ["found", "absent"] as const) {
    await t.test(`${answer}: nothing happens`, async () => {
      const { result } = await during(answer, async () => undefined);
      assert.equal(result, "ok");
    });
    await t.test(`${answer}: the result arrives`, async () => {
      const { sale, queued, result } = await during(answer, ({ sale }) => say(sale, "succeeded", { ref: "meanwhile-" + sale.payment.id, on: peer }));
      assert.match(result, /no longer waits for an answer: it is succeeded/);
      assert.deepEqual([(await attemptOf(queued)).status, await owed(sale, "psp_clearing"), (await stateOf(sale)).reserves, (await auditsOf(queued)).length, (await afterAll(sale, queued)).length], ["succeeded", PART - FULL, 0, 0, 0]);
    });
    await t.test(`${answer}: the worker writes down that the refund waits`, async () => {
      const { sale, queued, result } = await during(answer, ({ queued }) => peer.execute("UPDATE payment_adjustment_attempts SET status = 'reconciling', updated_at = $1 WHERE id = $2", [new Date().toISOString(), queued.attempt.id]), true);
      assert.match(result, /changed while Neo asked the provider\. Nothing was changed\./);
      assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves, (await auditsOf(queued)).length], ["reconciling", 1, 0]);
    });
  }
  for (const kind of ["payment", "payout"] as const) for (const answer of ["found", "absent"] as const) await t.test(`${answer}: the answer waits while the ${kind} is locked`, async () => {
    const { sale, at, queued } = await noResult({ amount: PART });
    knows(at, sale, PART);
    const payout = (await db.queryOne<{ id: string }>("SELECT id FROM payouts WHERE order_id = $1", [sale.order.id]))!;
    let settling: Promise<void> | undefined;
    await peer.withAdvisoryLock(kind === "payment" ? `payment-adjustment:${sale.payment.id}` : `payout-transfer:${payout.id}`, async () => {
      settling = settle(queued, at, answer);
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal((await auditsOf(queued)).length, 0);
    });
    await settling;
    assert.equal((await auditsOf(queued)).length, 1);
  });
  await t.test("absent: the provider reports it as pending, without a reference", async () => {
    const { sale, at, queued, result } = await during("absent", ({ sale }) => say(sale, "pending", { ref: `no-reference:${sale.payment.id}`, on: peer }));
    assert.match(result, /changed while Neo asked the provider/);
    await refuses(sale, () => settle(queued, at, "absent"), /too early/);
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves], ["reconciling", 1]);
  });
  await t.test("found: another refund gets the reference", async () => {
    const other = await noResult({ amount: PART });
    const { sale, queued, result } = await during("found", ({ queued }) => peer.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1 WHERE id = $2", [refOf(queued), other.queued.attempt.id]));
    assert.match(result, /already has it for another refund\. .*Nothing was changed\./);
    assert.deepEqual([(await attemptOf(queued)).providerReference, (await stateOf(sale)).reserves, (await auditsOf(queued)).length], [undefined, 1, 0]);
  });
});

test("staff settle a refund whose command is dead", async (t) => {
  /** The worker stopped during the call, and the queue gave the command up. Nobody looks for the refund any more. */
  const dead = async () => {
    const input = await noResult({ amount: PART });
    await workerDied(input.queued);
    await db.execute("UPDATE outbox_commands SET status = 'dead_letter', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1", [input.queued.command.id]);
    await db.execute("UPDATE payment_adjustment_attempts SET updated_at = $1 WHERE id = $2", [new Date(Date.now() - HOUR).toISOString(), input.queued.attempt.id]);
    assert.equal((await attemptOf(input.queued)).status, "processing");
    assert.ok((await paymentAdjustmentOperationsPage(db)).maybeSent.some(({ attempt }) => attempt.id === input.queued.attempt.id), "staff see it");
    return input;
  };
  const again = async ({ sale, at }: Awaited<ReturnType<typeof dead>>) => {
    at.answer = "pending";
    const repeat = await ask(sale, at, PART);
    await work(at);
    assert.deepEqual([repeat.duplicate, at.sent.length, (await attemptOf(repeat)).status], [false, 2, "reconciling"], "a new one is sent");
  };
  await t.test("the provider has no such refund", async () => {
    const input = await dead();
    await settle(input.queued, input.at, "absent");
    assert.deepEqual([(await attemptOf(input.queued)).status, (await getOutboxCommand(db, input.queued.command.id)).status, (await stateOf(input.sale)).reserves], ["failed", "cancelled", 0]);
    await again(input);
  });
  for (const status of ["succeeded", "failed"] as const) await t.test(`the refund is at the provider and ${status}`, async () => {
    const input = await dead(), { sale, at, queued } = input;
    knows(at, sale, PART, { status });
    await settle(queued, at, "found");
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves, await owed(sale, "psp_clearing")], [status, 0, status === "succeeded" ? PART - FULL : -FULL]);
    await work(at);
    assert.equal(at.sent.length, 1);
    if (status === "failed") await again(input);
  });
  await t.test("the refund is at the provider and has no result yet", async () => {
    const { sale, at, queued } = await dead();
    knows(at, sale, PART);
    await settle(queued, at, "found");
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves], ["reconciling", 1]);
    await say(sale, "succeeded", { ref: refOf(queued) });
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves, await owed(sale, "psp_clearing")], ["succeeded", 0, PART - FULL]);
  });
});

test("staff settle an old refund before, while and after Neo takes it up again", async (t) => {
  const isShown = async (queued: Queued) => (await paymentAdjustmentOperationsPage(db)).maybeSent.some(({ attempt }) => attempt.id === queued.attempt.id);
  const isOver = async (at: Bank, sale: Sale, queued: Queued) => {
    assert.equal(await recoverStuckRefunds(db), 0);
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await getOutboxCommand(db, queued.command.id)).status, (await stateOf(sale)).reserves, await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id)], [1, "failed", "cancelled", 0, []]);
  };
  await t.test("before", async () => {
    const at = searchable("pending", false), { sale, queued } = await oldRow(at, ["reconciling", "dead_letter", true]);
    assert.ok(await isShown(queued), "it has no alert, but the page shows it");
    await settle(queued, at, "absent");
    await isOver(at, sale, queued);
  });
  await t.test("while", async () => {
    const at = searchable("pending", false), { sale, queued } = await oldRow(at, ["reconciling", "dead_letter", true]), search = at.provider.findRefund!;
    at.provider.findRefund = async (request) => { assert.equal(await recoverStuckRefunds(peer), 1); return await search(request); };
    await assert.rejects(settle(queued, at, "absent"), /changed while Neo asked the provider\. Nothing was changed/);
    at.provider.findRefund = search;
    assert.deepEqual([(await attemptOf(queued)).status, await isShown(queued)], ["processing", false], "the worker is about to look for it");
    await work(at);
    assert.deepEqual([await isShown(queued), (await alertsFor(sale, "refund_outcome_unknown", queued.attempt.id)).length], [true, 1]);
    await settle(queued, at, "absent");
    await isOver(at, sale, queued);
  });
  await t.test("after, from an old page, and nobody wrote down when Neo had asked", async () => {
    const at = searchable("pending", false), { sale, queued } = await oldRow(at, ["processing", "reconciling", true]);
    await db.execute("UPDATE payment_adjustment_attempts SET started_at = NULL, created_at = $1 WHERE id = $2", [new Date(Date.now() - 90 * 24 * HOUR).toISOString(), queued.attempt.id]);
    assert.equal(await recoverStuckRefunds(db), 1);
    await settle(queued, at, "absent");
    await isOver(at, sale, queued);
  });
});

test("the staff answers with the real adapters", async (t) => {
  const refund = (real: { sale: Sale; key: string }, more: object = {}) => ({ id: 91, status: "processed", amount: PART, currency: "NGN", merchant_note: real.key, transaction: 555, transaction_reference: real.sale.payment.providerReference, ...more });
  await t.test("Paystack has it", async () => {
    let more: object = { merchant_note: "Refund by hand" };
    const real = await realProvider("paystack", { post: unavailable, list: () => Response.json({ status: true, data: refund(real, more) }) });
    await real.run();
    await db.execute("UPDATE payments SET provider_transaction_id = '555' WHERE id = $1", [real.sale.payment.id]);
    const answer = () => real.during(() => settle(real.queued, real, "found", { reference: "91" }));
    await refuses(real.sale, answer, /does not have the note of this one/);
    more = { merchant_note: undefined };
    await refuses(real.sale, answer, /has no note, and Neo sends one with every refund/);
    more = { currency: "usd" };
    await refuses(real.sale, answer, /is in USD, and this one is in NGN/);
    more = { transaction: { id: 556 } };
    await refuses(real.sale, answer, /for another payment/);
    more = {};
    await answer();
    assert.equal(real.calls.lists.at(-1)!.pathname, "/refund/91");
    assert.equal((await attemptOf(real.queued)).status, "succeeded");
  });
  for (const learnt of ["a poll", "the search"] as const) await t.test(`Paystack's event has the other reference of a repeat, and Neo knows it from ${learnt}`, async () => {
    let post = unavailable, list: object[] = [];
    const id = learnt === "a poll" ? 95 : 98;
    const real = await realProvider("paystack", { post: () => post(), list: (page) => Number.isNaN(page) || page === 0 ? Response.json({ status: true, data: list[0] }) : list as Listed[] });
    await real.run();
    await askedAgo(real.queued, 25);
    await real.during(() => settle(real.queued, real, "absent"));
    if (learnt === "a poll") post = () => Response.json({ status: true, data: { id, status: "pending" } });
    const repeat = await real.during(() => ask(real.sale, real as never, PART));
    await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE status = 'pending' AND id <> $1", [repeat.command.id]);
    await real.run();
    list = [refund({ sale: real.sale, key: repeat.attempt.idempotencyKey }, { id, refund_reference: `TRF_${id}` })];
    if (learnt === "a poll") await real.during(() => pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: repeat.attempt.id, provider: real.provider, note: "Now." }));
    else await real.run(HOUR);
    const attempt = await attemptOf(repeat);
    assert.deepEqual([attempt.status, attempt.providerReference, attempt.providerCaseReference], ["succeeded", String(id), `TRF_${id}`]);
    const event = { kind: "adjustment", eventId: randomUUID(), providerReference: real.sale.payment.providerReference, providerCaseReference: `TRF_${id}`, adjustmentType: "refund", status: "succeeded", amount: PART, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } as const;
    assert.deepEqual([(await processPaymentAdjustmentEvent(db, { provider: "paystack", event })).outcome, await alertOf(real.sale, WHICH)], ["observed", undefined], "nobody is asked");
  });
  for (const [name, rows] of [["more than one refund", [{}, { id: 97 }]], ["another amount", [{ amount: 1 }]]] as const) await t.test(`Paystack shows the ended refund with ${name}: the repeat is not sent, also not later`, async () => {
    let list: object[] = [];
    const real = await realProvider("paystack", { post: unavailable, list: () => list as Listed[] });
    await real.run();
    await askedAgo(real.queued, 25);
    await real.during(() => settle(real.queued, real, "absent"));
    list = rows.map((row) => refund(real, { id: 96, ...row }));
    const repeat = await real.during(() => ask(real.sale, real as never, PART));
    for (const later of [0, 2 * HOUR]) await real.run(later);
    assert.deepEqual([real.calls.posts, (await attemptOf(repeat)).status, (await stateOf(real.sale)).reserves], [1, "failed", 0]);
    assert.match((await alertsFor(real.sale, "refund_not_sent", repeat.attempt.id))[0]!.message, /Neo first looked for the earlier refund on this payment, which staff had recorded as not made: Paystack has .* with Neo's note.*\. The buyer may already have that money\. Check it at the provider before anybody sends money again\./);
  });
  await t.test("Paystack does not have it, or its list says that a person must look", async () => {
    let made: Listed[] | Response = [];
    const real = await realProvider("paystack", { post: unavailable, list: () => made });
    await real.run();
    await askedAgo(real.queued, 25);
    const answer = () => real.during(() => settle(real.queued, real, "absent"));
    const item = { id: 92, status: "processed", amount: PART, currency: "NGN", merchant_note: real.key };
    for (const [list, reason] of [
      [[item], /does have this refund: its reference is 92/],
      [[{ ...item, amount: 1 }], /refund 92 with Neo's note, but for another amount or currency/], [[item, { ...item, id: 93 }], /more than one refund with Neo's note: 92, 93/],
      [unavailable(), /search failed/], [Array.from({ length: 100 }, () => ({ id: 1 })), /more than 2000 refunds/],
    ] as Array<[Listed[] | Response, RegExp]>) { made = list; await refuses(real.sale, answer, reason); }
    made = [];
    await answer();
    assert.deepEqual([(await attemptOf(real.queued)).status, real.calls.posts], ["failed", 1]);
  });
  await t.test("Flutterwave, which cannot be searched and does not say in a way Neo knows which payment a refund is for", async () => {
    // An answer as in Flutterwave's reference, for this payment. Neo does not even ask.
    const real = await realProvider("flutterwave", { post: unavailable, list: () => Response.json({ status: "success", data: { id: 94, amount_refunded: PART / 100, transaction_id: 777, flw_ref: "FLW-1", status: "completed-mpgs" } }) });
    await real.run();
    await db.execute("UPDATE payments SET provider_transaction_id = '777' WHERE id = $1", [real.sale.payment.id]);
    const reason = /cannot be used for Flutterwave yet, whatever reference you have: .* could count the wrong one\. Nothing was changed\./;
    await refuses(real.sale, () => real.during(() => settle(real.queued, real, "found", { reference: "94" })), reason);
    assert.equal(real.calls.lists.length, 0);
    const shown = (await paymentAdjustmentOperationsPage(db)).maybeSent;
    assert.match(shown.find(({ attempt }) => attempt.id === real.queued.attempt.id)!.noReference!, /cannot be used for Flutterwave/);
    assert.ok(shown.every((refund) => refund.attempt.provider === "flutterwave" || refund.attempt.providerReference || !refund.noReference), "only there");
    const other = await realProvider("flutterwave", { post: unavailable, list: () => [] });
    await other.run();
    await askedAgo(other.queued, 25);
    await other.during(() => settle(other.queued, other, "absent"));
    assert.deepEqual([(await attemptOf(other.queued)).status, other.calls.lists.length], ["failed", 0]);
  });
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
const evidenceColumns = async () => (await db.query<{ name: string }>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'payment_adjustment_evidence' ORDER BY ordinal_position")).map((row) => row.name);
const columns = async () => (await db.query<{ name: string }>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'payments' ORDER BY ordinal_position")).map((row) => row.name);

// ---- What nobody was told ----

const answerConflict = async (sale: Sale, decision: "count" | "close") => {
  const alert = (await paymentAdjustmentOperationsPage(db)).alerts.find((item) => item.alert_type === "payment_adjustment_conflict" && String(item.entity_id).startsWith(sale.payment.id))!;
  await decideChargedTwice(db, { actor: admin, alertId: String(alert.id), decision, note: "I looked in the dashboard.", left: (alert as { facts?: { left: number } }).facts?.left });
};
/** Neo's real Paystack adapter, for a refund that Neo sent. `first` is Paystack's answer to it. No call leaves this test. */
type PaystackRefund = { id?: number | null; refund_reference?: string | null; status: "pending" | "processed" | "failed" };
async function paystackRefund(first: PaystackRefund | "lost") {
  const sale = await sell(), provider = createPaystackPaymentProvider({ secretKey: "test-key" }), at = { ...bank(), provider };
  await db.execute("UPDATE payments SET provider = 'paystack' WHERE id = $1", [sale.payment.id]);
  await wantsRefund(sale);
  const answering = async <T>(answer: PaystackRefund | "lost", action: () => Promise<T>): Promise<T> => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => String(url).endsWith("/balance") ? Response.json({ status: true, data: [{ currency: "NGN", balance: 1e12 }] })
      : answer === "lost" ? unavailable() : Response.json({ status: true, data: { amount: PART, currency: "NGN", merchant_note: queued.attempt.idempotencyKey, transaction_reference: sale.payment.providerReference, ...answer } })) as typeof fetch;
    try { return await action(); } finally { globalThis.fetch = realFetch; }
  };
  const queued: Awaited<ReturnType<typeof ask>> = await answering("lost", () => ask(sale, at, PART));
  const send = () => answering(first, () => deliverPaymentRefundCommand(db, queued.command, provider, true));
  if (first === "lost") await assert.rejects(send()); else await send();
  return { sale, queued, provider, answering,
    /** A signed event. A name that is left out was not sent. */
    event: async (status: "pending" | "processed" | "failed", names: Partial<PaystackRefund>, on = db) => {
      const rawBody = JSON.stringify({ event: `refund.${status}`, data: { status, transaction_reference: sale.payment.providerReference, refund_reference: null, ...names, amount: String(PART), currency: "NGN" } });
      const parsed = provider.parseWebhook({ rawBody, signature: createHmac("sha512", "test-key").update(rawBody).digest("hex") });
      return await processPaymentAdjustmentEvent(on, { provider: "paystack", event: parsed as Extract<typeof parsed, { kind: "adjustment" }> });
    },
    poll: (answer: PaystackRefund, on = db) => answering(answer, () => pollPaymentAdjustmentAttempt(on, { actor: admin, attemptId: queued.attempt.id, provider, note: "How is it?" })) };
}

test("a refund that the provider reports as failed after Neo counted it: staff hear of it under both names that Paystack gave", async (t) => {
  type Names = { id: number; refund_reference: string };
  const cases: Array<[string, 0 | 1, (names: Names) => Promise<{ real: Awaited<ReturnType<typeof paystackRefund>>; fails: Partial<PaystackRefund> }>]> = [
    ["made at once, and it fails by its id", 1, async ({ id, refund_reference }) => ({ real: await paystackRefund({ id, refund_reference, status: "processed" }), fails: { id } })],
    ["made at once, and it fails by its reference", 1, async ({ id, refund_reference }) => ({ real: await paystackRefund({ id, refund_reference, status: "processed" }), fails: { refund_reference } })],
    ["pending first, counted by its reference, and it fails by its id", 1, async ({ id, refund_reference }) => { const real = await paystackRefund({ id, refund_reference, status: "pending" }); await real.event("processed", { refund_reference }); return { real, fails: { id } }; }],
    ["the answer had only the id", 0, async ({ id, refund_reference }) => ({ real: await paystackRefund({ id, status: "processed" }), fails: { refund_reference } })],
    ["the answer had only the reference", 0, async ({ id, refund_reference }) => ({ real: await paystackRefund({ refund_reference, status: "processed" }), fails: { id } })],
    ["the answer had an empty id", 0, async ({ refund_reference }) => ({ real: await paystackRefund({ id: null, refund_reference, status: "processed" }), fails: { refund_reference: "null" } })],
    ["the answer had no id", 0, async ({ refund_reference }) => ({ real: await paystackRefund({ refund_reference, status: "processed" }), fails: { refund_reference: "undefined" } })],
    ["counted with an empty id, and an unrelated refund with an empty id fails", 0, async ({ id, refund_reference }) => { const real = await paystackRefund({ refund_reference, status: "pending" }); await real.event("processed", { refund_reference, id: null }); return { real, fails: { refund_reference: `other-${id}`, id: null } }; }],
    ["counted with an empty id, and a failure has no name at all", 0, async ({ refund_reference }) => { const real = await paystackRefund({ refund_reference, status: "pending" }); await real.event("processed", { refund_reference, id: null }); return { real, fails: { id: null } }; }],
    ["counted with an empty id, and the same refund fails with an empty id", 1, async ({ refund_reference }) => { const real = await paystackRefund({ refund_reference, status: "pending" }); await real.event("processed", { refund_reference, id: null }); return { real, fails: { refund_reference, id: null } }; }],
    ["counted with a valid id, and an unrelated refund with another valid id fails", 0, async ({ id, refund_reference }) => { const real = await paystackRefund({ refund_reference, status: "pending" }); await real.event("processed", { refund_reference, id }); return { real, fails: { refund_reference: `other-${id}`, id: id + 1 } }; }],
    ["another refund's pending event had both names, and that one fails", 0, async ({ id, refund_reference }) => { const real = await paystackRefund({ id, refund_reference, status: "processed" }); await real.event("pending", { id: id + 1, refund_reference: `other-${id}` }); return { real, fails: { id: id + 1 } }; }],
    ["Neo asked by the id, and it fails by its reference", 1, async ({ id, refund_reference }) => { const real = await paystackRefund({ id, status: "pending" }); await real.poll({ id, refund_reference, status: "processed" }); return { real, fails: { refund_reference } }; }],
    ["Neo asked by the reference, and it fails by its id", 1, async ({ id, refund_reference }) => { const real = await paystackRefund({ refund_reference, status: "pending" }); await real.poll({ id, refund_reference, status: "processed" }); return { real, fails: { id } }; }],
    ["staff gave the reference, and it fails by its id", 1, async ({ id, refund_reference }) => { const real = await paystackRefund("lost"); await real.answering({ id, refund_reference, status: "processed" }, () => settle(real.queued, real, "found", { reference: refund_reference })); return { real, fails: { id } }; }],
    ["Neo asked by the reference, and the answer had no id", 0, async ({ id, refund_reference }) => { const real = await paystackRefund({ refund_reference, status: "pending" }); await real.poll({ refund_reference, status: "processed" }); return { real, fails: { id } }; }],
    ["Neo asked by the reference, and the answer had only the id", 0, async ({ id, refund_reference }) => { const real = await paystackRefund({ refund_reference, status: "pending" }); await real.poll({ id, refund_reference: null, status: "processed" }); return { real, fails: { id } }; }],
    ["Neo asked by the id, and the answer had no reference", 0, async ({ id, refund_reference }) => { const real = await paystackRefund({ id, status: "pending" }); await real.poll({ id, status: "processed" }); return { real, fails: { refund_reference } }; }],
  ];
  const freshNames = (): Names => { const id = randomInt(1e6, 9e8); return { id, refund_reference: `TRF_${id}` }; };
  const told = (sale: Sale) => alertsFor(sale, "refund_failed_after_count");
  for (const [name, expected, happen] of cases) await t.test(`${expected ? "one alert" : "no alert"}: ${name}`, async () => {
    const { real: { sale, event, queued }, fails } = await happen(freshNames());
    const books = async () => [await stateOf(sale), await owed(sale, "psp_clearing"), (await getPayment(db, sale.payment.id)).status, (await attemptOf(queued)).status];
    const before = await books();
    assert.deepEqual([before[3], await told(sale)], ["succeeded", []]);
    await event("failed", fails);
    assert.equal((await told(sale)).length, expected);
    assert.deepEqual(await books(), before, "what Neo counted stays as it was");
  });
  await t.test("two refunds were counted with an empty id, and one fails: one alert, about that one", async () => {
    const { id, refund_reference } = freshNames(), real = await paystackRefund({ refund_reference, status: "pending" });
    for (const name of [refund_reference, `other-${id}`]) assert.equal((await real.event("processed", { refund_reference: name, id: null })).outcome, "applied");
    await real.event("failed", { refund_reference: `other-${id}`, id: null });
    const alerts = await db.query<{ entity_id: string }>("SELECT entity_id FROM financial_operations_alerts WHERE alert_type = 'refund_failed_after_count' AND entity_id LIKE $1 || '%'", [real.sale.payment.id]);
    assert.deepEqual(alerts.map((alert) => alert.entity_id), [`${real.sale.payment.id}:other-${id}`]);
  });
  await t.test("the reference that Neo works with does not change", async () => {
    const names = freshNames(), { queued } = await paystackRefund({ ...names, status: "pending" });
    const attempt = await attemptOf(queued);
    assert.deepEqual([attempt.status, attempt.providerReference, attempt.providerCaseReference], ["reconciling", names.refund_reference, names.refund_reference]);
  });
  await t.test("a database error while Neo keeps both names: the refund is sent once and waits for its result, and the names are kept", async () => {
    const names = freshNames(), { execute } = db;
    let isBroken = true;
    db.execute = async (sql, values) => { if (isBroken && values?.includes("payment.refund_names_reported")) { isBroken = false; throw new Error("deadlock detected"); } return await execute.call(db, sql, values); };
    const real = await paystackRefund({ ...names, status: "pending" }).finally(() => { db.execute = execute; });
    assert.deepEqual([isBroken, (await attemptOf(real.queued)).status, (await attemptOf(real.queued)).providerReference, (await stateOf(real.sale)).reserves], [false, "reconciling", names.refund_reference, 1]);
    await real.event("processed", { refund_reference: names.refund_reference });
    await real.event("failed", { id: names.id });
    assert.equal((await told(real.sale)).length, 1);
  });
  await t.test("many polls and failures at once: one alert, and the money is counted once", async () => {
    const names = freshNames(), { id, refund_reference } = names, real = await paystackRefund({ refund_reference, status: "pending" });
    const ask = (on: AppDatabase) => pollPaymentAdjustmentAttempt(on, { actor: admin, attemptId: real.queued.attempt.id, provider: real.provider, note: "At once." });
    await real.answering({ ...names, status: "processed" }, () => Promise.all([db, peer, db, peer, db, peer].map(ask)));
    const before = [await stateOf(real.sale), await owed(real.sale, "psp_clearing")];
    assert.equal(before[1], PART - FULL);
    await real.answering({ ...names, status: "failed" }, () => Promise.all([ask(db), ask(peer), real.event("failed", { id }), real.event("failed", { refund_reference }, peer)]));
    assert.equal((await told(real.sale)).length, 1);
    assert.deepEqual([await stateOf(real.sale), await owed(real.sale, "psp_clearing")], before);
  });
});

/** A refund event as Paystack sends it: with a reference, with its number, with both or with none. */
const refundEvent = (sale: Pick<Sale, "payment">, status: "pending" | "succeeded" | "failed", { amount = PART, ref, id, eventId = randomUUID(), on = db }: { amount?: number; ref?: string; id?: string; eventId?: string; on?: AppDatabase }) =>
  processPaymentAdjustmentEvent(on, { provider: "mock", event: { kind: "adjustment", eventId, providerReference: sale.payment.providerReference, providerCaseReference: ref ?? id ?? `no-reference:${sale.payment.providerReference}`,
    providerRefundId: id, adjustmentType: "refund", status, amount, currency: "NGN", occurredAt: new Date().toISOString(), rawPayload: {} } });
const naira = (amount: number) => `NGN ${(amount / 100).toFixed(2)}`;

test("a refund that the provider reports as failed after Neo counted it reaches staff, who read what Neo counted", async (t) => {
  type Counted = { ref: string; told?: string; amount?: number; counted?: number; fail?: () => Promise<unknown> };
  const failures = (sale: Pick<Sale, "payment">) => alertsFor(sale, "refund_failed_after_count");
  /** Neo's own refund, and what the provider says when Neo asks for it. */
  const ownRefund = async (sale: Sale, { amount = PART, answer = "succeeded" as Answer } = {}) => {
    const at = bank(answer);
    await wantsRefund(sale);
    const queued = await ask(sale, at, amount === FULL ? undefined : amount);
    await work(at);
    const poll = async (status: "failed" | "succeeded") => {
      at.provider.getRefundStatus = (request) => ({ providerReference: request.providerReference, status, observedAt: new Date().toISOString(), rawPayload: {} });
      return await pollPaymentAdjustmentAttempt(db, { actor: admin, attemptId: queued.attempt.id, provider: at.provider, note: "How is it?" });
    };
    return { queued, poll, ref: `refund-${queued.attempt.idempotencyKey}` };
  };
  /** The reference and the number of one refund, and those of another one. */
  const both = (sale: Sale) => ({ ref: `TRF_${sale.payment.id}`, id: `5${sale.payment.id}` }), other = (sale: Sale) => ({ ref: `x-${sale.payment.id}`, id: `6${sale.payment.id}` });
  const lostAnswer = (sale: Sale) => ownRefund(sale, { answer: http(503, "Service Unavailable") });
  /** The provider's answer was lost. Then Neo finds the refund at the provider by its note, with both names. */
  const foundLater = async (sale: Sale, status: "pending" | "succeeded" = "succeeded") => {
    const own = await lostAnswer(sale), { ref, id } = both(sale);
    const provider: PaymentProvider = { ...bank().provider, findRefund: async () => ({ providerReference: id, caseReference: ref, status, observedAt: new Date().toISOString(), rawPayload: {} }) };
    assert.equal((await deliverPaymentRefundCommand(db, await getOutboxCommand<PaymentRefundCommandPayload>(db, own.queued.command.id), provider, true)).providerReference, id);
    return own;
  };
  const outside = async (sale: Sale) => { const ref = `out-${sale.payment.id}`; assert.equal((await refundEvent(sale, "succeeded", { ref })).outcome, "applied"); return ref; };

  const cases: Record<string, (sale: Sale) => Promise<Counted>> = {
    "made outside Neo": async (sale) => ({ ref: await outside(sale) }),
    "made outside Neo, known by its number and now also by a reference": async (sale) => { await refundEvent(sale, "succeeded", { id: `9${sale.payment.id}` }); return { ref: "", told: "TRF_both", fail: () => refundEvent(sale, "failed", { ref: "TRF_both", id: `9${sale.payment.id}` }) }; },
    "counted by staff as what was left": async (sale) => {
      const ref = `out-${sale.payment.id}`;
      await report(sale, "lost", { amount: PART });
      assert.equal((await refundEvent(sale, "succeeded", { ref, amount: FULL })).outcome, "conflict");
      await answerConflict(sale, "count");
      return { ref, amount: FULL, counted: FULL - PART };
    },
    "sent by Neo": async (sale) => ({ ref: (await ownRefund(sale, { amount: FULL })).ref, amount: FULL }),
    "sent by Neo, more than a chargeback left": async (sale) => {
      const { ref } = await ownRefund(sale, { amount: FULL, answer: "pending" });
      await report(sale, "lost", { amount: PART });
      assert.equal((await refundEvent(sale, "succeeded", { ref, amount: FULL })).outcome, "applied");
      return { ref, amount: FULL };
    },
    "sent by Neo, known from an event without a reference, and polled": async (sale) => {
      const { ref, poll } = await ownRefund(sale, { answer: "pending" });
      assert.equal((await refundEvent(sale, "succeeded", {})).outcome, "applied");
      return { ref, fail: () => poll("failed") };
    },
    "sent by Neo, known from an event without a reference, and named by Neo's reference": async (sale) => {
      const { ref } = await ownRefund(sale, { answer: "pending" });
      await refundEvent(sale, "succeeded", {});
      return { ref };
    },
    "sent by Neo, and the failure has another reference and the number of Neo's refund": async (sale) => { const { ref } = await ownRefund(sale, { answer: "pending" }); await refundEvent(sale, "succeeded", { ref: `TRF-${sale.payment.id}` }); return { ref: "", told: "TRF_new", fail: () => refundEvent(sale, "failed", { ref: "TRF_new", id: ref }) }; },
    "made outside Neo, while Neo's own refund of the same amount waits in the queue": async (sale) => { const ref = await outside(sale); await wantsRefund(sale); await ask(sale, bank(), PART); return { ref }; },
    "made outside Neo, while Neo's own refund of another amount waits in the queue": async (sale) => { const ref = await outside(sale); await wantsRefund(sale); await ask(sale, bank(), 1_000_00); return { ref }; },
    "made outside Neo, while Neo's own refund of another amount is at the provider": async (sale) => { const ref = await outside(sale); await ownRefund(sale, { amount: 1_000_00, answer: "pending" }); return { ref }; },
    "made outside Neo, before the buyer paid another link of the order": async (sale) => { const ref = await outside(sale); await payAgain(sale); return { ref }; },
    "made outside Neo, counted with a reference and a number, and the failure has only the number": async (sale) => { await refundEvent(sale, "succeeded", both(sale)); const { id } = both(sale); return { ref: id, fail: () => refundEvent(sale, "failed", { id }) }; },
    "sent by Neo, whose answer was lost, counted with both, and the failure has only the number": async (sale) => { await lostAnswer(sale); await refundEvent(sale, "succeeded", both(sale)); const { id } = both(sale); return { ref: id, fail: () => refundEvent(sale, "failed", { id }) }; },
    "the same, after Neo took a pending event of another refund for it": async (sale) => { await lostAnswer(sale); await refundEvent(sale, "pending", other(sale)); await refundEvent(sale, "succeeded", both(sale)); const { id } = both(sale); return { ref: id, fail: () => refundEvent(sale, "failed", { id }) }; },
    "sent by Neo, counted by the answer, then named with both, and the failure has only the reference": async (sale) => { const own = await ownRefund(sale), { ref } = both(sale); await refundEvent(sale, "succeeded", { ref, id: own.ref }); await refundEvent(sale, "pending", other(sale)); return { ref }; },
    "sent by Neo, found by a search and counted by its number, and the failure has only the reference": async (sale) => { await foundLater(sale); return { ref: both(sale).ref }; },
    "found by a search while it was pending, counted by a poll, and the failure has only the reference": async (sale) => { const { poll } = await foundLater(sale, "pending"); await poll("succeeded"); return { ref: both(sale).ref }; },
    "found by a search, then Neo took the success of another refund for late news of it": async (sale) => { await foundLater(sale); await refundEvent(sale, "succeeded", other(sale)); return { ref: both(sale).ref }; },
    "found by staff, who gave its number": async (sale) => { const { queued } = await lostAnswer(sale), { ref, id } = both(sale), at = bank(); knows(at, sale, PART, { status: "succeeded", caseReference: ref }); await settle(queued, at, "found", { reference: id }); return { ref }; },
    "made outside Neo, before the same link was charged twice": async (sale) => { const ref = await outside(sale); await confirm(sale.payment, "tx-2"); return { ref }; },
  };
  for (const [name, count] of Object.entries(cases)) await t.test(name, async () => {
    const sale = await sell(), { ref, told = ref, amount = PART, counted = amount, fail = () => refundEvent(sale, "failed", { ref, amount }) } = await count(sale);
    const books = async () => [await owed(sale, "psp_clearing"), await owed(sale, "buyer_refund_payable"), (await getPayment(db, sale.payment.id)).status];
    const before = await books();
    assert.deepEqual(await failures(sale), []);
    await fail();
    const [alert, ...others] = await failures(sale);
    assert.deepEqual([alert?.severity, others.length], ["critical", 0]);
    assert.ok(alert!.message.startsWith(`Refund ${told} on payment ${sale.payment.id} for order ${sale.order.orderNumber}: the provider reported that this refund of ${naira(amount)} failed or needs attention, but Neo had already counted ${naira(counted)} for it as paid back. `), alert!.message);
    assert.deepEqual(await books(), before, "what Neo counted stays as it was");
  });

  await t.test("Neo's own refund got the reference of a counted one by a guess: only that one is in the amount", async () => {
    const sale = await sell(), ref = await outside(sale), { queued, poll } = await ownRefund(sale, { answer: "pending" });
    await refundEvent(sale, "pending", { ref });
    await poll("succeeded");
    assert.equal((await attemptOf(queued)).providerCaseReference, ref, "Neo now has this reference for both");
    await refundEvent(sale, "failed", { ref });
    const [alert, ...others] = await failures(sale);
    assert.equal(others.length, 0);
    assert.ok(alert?.message.includes(`counted ${naira(PART)} for it`), alert?.message);
  });

  const silent: Record<string, (sale: Sale) => Promise<unknown>> = {
    "Neo counted nothing, and it fails twice": async (sale) => { for (let times = 0; times < 2; times++) await refundEvent(sale, "failed", { ref: "TRF_never" }); },
    "it was too much to count, and staff have not answered": async (sale) => { await report(sale, "lost", { amount: PART }); assert.equal((await refundEvent(sale, "succeeded", { ref: "TRF_much", amount: FULL })).outcome, "conflict"); await refundEvent(sale, "failed", { ref: "TRF_much", amount: FULL }); },
    "Neo's own counted refund succeeds again": async (sale) => { const { ref, poll } = await ownRefund(sale); await refundEvent(sale, "succeeded", { ref }); await poll("succeeded"); },
    "Neo counted another refund of the same amount": async (sale) => { await outside(sale); await refundEvent(sale, "failed", { ref: "TRF_other" }); },
    "it failed before it succeeded": async (sale) => { await refundEvent(sale, "failed", { ref: "TRF_retry" }); await refundEvent(sale, "succeeded", { ref: "TRF_retry" }); },
    "a refund made outside Neo, both events without a reference": async (sale) => { await refundEvent(sale, "succeeded", {}); await refundEvent(sale, "failed", {}); },
    "Neo's own refund, both events without a reference": async (sale) => { await ownRefund(sale, { answer: "pending" }); await refundEvent(sale, "succeeded", {}); await refundEvent(sale, "failed", {}); },
    "Neo's own refund counted by its answer, and a failure without a reference": async (sale) => { await ownRefund(sale); await refundEvent(sale, "failed", {}); },
    "two counted refunds, and a failure without a reference": async (sale) => { await outside(sale); await ownRefund(sale); await refundEvent(sale, "failed", {}); },
    "Neo took a pending event of another refund for its own, and then its own succeeded by a poll": async (sale) => { const { poll } = await ownRefund(sale, { answer: "pending" }); await refundEvent(sale, "pending", { ref: `x-${sale.payment.id}` }); await poll("succeeded"); await refundEvent(sale, "failed", { ref: `x-${sale.payment.id}` }); },
    "the same, and its own succeeded by an event": async (sale) => { const { ref } = await ownRefund(sale, { answer: "pending" }); await refundEvent(sale, "pending", { ref: `x-${sale.payment.id}` }); await refundEvent(sale, "succeeded", { ref }); await refundEvent(sale, "failed", { ref: `x-${sale.payment.id}` }); },
    "the provider's answer to Neo's own refund was lost, so Neo has only the reference of the other one": async (sale) => { await ownRefund(sale, { answer: http(503, "Service Unavailable") }); await refundEvent(sale, "pending", { ref: `x-${sale.payment.id}` }); await refundEvent(sale, "succeeded", { ref: `own-${sale.payment.id}` }); await refundEvent(sale, "failed", { ref: `x-${sale.payment.id}` }); },
    "the same, and the other one has a number": async (sale) => { await ownRefund(sale, { answer: http(503, "Service Unavailable") }); await refundEvent(sale, "pending", { ref: `x-${sale.payment.id}`, id: `7${sale.payment.id}` }); await refundEvent(sale, "succeeded", { ref: `own-${sale.payment.id}` }); await refundEvent(sale, "failed", { id: `7${sale.payment.id}` }); },
    "the same, and the worker took that reference over from Neo's own record": async (sale) => {
      const at = bank(http(503, "Service Unavailable")), other = `x-${sale.payment.id}`;
      at.provider.findRefund = async () => undefined;
      await wantsRefund(sale);
      const queued = await ask(sale, at, PART);
      await work(at);
      await refundEvent(sale, "pending", { ref: other });
      await work(at, { later: HOUR });
      assert.equal((await getOutboxCommand(db, queued.command.id)).providerReference, other);
      await refundEvent(sale, "succeeded", { ref: `own-${sale.payment.id}` });
      await refundEvent(sale, "failed", { ref: other });
    },
    "Neo only took the success of another refund for late news of its own": async (sale) => { await ownRefund(sale); assert.equal((await refundEvent(sale, "succeeded", { ref: `x-${sale.payment.id}` })).outcome, "observed"); await refundEvent(sale, "failed", { ref: `x-${sale.payment.id}` }); },
    "a refund that Neo never counted fails twice, and Neo took it for its own": async (sale) => { const { poll } = await ownRefund(sale, { answer: "pending" }); await refundEvent(sale, "failed", { ref: `x-${sale.payment.id}` }); await poll("succeeded"); await refundEvent(sale, "failed", { ref: `x-${sale.payment.id}` }); },
    "Neo's own refund was counted with both names, and the one that Neo took for it before fails": async (sale) => { await lostAnswer(sale); await refundEvent(sale, "pending", other(sale)); await refundEvent(sale, "succeeded", both(sale)); await refundEvent(sale, "failed", { id: other(sale).id }); await refundEvent(sale, "failed", other(sale)); },
    "another refund that succeeded with both names was taken for late news": async (sale) => { await ownRefund(sale); await refundEvent(sale, "succeeded", other(sale)); await refundEvent(sale, "failed", { id: other(sale).id }); await refundEvent(sale, "failed", { ref: other(sale).ref }); },
    "only a pending event had both names": async (sale) => { const { ref, id } = both(sale); await refundEvent(sale, "pending", { ref, id }); await refundEvent(sale, "succeeded", { ref }); await refundEvent(sale, "failed", { id }); },
    "a search found Neo's own, and the refund that Neo took for late news of it fails": async (sale) => { await foundLater(sale); await refundEvent(sale, "succeeded", other(sale)); await refundEvent(sale, "failed", { ref: other(sale).ref }); await refundEvent(sale, "failed", { id: other(sale).id }); },
    "the reference is that of a counted chargeback": async (sale) => { await report(sale, "lost", { amount: PART, ref: "case-both" }); await refundEvent(sale, "failed", { ref: "case-both" }); },
  };
  for (const [name, happen] of Object.entries(silent)) await t.test(`no alert: ${name}`, async () => {
    const sale = await sell();
    await happen(sale);
    assert.deepEqual(await failures(sale), []);
  });

  /** The amounts that staff read, one for each open alert. */
  const amounts = async (sale: Sale) => (await failures(sale)).map(({ message }) => /counted (NGN [\d.]+) for it/.exec(message)![1]).sort();
  const once: Record<string, (sale: Sale) => Promise<unknown>> = {
    "staff poll it three times": async (sale) => { const { poll } = await ownRefund(sale); for (let times = 0; times < 3; times++) await poll("failed"); },
    "it needs attention and then fails": async (sale) => { const ref = await outside(sale); for (const type of ["needs-attention", "failed"]) await refundEvent(sale, "failed", { ref, eventId: `refund.${type}:${ref}` }); },
    "an event and a poll name Neo's own refund differently": async (sale) => { const ref = `TRF-${sale.payment.id}`, { poll } = await ownRefund(sale, { answer: "pending" }); await refundEvent(sale, "succeeded", { ref }); await refundEvent(sale, "failed", { ref }); await poll("failed"); },
    "it fails by its number, by its reference and by both": async (sale) => { await lostAnswer(sale); const { ref, id } = both(sale); await refundEvent(sale, "succeeded", { ref, id }); for (const names of [{ id }, { ref }, { ref, id }]) await refundEvent(sale, "failed", names); },
    "a search found it, and it fails by its number, by its reference and by a poll": async (sale) => { const { poll } = await foundLater(sale), { ref, id } = both(sale); for (const names of [{ id }, { ref }]) await refundEvent(sale, "failed", names); await poll("failed"); },
    "two servers hear of it at once": async (sale) => { const ref = await outside(sale); await Promise.all([refundEvent(sale, "failed", { ref }), refundEvent(sale, "failed", { ref, on: peer })]); },
  };
  for (const [name, happen] of Object.entries(once)) await t.test(`one alert: ${name}`, async () => {
    const sale = await sell();
    await happen(sale);
    assert.deepEqual(await amounts(sale), [naira(PART)]);
  });
  const apart: Record<string, (sale: Sale) => Promise<{ expected: number[] }>> = {
    "two refunds of one amount made outside Neo": async (sale) => { for (const status of ["succeeded", "failed"] as const) for (const name of ["a", "b"]) await refundEvent(sale, status, { ref: `${name}-${sale.payment.id}`, amount: 2_000_00 }); return { expected: [2_000_00, 2_000_00] }; },
    "two refunds of one amount, each counted with both names, fail by their numbers": async (sale) => { for (const { ref, id } of [both(sale), other(sale)]) await refundEvent(sale, "succeeded", { ref, id, amount: 2_000_00 }); for (const { id } of [both(sale), other(sale)]) await refundEvent(sale, "failed", { id, amount: 2_000_00 }); return { expected: [2_000_00, 2_000_00] }; },
    "one made outside Neo, and Neo's own": async (sale) => { const ref = await outside(sale), own = await ownRefund(sale, { amount: 1_000_00 }); await refundEvent(sale, "failed", { ref }); await own.poll("failed"); return { expected: [1_000_00, PART] }; },
    "one failure names both the reference of one and the number of another": async (sale) => { const ref = `a-${sale.payment.id}`, id = `8${sale.payment.id}`; await refundEvent(sale, "succeeded", { ref, amount: 1_000_00 }); await refundEvent(sale, "succeeded", { id, amount: 2_000_00 }); await refundEvent(sale, "failed", { ref, id, amount: 1_000_00 }); return { expected: [1_000_00, 2_000_00] }; },
    "two refunds by Neo, one of them known without a reference": async (sale) => { const first = await ownRefund(sale, { amount: 1_000_00, answer: "pending" }); await refundEvent(sale, "succeeded", { amount: 1_000_00 }); const second = await ownRefund(sale, { amount: 2_000_00 }); await first.poll("failed"); await second.poll("failed"); return { expected: [1_000_00, 2_000_00] }; },
  };
  for (const [name, happen] of Object.entries(apart)) await t.test(`separate alerts, each with its own amount: ${name}`, async () => {
    const sale = await sell(), { expected } = await happen(sale);
    assert.deepEqual(await amounts(sale), expected.map(naira).sort());
  });
  await t.test("a new failure is told again after a developer closed the alert", async () => {
    const sale = await sell(), ref = await outside(sale);
    await refundEvent(sale, "failed", { ref });
    await db.execute("UPDATE financial_operations_alerts SET status = 'resolved' WHERE alert_type = 'refund_failed_after_count' AND entity_id LIKE $1 || ':%'", [sale.payment.id]);
    assert.deepEqual(await amounts(sale), []);
    await refundEvent(sale, "failed", { ref });
    assert.deepEqual(await amounts(sale), [naira(PART)]);
  });
  await t.test("staff cannot answer it with the choices for other alerts, and trying changes nothing", async () => {
    const sale = await sell(), ref = await outside(sale);
    await refundEvent(sale, "failed", { ref });
    const alert = (await paymentAdjustmentOperationsPage(db)).alerts.find((item) => item.alert_type === "refund_failed_after_count" && String(item.entity_id).startsWith(sale.payment.id))!;
    const before = [await stateOf(sale), await owed(sale, "psp_clearing")];
    for (const decision of ["close", "count", "leave"] as const) await assert.rejects(decideChargedTwice(db, { actor: admin, alertId: String(alert.id), decision, note: "Seen." }), /This alert cannot be decided here/);
    assert.deepEqual([await amounts(sale), await stateOf(sale), await owed(sale, "psp_clearing")], [[naira(PART)], ...before]);
  });
});

// ---- A worker of the version before, during a release ----

test("a worker without the checks refuses a new refund and sends nothing, and this one still sends a refund that the old version queued", async () => {
  const sent = new Array<string>();
  const send = async () => { sent.push("sent without the checks"); return {}; };
  const before = createDomainQueueDirectory(defineDomainQueueRegistration({ schemaVersion: "neo-domain-queue-registration-v1", domain: "commerce",
    eventContractVersion: "neo-commerce-provider-events-v1", commandContractVersion: "neo-commerce-provider-commands-v1", inbox: {}, outbox: { payment_refund: send } }));
  const run = (outbox: (command: OutboxCommand) => Promise<unknown>) => runDurableWorkerOnce(db, { inbox: () => undefined, outbox: async (command) => await outbox(command) as undefined }, { now: new Date(Date.now() + 5_000).toISOString() });

  const sale = await sell(), at = bank();
  await wantsRefund(sale);
  const queued = await ask(sale, at);
  assert.equal((await run((command) => dispatchDomainOutbox(db, before, command))).outbox?.id, queued.command.id);
  assert.deepEqual(sent, []);
  assert.equal(await recoverStuckRefunds(db), 1);
  assert.equal((await attemptOf(queued)).status, "failed");
  assert.equal((await alertsFor(sale, "refund_not_sent", queued.attempt.id)).length, 1, "staff hear that it was not sent");

  // Staff repeat it. Now this version runs it, in the way the real worker does.
  const now = createRuntimeWorkerHandlers(db, { paymentProvider: at.provider, whatsappProvider: { name: "mock" }, paymentRefundsEnabled: true, automatedCommerceWritesEnabled: true } as RuntimeWorkerDependencies);
  await ask(sale, at);
  await run(now.outbox);
  assert.equal(at.sent.length, 1);

  const older = await sell();
  await wantsRefund(older);
  const old = await ask(older, at);
  await db.execute("UPDATE outbox_commands SET command_contract_version = 'neo-commerce-provider-commands-v1' WHERE id = $1", [old.command.id]);
  await run(now.outbox);
  assert.equal(at.sent.length, 2, "a refund from before the release is not left behind");
});
