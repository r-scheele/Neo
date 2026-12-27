import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, afterEach, before, test } from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { decideChargedTwice, deliverPaymentRefundCommand, getPaymentAdjustmentAttempt, paymentAdjustmentOperationsPage, pollPaymentAdjustmentAttempt, processPaymentAdjustmentEvent, queuePaymentRefund, settleMaybeSentRefund, type PaymentRefundCommandPayload } from "../src/commerce/payment-adjustments";
import { merchantPayoutReadSnapshot, payoutLedgerForMerchant } from "../src/commerce/payouts";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { OrderStatus } from "../src/shared/domain";
import { AmbiguousProviderError, getOutboxCommand, runDurableWorkerOnce, type OutboxCommand } from "../src/shared/durable-queue";
import { createFlutterwavePaymentProvider, createPaystackPaymentProvider, getPayment, initiatePayment, mockPaymentProvider, processPaymentWebhookEvent, type PaymentProvider, type PaymentRecord, type PaymentRefundStatusResult } from "../src/shared/payments";
import { queuePayoutTransfer } from "../src/shared/payout-execution";
import { createMockPayoutProvider } from "../src/shared/payout-provider";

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
    assert.deepEqual([...real.calls.lists[0]!.searchParams.keys()], ["from", "perPage", "page"], "only what Paystack documents");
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
    await db.execute("UPDATE payment_adjustment_attempts SET started_at = $1 WHERE id = $2", [new Date(Date.now() - 25 * HOUR).toISOString(), real.queued.attempt.id]);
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
  at.provider.getRefundStatus = ({ providerReference }) => ({ providerReference, status: "pending", amount, currency: "NGN", observedAt: new Date().toISOString(), rawPayload: {}, details: { transactionId: "tx-1", paymentReference: sale.payment.providerReference }, ...answer });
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
    `INSERT INTO payment_adjustment_evidence (${(await evidenceColumns()).join(", ")}) SELECT ${(await evidenceColumns()).map((name) => name === "id" || name === "provider_event_id" ? `$1 || '${name}'` : name === "payment_id" ? "$2" : name === "provider_status" ? "$3" : name === "provider_case_reference" ? "$4" : name === "payment_adjustment_attempt_id" ? "NULL" : name).join(", ")}
     FROM payment_adjustment_evidence WHERE provider_case_reference = 'R-event'`, [randomUUID(), on.payment.id, status, ref]);
  for (const [name, answer, reason, input] of [
    ["the provider does not know it", { status: "not_found" }, /did not take the reference R-[0-9a-f-]+: the provider does not know it\. Nothing was changed\./],
    ["another refund is answered", { providerReference: "R-9" }, /another refund \(R-9\)/],
    ["the note of another refund", { details: { transactionId: "tx-1", note: "payment:other:refund:1:v1" } }, /does not have the note of this one/],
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
    await refuses(sale, () => settle(queued, at, "absent"), /reported this refund as pending, so it has it/);
  });
  await t.test("when the last search finds it, or fails", async () => {
    const { sale, at, queued, amount } = await noResult();
    const searches = new Array<unknown>();
    at.provider.findRefund = async (request) => { searches.push(request); return { providerReference: "R-7", status: "succeeded", observedAt: new Date().toISOString(), rawPayload: {} }; };
    await refuses(sale, () => settle(queued, at, "absent"), /the provider does have this refund: its reference is R-7\. Nothing was changed/);
    assert.deepEqual(searches, [{ idempotencyKey: queued.attempt.idempotencyKey, amount, currency: "NGN", startedAt: (await attemptOf(queued)).startedAt }]);
    at.provider.findRefund = async () => { throw new Error("Paystack refund list failed: Bad Gateway"); };
    await refuses(sale, () => settle(queued, at, "absent"), /that search failed: Paystack refund list failed: Bad Gateway\. Nothing was changed\. Try again later\./);
    at.provider.findRefund = async () => undefined;
    await settle(queued, at, "absent");
    assert.equal((await attemptOf(queued)).status, "failed");
  });
});

