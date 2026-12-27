import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, afterEach, before, test } from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { decideChargedTwice, deliverPaymentRefundCommand, getPaymentAdjustmentAttempt, paymentAdjustmentOperationsPage, pollPaymentAdjustmentAttempt, processPaymentAdjustmentEvent, queuePaymentRefund, type PaymentRefundCommandPayload } from "../src/commerce/payment-adjustments";
import { merchantPayoutReadSnapshot, payoutLedgerForMerchant } from "../src/commerce/payouts";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { OrderStatus } from "../src/shared/domain";
import { AmbiguousProviderError, getOutboxCommand, runDurableWorkerOnce, type OutboxCommand } from "../src/shared/durable-queue";
import { createFlutterwavePaymentProvider, createPaystackPaymentProvider, getPayment, initiatePayment, mockPaymentProvider, processPaymentWebhookEvent, type PaymentProvider, type PaymentRecord } from "../src/shared/payments";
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

type Listed = { id?: number; status?: string; amount?: number | string; currency?: string; merchant_note?: string };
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
  return { sale, calls, queued, run, key: queued.attempt.idempotencyKey };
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