test("a refund that staff ended succeeds after all: it is counted once, a waiting repeat stops, and staff get a critical alert", async (t) => {
  const ended = async (amount = PART) => { const made = await noResult({ amount: amount === FULL ? undefined : amount }); await settle(made.queued, made.at, "absent"); made.at.answer = "pending"; return made; };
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
      for (const event of isFirstFirst ? [first, second] : [second, first]) await say(sale, "succeeded", event);
      const what = `first first ${isFirstFirst}`;
      assert.deepEqual([(await attemptOf(queued)).status, (await attemptOf(repeat)).status, await owed(sale, "psp_clearing")], ["succeeded", "succeeded", 2 * PART - FULL], what);
      const alerts = await afterAll(sale, queued);
      assert.ok(alerts.some((alert) => alert.severity === "critical" && /Neo also asked for a refund of NGN 5000\.00 after that, so the buyer can get the money twice/.test(alert.message)), what);
      assert.equal(alerts.some((alert) => /did not say which one/.test(alert.message)), isFirstFirst, what);
    }
  });
  for (const [name, end] of [
    ["the repeat fails as well", async (sale) => { await say(sale, "failed", { ref: `TRF_second_${sale.payment.id}` }); return "failed"; }],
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
  for (const isTwice of [true, false]) await t.test(`the repeat's failure went to ${isTwice ? "no refund, because the payment was charged twice" : "the ended refund"}, and staff give its reference`, async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, PART), ref = `TRF_repeat_${sale.payment.id}`;
    at.answer = http(503, "Service Unavailable");
    await work(at);
    if (isTwice) await confirm(sale.payment, "tx-2");
    assert.equal((await say(sale, "failed", { ref })).outcome, isTwice ? "observed" : "applied");
    assert.deepEqual([(await attemptOf(repeat)).status, (await attemptOf(queued)).providerReference], ["reconciling", isTwice ? undefined : ref]);
    for (const note of [undefined, queued.attempt.idempotencyKey]) {
      knows(at, sale, PART, { status: "failed", details: { transactionId: "tx-1", note } });
      await refuses(sale, () => settle(repeat, at, "found", { reference: ref }), note ? /does not have the note of this one/ : /had it before, and the provider does not say that it is for this refund\. Nothing was changed\./);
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
  await t.test("the repeat was already counted from the provider's answer, and an event does not say which one it is", async () => {
    const { sale, at, queued } = await ended();
    at.answer = "succeeded";
    await ask(sale, at, PART);
    await work(at);
    assert.equal((await say(sale, "succeeded")).outcome, "observed");
    assert.match((await afterAll(sale, queued))[0]!.message, /did not say which one.*Check with the provider that the buyer did not get both/);
  });
  await t.test("more came back than was left", async () => {
    const { sale, at, queued } = await ended(FULL), repeat = await ask(sale, at);
    await work(at);
    await say(sale, "succeeded", { amount: FULL, ref: `refund-${repeat.attempt.idempotencyKey}` });
    await say(sale, "succeeded", { amount: FULL });
    assert.deepEqual([(await attemptOf(queued)).status, await stateOf(sale), await owed(sale, "psp_clearing"), await owed(sale, "buyer_refund_payable")], ["succeeded", refunded, FULL, -FULL]);
    assert.equal((await alertsFor(sale, "refund_exceeded_payment")).length, 1);
  });
  await t.test("the provider first reports it as pending", async () => {
    const { sale, at, queued } = await ended(), repeat = await ask(sale, at, PART);
    await say(sale, "pending", { ref: `TRF_${queued.attempt.id}` });
    assert.match((await afterAll(sale, queued))[0]!.message, /Its result is not known yet\. The repeat that waits is not sent\./);
    await work(at);
    assert.deepEqual([at.sent.length, (await attemptOf(repeat)).status], [1, "failed"]);
    assert.match((await alertsFor(sale, "refund_not_sent", repeat.attempt.id))[0]!.message, /which staff had recorded as not made, is at the provider after all\. Wait for the result/);
    await say(sale, "succeeded", { ref: `TRF_${queued.attempt.id}` });
    assert.deepEqual([(await attemptOf(queued)).status, (await afterAll(sale, queued)).length], ["succeeded", 2]);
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
    assert.match(question!.message, /staff recorded that the provider has no such refund\. If this is that refund, choose "Count it against the order"\./);
    await decideChargedTwice(db, { actor: admin, alertId: question!.id, decision: "count", note: "It is Neo's own refund." });
    await work(at, { later: HOUR });
    assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await attemptOf(repeat)).status, (await afterAll(sale, queued)).length, await owed(sale, "psp_clearing")], [1, "succeeded", "failed", 1, PART - FULL]);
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
      const { sale, at, queued, amount } = await noResult({ amount: PART });
      await workerDied(queued);
      let isThere = false;
      at.provider.findRefund = async () => { await slow(); if (!isThere) return undefined; return { providerReference: refOf(queued), status: "succeeded", amount, observedAt: new Date().toISOString(), rawPayload: {} }; };
      const both = [() => settle(queued, at, "absent", { on: peer }), () => work(at)];
      const results = await outcomes(both[order[0]]!, both[order[1]]!);
      // The worker may have written down meanwhile that the refund waits. Then staff look again and say it once more.
      const said = results[order.indexOf(0)]!;
      if (said !== "ok") { assert.match(said, /changed while Neo asked the provider/); await settle(queued, at, "absent"); }
      assert.deepEqual([at.sent.length, (await attemptOf(queued)).status, (await stateOf(sale)).reserves], [1, "failed", 0]);
      isThere = true;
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
    await refuses(sale, () => settle(queued, at, "absent"), /reported this refund as pending/);
    assert.deepEqual([(await attemptOf(queued)).status, (await stateOf(sale)).reserves], ["reconciling", 1]);
  });
  await t.test("found: another refund gets the reference", async () => {
    const other = await noResult({ amount: PART });
    const { sale, queued, result } = await during("found", ({ queued }) => peer.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1 WHERE id = $2", [refOf(queued), other.queued.attempt.id]));
    assert.match(result, /already has it for another refund\. Nothing was changed\./);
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

test("the staff answers with the real adapters", async (t) => {
  const refund = (real: { sale: Sale; key: string }, more: object = {}) => ({ id: 91, status: "processed", amount: PART, currency: "NGN", merchant_note: real.key, transaction: 555, transaction_reference: real.sale.payment.providerReference, ...more });
  await t.test("Paystack has it", async () => {
    let more: object = { merchant_note: "Refund by hand" };
    const real = await realProvider("paystack", { post: unavailable, list: () => Response.json({ status: true, data: refund(real, more) }) });
    await real.run();
    await db.execute("UPDATE payments SET provider_transaction_id = '555' WHERE id = $1", [real.sale.payment.id]);
    const answer = () => real.during(() => settle(real.queued, real, "found", { reference: "91" }));
    await refuses(real.sale, answer, /does not have the note of this one/);
    more = { transaction: { id: 556 } };
    await refuses(real.sale, answer, /for another payment/);
    more = {};
    await answer();
    assert.equal(real.calls.lists.at(-1)!.pathname, "/refund/91");
    assert.equal((await attemptOf(real.queued)).status, "succeeded");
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
    assert.ok(shown.every((refund) => refund.attempt.provider === "flutterwave" || !refund.noReference), "only there");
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
