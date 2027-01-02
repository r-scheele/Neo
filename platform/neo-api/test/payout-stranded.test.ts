import "./support/block-network";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, afterEach, before } from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { attributeOrderToAffiliateLink, createAffiliateCampaign, createAffiliateLink } from "../src/commerce/affiliates";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser, getMerchant, getUser, updateMerchantStatus } from "../src/commerce/commerce";
import { createCreatorProfile, updateCreatorVerificationStatus } from "../src/commerce/creators";
import { getReturnCase, resolveReturnCase } from "../src/commerce/disputes";
import { createOrderFromVariant, getOrder, requestOrderRefundByBuyer, transitionOrderStatus } from "../src/commerce/orders";
import { processPaymentAdjustmentEvent, queuePaymentRefund } from "../src/commerce/payment-adjustments";
import { creatorPayoutForOrder, creatorPayoutsForCreator, getPayout, merchantPayoutReadSnapshot, payoutLedgerForMerchant } from "../src/commerce/payouts";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { executeSellerOrderFulfilmentAction } from "../src/commerce/seller-conversation-actions";
import { getOrderTrackingPage, getSellerPayoutsPage, renderOrderTrackingPage, renderSellerPayoutsPage, webResponseForRequest } from "../src/entry/web";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { PAYOUT_STATUSES } from "../src/shared/domain";
import { AmbiguousProviderError, getOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createCreatorAuthChallenge, creatorSessionCookie, verifyCreatorAuthChallenge } from "../src/shared/creator-auth";
import type { RuntimeEnv } from "../src/shared/env";
import { reconcileFinancialPeriod } from "../src/shared/finance/reconciliation";
import { amountOwedByOwner, ensurePaymentSettlement, lockOwnerDebt, platformClearingBalance, postJournalTransaction, recipientSettlementBalance, releaseSettlementReserve, settlementNegativeBalance } from "../src/shared/finance/ledger";
import { operationsConvergenceCases, runOperationsConvergenceScan } from "../src/shared/operations/convergence-scanner";
import { getPayment, initiatePayment, mockPaymentProvider, processPaymentWebhook } from "../src/shared/payments";
import { payoutTransferAttemptsForPayout, queuePayoutTransfer } from "../src/shared/payout-execution";
import { createMockPayoutProvider, PayoutTransferRejectedError } from "../src/shared/payout-provider";
import { payoutReconciliationOperationsPage, pollPayoutTransferAttempt, reopenPayoutTransfer, resolvePayoutTransferManually } from "../src/shared/payout-reconciliation";
import { refreshPayoutVerification, reviewPayoutVerification, startPayoutVerification } from "../src/shared/payout-verification";
import { createRuntimeWorkerHandlers, receivePayoutCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { chargebackLosses, postJournalTransaction, postSettlementReserve } from "../src/shared/finance/ledger";
import { decideChargedTwice, deliverPaymentRefundCommand, paymentAdjustmentOperationsPage, type AlertFacts } from "../src/commerce/payment-adjustments";
import { processPaymentWebhookEvent } from "../src/shared/payments";
import { applySellerOrderAction } from "../src/commerce/seller-orders";
import { buyerOrderRefundEligibility } from "../src/commerce/orders";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

// ENG-PLAN-0798. Two real connections share one schema, so the locks between them are PostgreSQL's own.
const SECRET = "payout-stranded-test-secret";
const postgresUrl = testPostgresDatabaseUrl();
const schema = `neo_payout_stranded_${crypto.randomUUID().replaceAll("-", "")}`;
const migrations = resolve(import.meta.dirname, "../db/migrations");
const MIGRATION_184 = "184_correct_stranded_payouts.sql";
let db: AppDatabase;
let other: AppDatabase;

before(async () => {
  db = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
  await runMigrations(db);
  other = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
});
after(async () => {
  await other?.close();
  await db?.close();
});
// A failed test must not leave a command that the next test's worker would run.
afterEach(async () => {
  await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE status IN ('pending', 'retry')");
});

// First, because a refund needs platform cash and the lost chargebacks below use it up.
test("an approved refund holds a queued payout the same way", async () => {
  const payout = await executablePayout();
  await queue(payout);
  await db.execute("UPDATE orders SET status = 'refund_requested', updated_at = $1 WHERE id = $2", [now(), payout.orderId]);
  await queuePaymentRefund(db, { actor: admin(payout), paymentId: payout.paymentId, provider: mockPaymentProvider, reason: "Approved refund", refundsEnabled: true });
  await assertMoney(payout, { payout: "held", attempts: ["cancelled"], commands: ["cancelled"], sent: 0 });
});

// ---- A chargeback at each point, won and lost ----

for (const result of ["won", "lost"] as const) {
  test(`chargeback opened before the worker claims, then ${result}`, async () => {
    const payout = await executablePayout();
    await queue(payout);
    await chargeback(payout, "opened");
    await assertMoney(payout, { payout: "held", attempts: ["cancelled"], commands: ["cancelled"], sent: 0 });
    assert.equal((await deliver(payout)).outbox, undefined);
    await finishNeverSent(payout, result);
  });

  test(`chargeback opened after the worker claims and before delivery, then ${result}`, async () => {
    const payout = await executablePayout();
    await queue(payout);
    await deliver(payout, { afterClaim: async () => { await chargeback(payout, "opened", { on: other }); } });
    await assertMoney(payout, { payout: "held", attempts: ["cancelled"], commands: ["cancelled"], sent: 0 });
    await finishNeverSent(payout, result);
  });

  test(`chargeback opened during a provider call that succeeds, then ${result}`, async () => {
    const payout = await executablePayout();
    await queue(payout);
    let opened: Promise<unknown> | undefined;
    let waited = false;
    await deliver(payout, { call: async (send) => {
      opened = chargeback(payout, "opened", { on: other });
      waited = await isWaitingForPayment(payout);
      return await send();
    } });
    await opened;
    assert.equal(waited, true, "the chargeback must wait for the delivery");
    await assertMoney(payout, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1 });
    await chargeback(payout, result);
    await finishSentOnce(payout, result);
  });

  for (const arrives of ["before", "after"] as const) {
    test(`chargeback opened after a call that timed out, success arrives ${arrives} the case is ${result}`, async () => {
      const payout = await uncertainPayout();
      await chargeback(payout, "opened");
      await assertMoney(payout, { payout: "processing", attempts: ["reconciling"], commands: ["reconciling"], sent: 1 });
      await assertNoSecondAttempt(payout);
      if (arrives === "after") await chargeback(payout, result);
      await assertNoSecondAttempt(payout);
      await providerCallback(payout, "succeeded");
      await assertMoney(payout, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1 });
      if (arrives === "before") await chargeback(payout, result);
      await finishSentOnce(payout, result);
    });
  }

  test(`chargeback opened after a call that timed out, the transfer fails and the case is ${result}`, async () => {
    const payout = await uncertainPayout();
    await chargeback(payout, "opened");
    await providerCallback(payout, "failed");
    await chargeback(payout, result);
    await assertMoney(payout, { payout: "failed", attempts: ["failed"], commands: ["dead_letter"], sent: 1, owed: result === "won" ? payout.amount : 0 });
    await assertNoSecondAttempt(payout);
  });
}

test("a partial chargeback lost after a late success recovers only its own share", async () => {
  const payout = await executablePayout();
  const uncertain = await uncertainPayout(payout);
  const amount = 2_000_00;
  await chargeback(uncertain, "opened", { amount });
  const reserved = Number((await db.queryOne<{ total: number }>("SELECT SUM(reserved_from_available) AS total FROM settlement_reserve_lots WHERE payment_id = $1", [payout.paymentId]))?.total);
  assert.ok(reserved > 0 && reserved < payout.amount);
  await providerCallback(uncertain, "succeeded");
  await chargeback(uncertain, "lost", { amount });
  await assertMoney(payout, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1, recovery: reserved });
});

test("money owed after a late success is recovered from the next sale", async () => {
  const payout = await uncertainPayout();
  await chargeback(payout, "opened");
  await chargeback(payout, "lost");
  await providerCallback(payout, "succeeded");
  assert.equal(await owedBack(payout), payout.amount);
  const next = await payForOrder(payout.sale);
  assert.equal(await owedBack(payout), 0);
  const allocation = await db.queryOne<{ negative_source_payment_id: string; amount: number }>("SELECT negative_source_payment_id, amount FROM settlement_recovery_allocations WHERE recovery_payment_id = $1", [next.paymentId]);
  assert.deepEqual({ ...allocation }, { negative_source_payment_id: payout.paymentId, amount: payout.amount });
  await assertPagesLoad(payout);
});

test("cancelling writes the attempt, event, command, payout, reserve and audit together, or nothing", async () => {
  const payout = await executablePayout();
  await queue(payout);
  await assert.rejects(chargeback(payout, "opened", { on: failOn(other, /INSERT INTO payout_transfer_events/) }), /forced failure/);
  await assertMoney(payout, { payout: "processing", attempts: ["queued"], commands: ["pending"], sent: 0, order: "completed" });
  assert.equal(await count("SELECT COUNT(*) AS count FROM settlement_reserve_lots WHERE payment_id = $1", payout.paymentId), 0);

  await chargeback(payout, "opened");
  const [attempt] = await payoutTransferAttemptsForPayout(db, payout.id);
  const event = await db.queryOne<{ actor_type: string; actor_id: string; reason: string }>("SELECT actor_type, actor_id, reason FROM payout_transfer_events WHERE payout_transfer_attempt_id = $1 AND status = 'cancelled'", [attempt!.id]);
  assert.deepEqual({ ...event }, { actor_type: "provider", actor_id: "mock", reason: "Provider chargeback opened; settlement is reserved." });
  assert.equal(await count("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_id = $1 AND action = 'payout.transfer_cancelled_for_hold'", attempt!.id), 1);
  assert.equal((await getPayout(db, payout.id)).reason, "Provider chargeback opened; settlement is reserved.");
});

// ---- What a won chargeback may and may not restore ----

test("a won chargeback restores the order only when nothing else holds it", async (t) => {
  await t.test("another chargeback is open", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { caseId: "a", amount: 1_000_00 });
    await chargeback(payout, "opened", { caseId: "b", amount: 1_000_00 });
    await chargeback(payout, "won", { caseId: "a", amount: 1_000_00 });
    assert.equal((await getOrder(db, payout.orderId)).status, "disputed");
    assert.equal(await readStatus(payout), "held");
    await chargeback(payout, "won", { caseId: "b", amount: 1_000_00 });
    assert.equal((await getOrder(db, payout.orderId)).status, "completed");
    assert.equal(await readStatus(payout), "eligible");
  });

  await t.test("one of two chargebacks was lost", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { caseId: "a", amount: 1_000_00 });
    await chargeback(payout, "opened", { caseId: "b", amount: 1_000_00 });
    await chargeback(payout, "lost", { caseId: "a", amount: 1_000_00 });
    assert.equal((await getOrder(db, payout.orderId)).status, "disputed");
    await assert.rejects(queue(payout), /current status is held/);
    await chargeback(payout, "won", { caseId: "b", amount: 1_000_00 });
    assert.equal((await getOrder(db, payout.orderId)).status, "completed");
    assert.equal(await readStatus(payout), "eligible");
  });

  await t.test("a return case exists", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened");
    await db.execute(
      `INSERT INTO return_cases (${(await columns("return_cases")).join(", ")}) SELECT ${(await columns("return_cases")).map((name) => returnCaseValue(name)).join(", ")} FROM orders WHERE id = $1`,
      [payout.orderId],
    );
    await chargeback(payout, "won");
    assert.equal((await getOrder(db, payout.orderId)).status, "disputed");
    assert.equal(await readStatus(payout), "held");
  });

  await t.test("the buyer had already asked for a refund", async () => {
    const payout = await executablePayout();
    await db.execute("UPDATE orders SET status = 'refund_requested', updated_at = $1 WHERE id = $2", [now(), payout.orderId]);
    await chargeback(payout, "opened");
    await chargeback(payout, "won");
    assert.equal((await getOrder(db, payout.orderId)).status, "refund_requested");
    assert.equal(await readStatus(payout), "held");
  });

  await t.test("the order moved again after the chargeback opened", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened");
    await transitionOrderStatus(db, payout.orderId, "refund_requested", { actorType: "admin", actorId: payout.adminId });
    await db.execute("UPDATE orders SET status = 'disputed' WHERE id = $1", [payout.orderId]);
    await chargeback(payout, "won");
    assert.equal((await getOrder(db, payout.orderId)).status, "disputed");
  });
});

// ---- A chargeback lost for a part ----

const HALF = 5_000_00;
/** These orders have no delivery fee, so half of the payment is half of the seller's NGN 10,000. */
const LEFT = 5_000_00;

test("a chargeback lost for a part returns the order to its earlier status and the seller is paid what is left", async () => {
  const payout = await executablePayout();
  await loseHalf(payout);
  assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
  assert.equal((await getPayment(db, payout.paymentId)).status, "partially_refunded");
  assert.equal(await count("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_id = $1 AND action = 'order.provider_chargeback_partly_lost'", payout.orderId), 1);
  const rest = { ...payout, amount: LEFT };
  await queue(rest);
  assert.equal((await queue(rest)).duplicate, true);
  await deliver(rest);
  await assertMoney(rest, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1, order: "completed", recovery: 0 });
  await assertNoSecondAttempt(rest);
  assert.deepEqual(await stateOf(payout), { order: "completed", payout: "paid", amount: LEFT, held: 0, available: 0 });
});

test("an order that was not completed goes back to its own status, and only what is left is released later", async () => {
  const { sale, ownerId } = await executablePayout();
  for (const status of ["paid", "delivered"] as const) {
    const part = await orderAt(sale, ownerId, status);
    await loseHalf(part);
    assert.deepEqual(await stateOf(part), { order: status, payout: "pending", amount: 0, held: LEFT, available: 0 });
    for (const next of status === "paid" ? AFTER_PAID : (["completed"] as const)) await transitionOrderStatus(db, part.orderId, next, { actorType: "system", actorId: "payout-stranded-test" });
    // Two views at once release it, and they release it once.
    await Promise.all([payoutLedgerForMerchant(db, ownerId), payoutLedgerForMerchant(other, ownerId)]);
    assert.deepEqual(await stateOf(part), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
    assert.deepEqual((await db.query<{ amount: number }>("SELECT debit_total AS amount FROM financial_journal_transactions WHERE transaction_type = 'payable_release' AND source_id = $1", [part.paymentId])).map((row) => row.amount), [LEFT]);
  }
  const asked = await executablePayout();
  await db.execute("UPDATE orders SET status = 'refund_requested', updated_at = $1 WHERE id = $2", [now(), asked.orderId]);
  await loseHalf(asked);
  const { order, payout } = await stateOf(asked);
  assert.deepEqual({ order, payout }, { order: "refund_requested", payout: "held" }, "the buyer's own request still holds the payout");
});

test("what is left is released once and never twice, whatever happens during the release", async () => {
  const { sale, ownerId } = await executablePayout();
  const twice = await orderAt(sale, ownerId, "delivered");
  await loseHalf(twice);
  await transitionOrderStatus(db, twice.orderId, "completed", { actorType: "system", actorId: "payout-stranded-test" });
  // Another view releases the money after this one saw that nothing was released.
  await payoutLedgerForMerchant(beforeStatement(other, (sql) => /FROM payments WHERE id = \$1 FOR SHARE/.test(sql), () => payoutLedgerForMerchant(db, ownerId)), ownerId);
  assert.deepEqual(await stateOf(twice), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });

  const again = await orderAt(sale, ownerId, "delivered");
  await loseHalf(again);
  await transitionOrderStatus(db, again.orderId, "completed", { actorType: "system", actorId: "payout-stranded-test" });
  // Another part is lost after this view read the balances and before it writes the release.
  await releaseDuringLoss(again, ownerId, "second", 1_000_00);
  assert.deepEqual(await stateOf(again), { order: "completed", payout: "eligible", amount: LEFT - 1_000_00, held: 0, available: LEFT - 1_000_00 });
});

test("a full release that started before the loss never offers more than what is left", async () => {
  const { sale, ownerId } = await executablePayout();
  const part = await orderAt(sale, ownerId, "delivered");
  await transitionOrderStatus(db, part.orderId, "completed", { actorType: "system", actorId: "payout-stranded-test" });
  await releaseDuringLoss(part, ownerId, "case", HALF);
  await payoutLedgerForMerchant(db, ownerId);
  const { status, amount } = await getPayout(db, part.id);
  assert.ok(status !== "eligible" || amount === LEFT, `${status} ${amount}`);
});

test("a loss without an opened event leaves the order as it is and lowers the payout", async () => {
  const payout = await executablePayout();
  await chargeback(payout, "lost", { amount: HALF });
  assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
  await report(payout, "opened", HALF);
  assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT }, "a late opened event changes nothing");
  assert.equal(await alerts(payout, "provider_chargeback_opened_late"), 1);
});

test("several lost parts each take their share, and nothing is paid when they take everything", async () => {
  const payout = await executablePayout();
  const { amount } = await getPayment(db, payout.paymentId);
  await chargeback(payout, "opened", { caseId: "a", amount: HALF });
  await chargeback(payout, "opened", { caseId: "b", amount: 1_000_00 });
  await chargeback(payout, "lost", { caseId: "a", amount: HALF });
  assert.equal((await stateOf(payout)).order, "disputed", "the other chargeback is still open");
  await assert.rejects(queue(payout), /current status is held/);
  await chargeback(payout, "lost", { caseId: "b", amount: 1_000_00 });
  const left = await stateOf(payout);
  assert.deepEqual({ ...left, amount: 0, available: 0 }, { order: "completed", payout: "eligible", amount: 0, held: 0, available: 0 });
  assert.equal(left.amount, left.available);
  assert.ok(left.amount > 0 && left.amount < LEFT);
  await chargeback(payout, "opened", { caseId: "c", amount: amount - HALF - 1_000_00 });
  await chargeback(payout, "lost", { caseId: "c", amount: amount - HALF - 1_000_00 });
  assert.deepEqual({ ...await stateOf(payout), amount: 0 }, { order: "refunded", payout: "held", amount: 0, held: 0, available: 0 });
  await assertNoSecondAttempt(payout, /current status is held/, /not waiting for operations/);
});

test("a chargeback lost for a part does not release an order that something else still holds", async (t) => {
  const held = async (payout: Payout) => {
    const state = await stateOf(payout);
    assert.deepEqual([state.order, state.payout], ["disputed", "held"]);
    await assert.rejects(queue(payout), /current status is held/);
    await assert.rejects(reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "Release it." }), /not waiting for operations/);
    assert.equal((await payoutReconciliationOperationsPage(db)).stopped.some((row) => row.payout.id === payout.id), false);
  };
  await t.test("a return case", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { amount: HALF });
    await db.execute(
      `INSERT INTO return_cases (${(await columns("return_cases")).join(", ")}) SELECT ${(await columns("return_cases")).map((name) => returnCaseValue(name)).join(", ")} FROM orders WHERE id = $1`,
      [payout.orderId],
    );
    await chargeback(payout, "lost", { amount: HALF });
    await held(payout);
  });
  await t.test("a later change of the order", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { amount: HALF });
    await transitionOrderStatus(db, payout.orderId, "refund_requested", { actorType: "admin", actorId: payout.adminId });
    await db.execute("UPDATE orders SET status = 'disputed' WHERE id = $1", [payout.orderId]);
    await chargeback(payout, "lost", { amount: HALF });
    await held(payout);
  });
  await t.test("a refund that still waits", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { amount: HALF });
    await queuePaymentRefund(db, { actor: admin(payout), paymentId: payout.paymentId, provider: mockPaymentProvider, amount: 100_00, owners: { merchant: 100_00, creator: 0, courier: 0, neo: 0 }, reason: "Goodwill", refundsEnabled: true });
    await chargeback(payout, "lost", { amount: HALF });
    await held(payout);
  });
  await t.test("a refund that Neo counted before", async () => {
    const payout = await executablePayout();
    await report(payout, "succeeded", 1_000_00);
    await loseHalf(payout);
    await held(payout);
  });
  await t.test("an amount that Neo could not count", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { amount: HALF });
    assert.equal((await report(payout, "lost", 99_000_00, "too-much")).outcome, "conflict");
    await chargeback(payout, "lost", { amount: HALF });
    await held(payout);
  });
});

test("a payment that Neo refunded in part still pays out nothing", async () => {
  const payout = await executablePayout();
  await db.execute("UPDATE orders SET status = 'refund_requested', updated_at = $1 WHERE id = $2", [now(), payout.orderId]);
  await report(payout, "succeeded", HALF);
  await db.execute("UPDATE orders SET status = 'completed', updated_at = $1 WHERE id = $2", [now(), payout.orderId]);
  assert.equal(await readStatus(payout), "held");
  await assert.rejects(queue(payout), /current status is held/);
});

test("the usual checks still stop a payout of what is left", async () => {
  const payout = await executablePayout();
  await loseHalf(payout);
  assert.equal(await readStatus(payout), "eligible");
  await assert.rejects(queue(payout, { transfersEnabled: false }), /kill switch/);
  await db.execute("UPDATE merchants SET status = 'suspended' WHERE id = $1", [payout.ownerId]);
  assert.equal(await readStatus(payout), "held");
  await db.execute("UPDATE merchants SET status = 'active' WHERE id = $1", [payout.ownerId]);
  assert.equal(await readStatus(payout), "eligible");
  await reviewPayoutVerification(db, { actor: admin(payout), attemptId: payout.verificationAttemptId, decision: "revoke", notes: "Recipient changed.", ownerId: payout.ownerId, ownerType: "merchant" });
  await assert.rejects(queue(payout), /not eligible for transfer/);
  assert.deepEqual(payout.calls, []);
});

test("a payout that was already sent is not sent again after a partial loss", async () => {
  const payout = await executablePayout();
  await queue(payout);
  await deliver(payout);
  await loseHalf(payout);
  await assertMoney(payout, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1, order: "completed", recovery: payout.amount - LEFT });
  await assertNoSecondAttempt(payout);
});

test("a queued payout is cancelled by a second chargeback, and only what is left after both is sent", async () => {
  const payout = await executablePayout();
  await loseHalf(payout);
  assert.equal(await readStatus(payout), "eligible");
  await queue({ ...payout, amount: LEFT });
  await chargeback(payout, "opened", { caseId: "second", amount: 1_000_00 });
  assert.equal((await stateOf(payout)).payout, "held");
  assert.equal((await deliver(payout)).outbox, undefined);
  await chargeback(payout, "lost", { caseId: "second", amount: 1_000_00 });
  const { amount, ...rest } = await stateOf(payout);
  assert.deepEqual(rest, { order: "completed", payout: "eligible", held: 0, available: amount });
  await queue(payout);
  await deliver(payout);
  await assertMoney({ ...payout, amount }, { payout: "paid", attempts: ["cancelled", "paid"], commands: ["cancelled", "completed"], sent: 1, order: "completed", recovery: 0 });
});

test("a creator is paid the recorded share that is left", async () => {
  const payout = await executablePayout("creator");
  await loseHalf(payout);
  const left = await stateOf(payout);
  assert.deepEqual(left, { order: "completed", payout: "eligible", amount: 500_00, held: 0, available: 500_00 });
  await queue(payout);
  await deliver(payout);
  await assertMoney({ ...payout, amount: left.amount }, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1, order: "completed", recovery: 0 });
});

/** Events of one payment in order: the case, what happened to it, and the amount the provider named. */
type CaseEvent = readonly [caseId: string, status: "opened" | "won" | "lost", amount: number];
const FULL = 10_000_00;

test("only the lost part of a chargeback is taken, whatever amount it was opened for", async (t) => {
  const cases: Array<[string, readonly CaseEvent[], number]> = [
    ["opened for all, lost for a half", [["a", "opened", FULL], ["a", "lost", HALF]], HALF],
    ["opened for less than was lost", [["a", "opened", 2_000_00], ["a", "lost", HALF]], HALF],
    ["lost without an opened event, which then comes late", [["a", "lost", HALF], ["a", "opened", FULL]], HALF],
    ["two cases for all, lost one after the other", [["a", "opened", FULL], ["b", "opened", FULL], ["a", "lost", 2_000_00], ["b", "lost", 3_000_00]], HALF],
    ["one case won and another lost for a part", [["a", "opened", FULL], ["b", "opened", FULL], ["a", "lost", HALF], ["b", "won", FULL]], HALF],
    ["a loss that needs money another case reserved", [["a", "opened", HALF], ["b", "lost", 8_000_00], ["a", "won", HALF]], 2_000_00],
    ["a case opened for all after another took a half", [["a", "lost", HALF], ["b", "opened", FULL], ["b", "lost", 1_000_00]], 4_000_00],
  ];
  for (const owner of ["merchant", "creator"] as const) for (const [label, events, left] of cases) await t.test(`${owner}: ${label}`, async () => {
    const payout = await executablePayout(owner);
    for (const [caseId, status, amount] of events) await report(payout, status, amount, caseId);
    const { amount, ...rest } = await stateOf(payout);
    // Every loss is shared out again over what is left, so a creator's part can differ by one minor unit.
    const expected = owner === "merchant" ? left : left / 10;
    assert.ok(Math.abs(amount - expected) <= 1, `${amount} instead of ${expected}`);
    assert.deepEqual(rest, { order: "completed", payout: "eligible", held: 0, available: amount });
    await queue({ ...payout, amount });
    await deliver(payout);
    await assertMoney({ ...payout, amount }, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1, order: "completed", recovery: 0 });
  });
});

test("while one case is open, a loss in another takes only its own part", async () => {
  const payout = await executablePayout();
  await report(payout, "opened", FULL, "a");
  await report(payout, "opened", FULL, "b");
  await report(payout, "lost", HALF, "a");
  assert.deepEqual(await stateOf(payout), { order: "disputed", payout: "held", amount: 0, held: 0, available: HALF }, "case b reserved nothing, because case a had all of it");
  await assert.rejects(queue(payout), /current status is held/);
  await report(payout, "lost", 1_000_00, "b");
  assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: 4_000_00, held: 0, available: 4_000_00 });
});

test("the unlost part stays held when the money was not released, and a sent payout is only recovered for the loss", async () => {
  const { sale, ownerId } = await executablePayout();
  const part = await orderAt(sale, ownerId, "delivered");
  await report(part, "opened", FULL);
  await report(part, "lost", HALF);
  assert.deepEqual(await stateOf(part), { order: "delivered", payout: "pending", amount: 0, held: LEFT, available: 0 });
  await transitionOrderStatus(db, part.orderId, "completed", { actorType: "system", actorId: "payout-stranded-test" });
  assert.deepEqual(await stateOf(part), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });

  const before = await executablePayout();
  await queue(before);
  await deliver(before);
  await report(before, "opened", FULL);
  await report(before, "lost", HALF);
  const during = await executablePayout();
  await queue(during);
  await deliver(during, { call: async (send) => { await report(during, "opened", FULL); return await send(); } });
  await report(during, "lost", HALF);
  for (const payout of [before, during]) {
    await assertMoney(payout, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1, order: "completed", recovery: HALF });
    assert.deepEqual(await stateOf(payout), { order: "completed", payout: "paid", amount: payout.amount, held: 0, available: 0 });
  }
});

test("a reserve that repaid a debt meanwhile gives back only what is left of it", async () => {
  for (const [result, amount, left] of [["lost", 2_000_00, 5_000_00], ["won", FULL, 7_000_00]] as const) {
    const paid = await executablePayout();
    await queue(paid);
    await deliver(paid);
    const next = await orderAt(paid.sale, paid.ownerId, "delivered");
    await transitionOrderStatus(db, next.orderId, "completed", { actorType: "system", actorId: "payout-stranded-test" });
    assert.equal((await stateOf(next)).available, FULL);
    await report(next, "opened", FULL);
    // The seller now owes NGN 3,000 for the payout that was already sent. The next page view takes it from the reserved money.
    await report(paid, "lost", 3_000_00);
    assert.equal((await stateOf(next)).held, 7_000_00);
    await report(next, result, amount);
    assert.deepEqual(await stateOf(next), { order: "completed", payout: "eligible", amount: left, held: 0, available: left }, result);
    assert.equal((await settlementNegativeBalance(db, { ownerType: "merchant", ownerId: paid.ownerId, currency: "NGN" })).amount, 0);
  }
});

test("a chargeback that opens again holds the payout until it ends again", async (t) => {
  const results: Array<[string, number, string, number]> = [
    ["won", FULL, "completed", LEFT],
    ["lost", 2_000_00, "completed", 3_000_00],
    ["lost", HALF, "refunded", 0],
  ];
  for (const owner of ["merchant", "creator"] as const) for (const [result, amount, order, left] of results) await t.test(`${owner}: then ${result} for ${amount / 100}`, async () => {
    const payout = await executablePayout(owner);
    await loseHalf(payout);
    const share = (value: number) => owner === "merchant" ? value : value / 10;
    assert.equal((await stateOf(payout)).amount, share(LEFT));
    await queue(payout);
    // The provider can name the whole payment again, although half of it is gone.
    assert.equal((await report(payout, "opened", FULL)).outcome, "observed");
    assert.deepEqual(await stateOf(payout), { order: "disputed", payout: "held", amount: 0, held: share(LEFT), available: 0 });
    assert.equal((await deliver(payout)).outbox, undefined);
    assert.deepEqual(payout.calls, []);
    await assert.rejects(queue(payout), /current status is held/);
    assert.equal(await alerts(payout, "provider_chargeback_reopened"), 1);
    assert.equal((await report(payout, result as "won" | "lost", amount)).outcome, "applied");
    assert.deepEqual(await stateOf(payout), { order, payout: left ? "eligible" : "held", amount: share(left), held: 0, available: share(left) });
    // Staff check the provider when one case ends twice, because the first loss stays counted.
    assert.equal(await alerts(payout, "provider_chargeback_ended_again"), 1);
    await report(payout, "opened", FULL).catch(() => undefined);
    assert.notEqual((await stateOf(payout)).payout, "eligible", "it can open a third time");
  });
});

test("a chargeback that opens again after it was won is a chargeback like any other", async () => {
  const payout = await executablePayout();
  await chargeback(payout, "opened");
  await chargeback(payout, "won");
  assert.equal((await stateOf(payout)).payout, "eligible");
  await report(payout, "opened", FULL);
  assert.deepEqual(await stateOf(payout), { order: "disputed", payout: "held", amount: 0, held: FULL, available: 0 });
  await report(payout, "won", FULL);
  assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: FULL, held: 0, available: FULL });
  await report(payout, "opened", FULL);
  await report(payout, "lost", HALF);
  assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
});

test("a chargeback that opens again after the seller went on with the order still holds the money", async () => {
  const { sale, ownerId } = await executablePayout();
  const part = await orderAt(sale, ownerId, "paid");
  await loseHalf(part);
  const system = { actorType: "system" as const, actorId: "payout-stranded-test" };
  await transitionOrderStatus(db, part.orderId, "accepted", system);
  assert.equal((await report(part, "opened", HALF)).outcome, "observed");
  for (const next of AFTER_PAID.slice(1)) await transitionOrderStatus(db, part.orderId, next, system);
  const { payout, amount } = await stateOf(part);
  assert.deepEqual({ payout, amount }, { payout: "held", amount: 0 });
  await report(part, "won", HALF);
  assert.deepEqual(await stateOf(part), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
});

test("what Neo cannot be sure about is never dropped in silence", async (t) => {
  await t.test("a second loss of the same amount in a case that did not open again", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    assert.equal((await report(payout, "lost", HALF)).outcome, "observed");
    assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT }, "it counts once");
    assert.equal(await alerts(payout, "provider_chargeback_loss_repeated"), 1);
  });
  await t.test("a win after a loss that Neo counted", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    assert.equal((await report(payout, "won", FULL)).outcome, "conflict");
    assert.equal((await stateOf(payout)).payout, "held");
    await assert.rejects(queue(payout), /current status is held/);
    assert.equal(await alerts(payout, "payment_adjustment_conflict"), 1);
  });
  await t.test("a loss that does not fit what is left", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    assert.equal((await stateOf(payout)).payout, "eligible");
    assert.equal((await report(payout, "lost", FULL, "other")).outcome, "conflict");
    const { status, amount } = await (async () => { await readStatus(payout); return await getPayout(db, payout.id); })();
    assert.deepEqual({ status, amount }, { status: "held", amount: 0 }, "the page does not offer money that cannot be sent");
  });
});

test("a queued payout is checked again just before it is sent", async () => {
  const payout = await executablePayout();
  await loseHalf(payout);
  assert.equal(await readStatus(payout), "eligible");
  await queue({ ...payout, amount: LEFT });
  // Something makes the amount unsure without touching the order, the payout or its command.
  await db.execute(`INSERT INTO financial_operations_alerts (id, alert_type, entity_type, entity_id, severity, message, details_json, status, created_at)
    VALUES ($1, 'payment_adjustment_conflict', 'payment', $2, 'critical', 'Unsure.', '{}', 'open', $3)`, [crypto.randomUUID(), payout.paymentId, now()]);
  await deliver(payout);
  assert.deepEqual(payout.calls, []);
});

test("the seller goes on in WhatsApp with an order that came back after a partial loss", async () => {
  const { sale, ownerId, userId } = await executablePayout();
  const part = await orderAt(sale, ownerId, "paid");
  await loseHalf(part);
  const act = async (action: "confirm_stock" | "mark_preparing", expectedOrderStatus: "paid" | "accepted") => (await executeSellerOrderFulfilmentAction(db, {
    actorUserId: userId, merchantId: ownerId, orderId: part.orderId, action, expectedOrderStatus, idempotencyKey: `seller-order:${part.orderId}:${action}` })).order.status;
  assert.equal(await act("confirm_stock", "paid"), "accepted");
  await report(part, "opened", HALF);
  await assert.rejects(act("mark_preparing", "accepted"), /confirmed buyer payment/);
  await report(part, "won", HALF);
  assert.equal(await act("mark_preparing", "accepted"), "preparing");
});

/** The seller's web page and WhatsApp, each with the action that fits the order now. */
async function sellerActs(payout: Payout, userId: string, where: "web" | "whatsapp") {
  const order = await getOrder(db, payout.orderId);
  const intent = ({ paid: "confirm_stock", accepted: "mark_preparing", preparing: "mark_ready", ready_for_dispatch: "request_dispatch" } as const)[order.status as string] ?? "complete_order";
  return where === "web" ? await applySellerOrderAction(db, { merchant: await getMerchant(db, payout.ownerId), user: await getUser(db, userId), order, intent })
    : await executeSellerOrderFulfilmentAction(db, { actorUserId: userId, merchantId: payout.ownerId, orderId: order.id, action: intent, expectedOrderStatus: order.status, idempotencyKey: crypto.randomUUID() });
}

test("when the rest is lost after the seller went on, the seller cannot go on and staff are told", async () => {
  const system = { actorType: "system" as const, actorId: "payout-stranded-test" };
  for (const [at, isBooked, expected] of [["accepted", false, "refunded"], ["preparing", false, "refunded"], ["ready_for_dispatch", false, "refunded"],
    ["ready_for_dispatch", true, "ready_for_dispatch"], ["dispatched", true, "dispatched"], ["in_transit", true, "in_transit"]] as const) {
    const label = `${at}${isBooked ? " with a courier" : ""}`;
    const { sale, ownerId, userId } = await executablePayout();
    const part = await orderAt(sale, ownerId, "paid");
    await loseHalf(part);
    for (const next of AFTER_PAID.slice(0, AFTER_PAID.indexOf(at) + 1)) await transitionOrderStatus(db, part.orderId, next, system);
    if (isBooked) await db.execute("UPDATE orders SET shipment_id = $1 WHERE id = $2", [`shipment-${part.orderId}`, part.orderId]);
    await report(part, "opened", HALF, "b");
    await report(part, "lost", HALF, "b");
    assert.equal((await getPayment(db, part.paymentId)).status, "refunded", label);
    assert.deepEqual(await stateOf(part), { order: expected, payout: "held", amount: 0, held: 0, available: 0 }, label);
    for (const where of ["web", "whatsapp"] as const) await assert.rejects(sellerActs(part, userId, where), `${label}: ${where}`);
    const { orderNumber } = await getOrder(db, part.orderId);
    const told = (await paymentAdjustmentOperationsPage(db)).alerts.filter((alert) => alert.alert_type === "order_lost_its_payment" && String(alert.entity_id).startsWith(part.paymentId));
    assert.equal(told.length, 1, label);
    assert.match(String(told[0]!.message), new RegExp(`${orderNumber}.*${isBooked ? "The courier may already have the goods" : "Neo closed the order"}`), label);
    if (!isBooked) continue;
    // Tracking goes on, and the seller cannot complete the order after it.
    for (const next of AFTER_PAID.slice(AFTER_PAID.indexOf(at) + 1, -1)) await transitionOrderStatus(db, part.orderId, next, system);
    await assert.rejects(sellerActs(part, userId, "web"), /payment/, label);
    assert.deepEqual(await stateOf(part), { order: "delivered", payout: "held", amount: 0, held: 0, available: 0 }, label);
  }
  const { sale, ownerId } = await executablePayout();
  const returned = await orderAt(sale, ownerId, "paid");
  await loseHalf(returned);
  await transitionOrderStatus(db, returned.orderId, "accepted", system);
  await report(returned, "succeeded", HALF);
  assert.equal((await getOrder(db, returned.orderId)).status, "refunded");
  assert.match((await db.queryOne<{ message: string }>("SELECT message FROM financial_operations_alerts WHERE alert_type = 'order_lost_its_payment' AND entity_id LIKE $1 || ':%'", [returned.paymentId]))!.message, /^Refund /, "staff who refunded the rest are reminded of the goods");

  const usual = await executablePayout();
  await chargeback(usual, "opened");
  await chargeback(usual, "lost");
  assert.equal(await alerts(usual, "order_lost_its_payment"), 0, "the seller had nothing left to do");
});

test("the seller waits on the web too while a chargeback on the rest is open", async () => {
  const { sale, ownerId, userId } = await executablePayout();
  const part = await orderAt(sale, ownerId, "paid");
  await loseHalf(part);
  assert.equal((await sellerActs(part, userId, "web")).order.status, "accepted");
  await report(part, "opened", HALF, "b");
  await assert.rejects(sellerActs(part, userId, "web"), /payment/);
  await report(part, "won", HALF, "b");
  assert.equal((await sellerActs(part, userId, "web")).order.status, "preparing");
});

for (const at of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit"] as const) test(`a first chargeback that opens on an order that is ${at} holds the payout until it ends`, async () => {
  const system = { actorType: "system" as const, actorId: "payout-stranded-test" };
  for (const [result, isDelivered, expected] of [
    ["won", true, { order: "completed", payout: "eligible", amount: 10_000_00, held: 0, available: 10_000_00 }],
    ["won", false, { order: "completed", payout: "eligible", amount: 10_000_00, held: 0, available: 10_000_00 }],
    ["lost half", true, { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT }],
    ["lost half", false, { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT }],
    ["lost all", true, { order: "refunded", payout: "held", amount: 0, held: 0, available: 0 }],
  ] as const) {
    const label = `${result} ${isDelivered ? "after" : "before"} the order is completed`;
    const { sale, ownerId, userId } = await executablePayout();
    const part = { ...await orderAt(sale, ownerId, "paid"), userId };
    const goTo = async (from: string, to: string) => { for (const next of AFTER_PAID.slice(AFTER_PAID.indexOf(from as never) + 1, AFTER_PAID.indexOf(to as never) + 1)) await transitionOrderStatus(db, part.orderId, next, system); };
    await goTo("paid", at);
    assert.equal((await report(part, "opened", HALF)).outcome, "observed", label);
    assert.equal((await getOrder(db, part.orderId)).status, at, `${label}: tracking needs the status`);
    assert.equal(await alerts(part, "provider_chargeback_opened"), 1, label);
    if (["accepted", "preparing", "ready_for_dispatch"].includes(at)) for (const where of ["web", "whatsapp"] as const) await assert.rejects(sellerActs(part, userId, where), /is on hold/, `${label}: ${where}`);
    if (isDelivered) {
      // The courier's updates go on. The order can be completed, but nothing is paid out.
      await goTo(at, "completed");
      const waiting = await stateOf(part);
      assert.deepEqual([waiting.order, waiting.payout, waiting.amount], ["completed", "held", 0], label);
      await assert.rejects(queue(part), label);
    }
    if (result === "won") await report(part, "won", HALF);
    else await report(part, "lost", result === "lost all" ? (await getPayment(db, part.paymentId)).amount : HALF);
    if (!isDelivered) await goTo(at, "completed");
    assert.deepEqual(await stateOf(part), expected, label);
    assert.equal(await count("SELECT COUNT(*) AS count FROM settlement_reserve_lots WHERE payment_id = $1 AND status = 'active'", part.paymentId), 0, label);
    assert.equal(await owedBack(part), 0, label);
  }
});

test("a queued payout waits while a chargeback message of its payment is not processed yet", async () => {
  const { receiveInboxEvent } = await import("../src/shared/durable-queue");
  for (const result of ["won", "lost"] as const) {
    const payout = await executablePayout();
    await queue(payout);
    // The worker was off, and older messages are in front of the chargeback.
    for (const one of [await executablePayout(), await executablePayout(), payout]) {
      const event = adjustmentEvent(await getPayment(db, one.paymentId), "opened", HALF, caseReference(one));
      await receiveInboxEvent(db, { provider: "mock", eventType: "payment_adjustment_callback", providerEventId: event.eventId, conversationKey: event.providerReference, payload: event });
    }
    const { outbox } = await deliver(payout);
    assert.deepEqual([outbox?.status, outbox?.attempts, payout.calls.length], ["pending", 0, 0]);
    // These turns also send the messages about the chargebacks, which `deliver` does not expect.
    for (const later of [61_000, 122_000]) await settle(deliver(payout, { at: new Date(Date.now() + later).toISOString() }));
    await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE command_type = 'whatsapp_send' AND status = 'pending'");
    await assertMoney(payout, { payout: "held", attempts: ["cancelled"], commands: ["cancelled"], sent: 0 });
    await chargeback(payout, result, { amount: HALF });
    assert.equal(await readStatus(payout), "eligible");
    await queue({ ...payout, amount: (await getPayout(db, payout.id)).amount });
    await deliver(payout);
    assert.deepEqual([payout.calls.length, (await getPayout(db, payout.id)).amount, await owedBack(payout)], [1, result === "won" ? FULL : HALF, 0]);
  }
});

test("a queued payout and a queued refund wait for a chargeback message of its payment that failed for good, until staff replay it", async () => {
  const { receiveInboxEvent, replayInboxEvent } = await import("../src/shared/durable-queue");
  const lose = async (part: Payout) => {
    const event = adjustmentEvent(await getPayment(db, part.paymentId), "opened", HALF, caseReference(part));
    const { event: { id } } = await receiveInboxEvent(db, { provider: "mock", eventType: "payment_adjustment_callback", providerEventId: event.eventId, conversationKey: event.providerReference, payload: event });
    await db.execute("UPDATE inbox_events SET status = 'dead_letter' WHERE id = $1", [id]);
    return id;
  };
  const payout = await executablePayout();
  await queue(payout);
  const id = await lose(payout);
  for (const later of [0, 61_000, 3_600_000]) {
    const { outbox } = await deliver(payout, { at: new Date(Date.now() + later).toISOString() });
    assert.deepEqual([outbox?.status, outbox?.attempts, payout.calls.length], ["pending", 0, 0]);
  }
  await replayInboxEvent(db, id, admin(payout));
  await settle(deliver(payout, { at: new Date(Date.now() + 7_200_000).toISOString() }));
  await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE command_type = 'whatsapp_send' AND status = 'pending'");
  await assertMoney(payout, { payout: "held", attempts: ["cancelled"], commands: ["cancelled"], sent: 0 });

  const { sale, ownerId, adminId } = await executablePayout();
  const part = await orderAt(sale, ownerId, "delivered");
  await db.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [part.orderId]);
  const { command } = await queuePaymentRefund(db, { actor: { actorType: "admin", actorId: adminId }, paymentId: part.paymentId, provider: mockPaymentProvider, reason: "The buyer sent it back.", refundsEnabled: true });
  const failed = await lose(part);
  let sent = 0;
  const provider = { ...mockPaymentProvider, async createRefund(input: Parameters<NonNullable<typeof mockPaymentProvider.createRefund>>[0]) { sent += 1; return await mockPaymentProvider.createRefund!(input); } };
  await assert.rejects(deliverPaymentRefundCommand(db, command, provider, true), /staff must replay it/);
  await db.execute("UPDATE inbox_events SET status = 'completed' WHERE id = $1", [failed]);
  assert.equal(sent, 0);
  await deliverPaymentRefundCommand(db, command, provider, true);
  assert.equal(sent, 1, "without that message the refund goes out");
});

test("the seller cannot go on while a chargeback message of the payment failed, nor during the chargeback, and can after it", async () => {
  const { receiveInboxEvent } = await import("../src/shared/durable-queue");
  for (const where of ["web", "whatsapp"] as const) for (const [status, result, next] of [["accepted", "won", "preparing"], ["preparing", "lost", "ready_for_dispatch"]] as const) {
    const { sale, ownerId, userId } = await executablePayout();
    const part = await orderAt(sale, ownerId, "paid");
    for (const to of status === "preparing" ? ["accepted", "preparing"] as const : ["accepted"] as const) await transitionOrderStatus(db, part.orderId, to, { actorType: "system", actorId: "payout-stranded-test" });
    const stops = async (why: string) => {
      await assert.rejects(sellerActs(part, userId, where), /is on hold/, `${where} ${status}: ${why}`);
      assert.equal((await getOrder(db, part.orderId)).status, status);
      assert.equal(await count("SELECT COUNT(*) AS count FROM conversation_action_receipts WHERE subject_id = $1", part.orderId), 0, "the same tap works later");
    };
    const event = adjustmentEvent(await getPayment(db, part.paymentId), "opened", HALF, caseReference(part));
    const { event: { id } } = await receiveInboxEvent(db, { provider: "mock", eventType: "payment_adjustment_callback", providerEventId: event.eventId, conversationKey: event.providerReference, payload: event });
    await stops("the message waits");
    await db.execute("UPDATE inbox_events SET status = 'dead_letter' WHERE id = $1", [id]);
    await stops("the message failed for good");
    await report(part, "opened", HALF);
    await db.execute("UPDATE inbox_events SET status = 'completed' WHERE id = $1", [id]);
    await stops("the chargeback is open");
    await report(part, result, HALF);
    await sellerActs(part, userId, where);
    assert.equal((await getOrder(db, part.orderId)).status, next);
  }
});

test("a seller cannot order a courier in WhatsApp while a first chargeback is open", async () => {
  const { sale, ownerId, userId } = await executablePayout();
  const part = await orderAt(sale, ownerId, "paid");
  for (const next of ["accepted", "preparing", "ready_for_dispatch"] as const) await transitionOrderStatus(db, part.orderId, next, { actorType: "system", actorId: "payout-stranded-test" });
  const { id } = await createAddress(db, { userId, recipientName: "Seller", phoneNumber: "+2348000000001", line1: "1 Seller Road", city: "Lagos", state: "Lagos" });
  await db.execute("UPDATE merchants SET pickup_address_id = $1 WHERE id = $2", [id, ownerId]);
  await db.execute("UPDATE orders SET delivery_address_id = $1 WHERE id = $2", [id, part.orderId]);
  await report(part, "opened", HALF);
  await assert.rejects(executeSellerOrderFulfilmentAction(db, { actorUserId: userId, merchantId: ownerId, orderId: part.orderId, action: "request_dispatch", expectedOrderStatus: "ready_for_dispatch",
    idempotencyKey: `dispatch-${part.orderId}`, logisticsProvider: mockLogisticsProvider }), /is on hold/);
  assert.equal(await count("SELECT COUNT(*) AS count FROM conversation_action_receipts WHERE subject_id = $1", part.orderId), 0, "the same tap works after the chargeback ended");
});

test("the rest of an order that came back can be refunded, and never more than the rest", async () => {
  const { sale, ownerId, adminId, userId } = await executablePayout();
  const refund = async (payout: Payout, amount?: number) => await queuePaymentRefund(db, { actor: { actorType: "admin", actorId: adminId }, paymentId: payout.paymentId, provider: mockPaymentProvider, amount,
    owners: amount ? { merchant: amount, creator: 0, courier: 0, neo: 0 } : undefined, reason: "The buyer gets the rest back.", refundsEnabled: true });
  const send = async (queued: Awaited<ReturnType<typeof refund>>) => {
    await deliverPaymentRefundCommand(db, queued.command, mockPaymentProvider, true);
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: adjustmentEvent(await getPayment(db, queued.attempt.paymentId), "succeeded", queued.attempt.amount, `refund-${queued.attempt.id}`) });
  };
  for (const status of ["paid", "delivered"] as const) {
    const part = await orderAt(sale, ownerId, status);
    await assert.rejects(refund(part), /requires a buyer refund request/, "a paid order without a loss still needs the request");
    await loseHalf(part);
    await assert.rejects(refund(part, LEFT + 1), /exceeds the remaining/);
    const first = await refund(part, 1_000_00);
    const waiting = await stateOf(part);
    assert.deepEqual([waiting.payout, waiting.amount], ["held", 0]);
    await assert.rejects(sellerActs(part, userId, "web"), /payment/, "the seller waits for the refund");
    await send(first);
    const after = await stateOf(part);
    assert.deepEqual([after.order, after.payout, after.amount], [status, "held", 0]);
    const rest = await refund(part);
    assert.equal(rest.attempt.amount, LEFT - 1_000_00);
    await send(rest);
    assert.equal((await getPayment(db, part.paymentId)).status, "refunded");
    assert.deepEqual(await stateOf(part), { order: "refunded", payout: "held", amount: 0, held: 0, available: 0 });
  }
});

test("the buyer can ask for the rest of an order that came back", async () => {
  const { sale, ownerId, adminId } = await executablePayout();
  const part = await orderAt(sale, ownerId, "paid");
  await loseHalf(part);
  assert.equal((await buyerOrderRefundEligibility(db, part.orderId, part.buyerId)).eligible, true);
  const ask = async () => await requestOrderRefundByBuyer(db, { orderId: part.orderId, buyerId: part.buyerId, expectedOrderStatus: "paid", expectedPaymentId: part.paymentId, expectedPaymentStatus: "partially_refunded", reason: "Not needed." });
  assert.equal((await ask()).order.status, "refund_requested");
  assert.equal((await ask()).alreadyApplied, true);
  const asked = await stateOf(part);
  assert.deepEqual([asked.order, asked.payout, asked.amount], ["refund_requested", "held", 0]);
  assert.equal((await queuePaymentRefund(db, { actor: { actorType: "admin", actorId: adminId }, paymentId: part.paymentId, provider: mockPaymentProvider, reason: "Approved.", refundsEnabled: true })).attempt.amount, LEFT);

  const refunded = await orderAt(sale, ownerId, "paid");
  await report(refunded, "succeeded", HALF);
  assert.equal((await buyerOrderRefundEligibility(db, refunded.orderId, refunded.buyerId)).eligible, false, "a refund by Neo is not a lost chargeback");
});

test("a case number belongs to one payment", async (t) => {
  const on = async (payout: Payout, status: "opened" | "won" | "lost", amount: number, number: string, session = db) =>
    await processPaymentAdjustmentEvent(session, { provider: "mock", event: adjustmentEvent(await getPayment(db, payout.paymentId), status, amount, number) });
  const back = { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT };
  await t.test("two payments with the same number, of one shop and of two", async () => {
    for (const isOneShop of [true, false]) {
      const first = await executablePayout();
      const second = isOneShop ? { ...first, ...await secondOrder(first) } : await executablePayout();
      const number = `same-${first.id}`;
      // Both arrive at once. One may have to come again, as after any failed event.
      const both = [first, second].map((payout, index) => async () => await on(payout, "opened", FULL, number, index ? other : db));
      for (const [index, result] of (await Promise.all(both.map(async (open) => await settle(open())))).entries()) if (result.error) await both[index]!();
      const held = { order: "disputed", payout: "held", amount: 0, held: FULL, available: 0 };
      assert.deepEqual([await stateOf(first), await stateOf(second)], [held, held], `one shop: ${isOneShop}`);
      await on(first, "lost", HALF, number);
      assert.deepEqual([await stateOf(first), await stateOf(second)], [back, held], "the other case is still open");
      await on(second, "won", FULL, number);
      assert.deepEqual(await stateOf(second), { ...back, amount: FULL, available: FULL });
      await on(first, "opened", LEFT, number);
      assert.equal((await stateOf(first)).payout, "held", "the first one opened again");
      assert.equal((await stateOf(second)).payout, "eligible");
      await on(first, "won", LEFT, number);
      assert.deepEqual(await stateOf(first), back);
    }
  });
  await t.test("numbers that begin with another number, on one payment", async () => {
    const payout = await executablePayout();
    const number = `9-${payout.id}`;
    const others = [`${number}1`, `${number}:reopened:1`, `${number}:payment:1`];
    await on(payout, "opened", 1_000_00, number);
    for (const name of others) await on(payout, "opened", 1_000_00, name);
    for (const step of ["won", "opened", "won"] as const) await on(payout, step, 1_000_00, number);
    assert.deepEqual(await stateOf(payout), { order: "disputed", payout: "held", amount: 0, held: 3_000_00, available: FULL - 3_000_00 });
    for (const name of others) await on(payout, "won", 1_000_00, name);
    assert.deepEqual(await stateOf(payout), { ...back, amount: FULL, available: FULL });
  });
});

test("staff can read which order an amount that does not fit keeps on hold, and why", async () => {
  const payout = await executablePayout();
  await chargeback(payout, "opened");
  assert.equal((await report(payout, "lost", FULL + 100_00)).outcome, "conflict");
  await chargeback(payout, "lost", { amount: HALF });
  assert.deepEqual(await stateOf(payout), { order: "disputed", payout: "held", amount: 0, held: 0, available: LEFT });
  const { orderNumber } = await getOrder(db, payout.orderId);
  const alert = (await paymentAdjustmentOperationsPage(db)).alerts.find((row) => String(row.entity_id).startsWith(`${payout.paymentId}:`) && row.alert_type === "payment_adjustment_conflict");
  assert.equal(alert?.message, `It does not fit what is left of the payment. The provider reported a chargeback (lost) of NGN 10100.00 on payment ${payout.paymentId} for order ${orderNumber}, and Neo did not count it. The seller's payout and refunds of this payment wait while this alert is open.`);
});

/** Half of the payment is lost, and then a loss arrives that does not fit the rest. */
async function unsurePayout(owner: "merchant" | "creator" = "merchant"): Promise<Payout> {
  const payout = await executablePayout(owner);
  await loseHalf(payout);
  assert.equal((await report(payout, "lost", FULL, "too-much")).outcome, "conflict");
  assert.equal((await stateOf(payout)).payout, "held");
  return payout;
}
const conflictsOf = (payout: Payout) => db.query<{ id: string; entity_id: string; message: string }>(
  "SELECT id, entity_id, message FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_conflict' AND status = 'open' AND split_part(entity_id, ':', 1) = $1 ORDER BY created_at, id", [payout.paymentId]);
/** What the staff page says about a loss of more than what is left. */
const factsOnPage = async (alertId: string) => (await paymentAdjustmentOperationsPage(db)).alerts.find((alert) => alert.id === alertId)?.facts as AlertFacts | undefined;
const lossOnPage = async (alertId: string) => { const facts = await factsOnPage(alertId); return facts?.isTooMuch ? facts : undefined; };
const closeAlert = async (payout: Payout, alertId: string, { on = db, note = "The provider took this from another payment.", actor = admin(payout) as Parameters<typeof decideChargedTwice>[1]["actor"], decision = "close" as "close" | "count" | "leave", ...page }: {
  on?: AppDatabase; note?: string; actor?: Parameters<typeof decideChargedTwice>[1]["actor"]; decision?: "close" | "count" | "leave"; left?: number } = {}) =>
  await decideChargedTwice(on, { actor, alertId, decision, note, left: "left" in page ? page.left : (await lossOnPage(alertId))?.left });
/** Closes the only open alert about an amount that Neo could not count. */
async function closeOnly(payout: Payout) {
  const open = await conflictsOf(payout);
  assert.equal(open.length, 1);
  await closeAlert(payout, open[0]!.id);
}
const closings = (payout: Payout) => db.query<{ actor_type: string; actor_id: string; created_at: string; after_snapshot: string }>(
  "SELECT actor_type, actor_id, created_at, after_snapshot FROM audit_logs WHERE entity_type = 'payment' AND entity_id = $1 AND action = 'payment.adjustment_conflict_closed' ORDER BY created_at", [payout.paymentId]);
const STILL_HELD = { payout: "held", amount: 0 };

test("staff close an amount that Neo could not count, and the normal checks decide again", async (t) => {
  for (const owner of ["merchant", "creator"] as const) await t.test(`${owner}: closing changes no money, and then what is left is sent once`, async () => {
    const payout = await unsurePayout(owner);
    const left = owner === "merchant" ? LEFT : LEFT / 10;
    const [alert] = await conflictsOf(payout);
    const money = async () => await Promise.all(["financial_journal_transactions", "financial_journal_entries", "settlement_reserve_lots", "settlement_negative_balances", "payment_adjustment_evidence", "payment_adjustment_attempts", "payout_transfer_attempts", "outbox_commands", "payouts", "payments", "orders"]
      .map((table) => db.query(`SELECT * FROM ${table} ORDER BY 1`)));
    const before = await money();
    await closeAlert(payout, alert!.id);
    assert.deepEqual(await money(), before);
    const [closing, ...more] = await closings(payout);
    assert.deepEqual(more, []);
    assert.deepEqual([closing!.actor_type, closing!.actor_id, JSON.parse(closing!.after_snapshot)], ["admin", payout.adminId,
      { alertId: alert!.id, alertType: "payment_adjustment_conflict", decision: "close", note: "The provider took this from another payment.", left: FULL - HALF }]);
    assert.ok(Date.parse(closing!.created_at) > 0);
    assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: left, held: 0, available: left });
    await queue(payout);
    await deliver(payout);
    assert.equal(payout.calls.length, 1);
    assert.deepEqual(await stateOf(payout), { order: "completed", payout: "paid", amount: left, held: 0, available: 0 });
  });
  await t.test("an order that stayed disputed only because of the alert goes back", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened");
    await report(payout, "lost", FULL + 100_00);
    await chargeback(payout, "lost", { amount: HALF });
    assert.deepEqual(await stateOf(payout), { order: "disputed", ...STILL_HELD, held: 0, available: LEFT });
    await closeOnly(payout);
    assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
  });
  await t.test("a transfer that failed because of the alert needs a new attempt under Stopped payouts", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    await readStatus(payout);
    await queue(payout);
    await oldAlert(payout);
    await deliver(payout);
    assert.deepEqual(payout.calls, []);
    await closeOnly(payout);
    assert.equal(await readStatus(payout), "failed");
    assert.equal((await payoutReconciliationOperationsPage(db)).stopped.find((row) => row.payout.id === payout.id)?.canReopen, true);
    await reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "The alert is closed." });
    assert.equal(await readStatus(payout), "eligible");
    await queue(payout);
    await deliver(payout);
    assert.equal(payout.calls.length, 1);
  });
});

/** An alert as earlier versions stored it: only the payment id, and only for the first conflict. */
async function oldAlert(payout: Payout, eventId?: string): Promise<void> {
  await db.execute(`INSERT INTO financial_operations_alerts (id, alert_type, entity_type, entity_id, severity, message, details_json, status, created_at)
    VALUES ($1, 'payment_adjustment_conflict', 'payment', $2, 'critical', 'Unsure.', $3, 'open', $4)`, [crypto.randomUUID(), payout.paymentId, JSON.stringify(eventId ? { provider: "mock", eventId } : {}), now()]);
}

test("closing one alert frees nothing that something else still holds", async (t) => {
  /** The order waits for this alert and for one more thing. */
  const waiting = async (more: (payout: Payout) => Promise<unknown>) => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { amount: HALF });
    await report(payout, "lost", FULL + 100_00, "too-much");
    await chargeback(payout, "lost", { amount: HALF });
    await more(payout);
    const [alert] = await conflictsOf(payout);
    await closeAlert(payout, alert!.id);
    assert.equal(await chargebackLosses(db, await getPayment(db, payout.paymentId)), undefined);
    assert.deepEqual([(await getOrder(db, payout.orderId)).status, (await getPayout(db, payout.id)).status], ["disputed", "held"]);
    await assert.rejects(queue(payout));
    assert.equal((await closings(payout)).length, 1);
    return payout;
  };
  const isFree = async (payout: Payout) => assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
  await t.test("a second conflict, until that is closed too", async () => {
    const payout = await waiting((held) => report(held, "lost", FULL + 200_00, "second"));
    const [second] = await conflictsOf(payout);
    assert.match(second!.message, /NGN 10200\.00/);
    await closeOnly(payout);
    await isFree(payout);
  });
  await t.test("an open chargeback, until it ends", async () => {
    const payout = await waiting((held) => report(held, "opened", 1_000_00, "open"));
    await report(payout, "won", 1_000_00, "open");
    await isFree(payout);
  });
  await t.test("a running refund", async () => {
    await waiting((payout) => queuePaymentRefund(db, { actor: admin(payout), paymentId: payout.paymentId, provider: mockPaymentProvider, amount: 100_00, owners: { merchant: 100_00, creator: 0, courier: 0, neo: 0 }, reason: "Goodwill", refundsEnabled: true }));
  });
  await t.test("a question to staff", async () => {
    await waiting((payout) => db.execute(`INSERT INTO financial_operations_alerts (id, alert_type, entity_type, entity_id, severity, message, details_json, status, created_at)
      VALUES ($1, 'payment_adjustment_held', 'payment', $2, 'critical', 'Which charge?', '{}', 'open', $3)`, [crypto.randomUUID(), `${payout.paymentId}:asked`, now()]));
  });
  await t.test("a balance below zero", async () => {
    await waiting((payout) => {
      const account = (accountCode: "merchant_payable_held" | "merchant_payable_available") => ({ ownerType: "merchant" as const, ownerId: payout.ownerId, accountCode, accountClass: "liability" as const, normalSide: "credit" as const, currency: "NGN" as const });
      return postJournalTransaction(db, { transactionType: "settlement_reserve_release", sourceType: "payment", sourceId: payout.paymentId, sourceEventId: `below-${payout.id}`, idempotencyKey: `below-${payout.id}`, policyVersion: "test", currency: "NGN", description: "Below zero.", occurredAt: now(),
        entries: [{ account: account("merchant_payable_held"), direction: "debit", amount: 1, memo: "test" }, { account: account("merchant_payable_available"), direction: "credit", amount: 1, memo: "test" }] });
    });
  });
  await t.test("an order that this alert did not hold stays as it is", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { amount: HALF });
    await report(payout, "lost", FULL + 100_00, "too-much");
    const refund = await queuePaymentRefund(db, { actor: admin(payout), paymentId: payout.paymentId, provider: mockPaymentProvider, amount: 100_00, owners: { merchant: 100_00, creator: 0, courier: 0, neo: 0 }, reason: "Goodwill", refundsEnabled: true });
    await chargeback(payout, "won", { amount: HALF });
    await db.execute("UPDATE payment_adjustment_attempts SET status = 'failed' WHERE id = $1", [refund.attempt.id]);
    await releaseSettlementReserve(db, { paymentId: payout.paymentId, providerCaseReference: `refund-attempt:${refund.attempt.id}`, occurredAt: now() });
    await closeOnly(payout);
    assert.equal((await stateOf(payout)).order, "disputed");
    await reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "The refund failed." });
    assert.equal((await stateOf(payout)).order, "completed");
  });
});

test("every amount that Neo could not count has its own alert, also after an earlier one was closed", async (t) => {
  await t.test("two while the first is open, and one after closing", async () => {
    const payout = await unsurePayout();
    await report(payout, "lost", FULL + 200_00, "second");
    const [first, second] = await conflictsOf(payout);
    assert.match(first!.message, /NGN 10000\.00/);
    assert.match(second!.message, /NGN 10200\.00/);
    await closeAlert(payout, first!.id);
    assert.equal((await stateOf(payout)).payout, "held");
    await closeAlert(payout, second!.id);
    assert.equal((await stateOf(payout)).payout, "eligible");
    await queue(payout);

    const event = adjustmentEvent(await getPayment(db, payout.paymentId), "lost", FULL, caseReference(payout, "later"));
    const deliverEvent = async () => (await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome;
    assert.equal(await deliverEvent(), "conflict");
    const held = await stateOf(payout);
    assert.deepEqual([held.payout, held.amount], ["held", 0]);
    assert.equal((await payoutTransferAttemptsForPayout(db, payout.id)).at(-1)!.status, "cancelled");
    await closeOnly(payout);
    assert.equal(await deliverEvent(), "duplicate");
    assert.deepEqual(await conflictsOf(payout), [], "the same webhook does not open the alert again");
    assert.equal((await stateOf(payout)).payout, "eligible");
    assert.equal((await closings(payout)).length, 3);
  });
  await t.test("an alert from an earlier version holds the payout, can be closed, and then shows what it hid", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    const asEarlier = async (caseId: string, amount: number, isHidden: boolean) => {
      const event = adjustmentEvent(await getPayment(db, payout.paymentId), "lost", amount, caseReference(payout, caseId));
      await processPaymentAdjustmentEvent(db, { provider: "mock", event });
      await db.execute("DELETE FROM financial_operations_alerts WHERE entity_id = $1", [`${payout.paymentId}:${event.eventId}`]);
      if (!isHidden) await oldAlert(payout, event.eventId);
    };
    await asEarlier("first", FULL, false);
    await asEarlier("hidden", FULL + 200_00, true);
    // A question about a link that was charged twice is stored in the same way, but it has an alert of its own kind.
    await db.execute(`INSERT INTO payment_adjustment_evidence SELECT (jsonb_populate_record(evidence, jsonb_build_object('id', $2::text, 'provider_event_id', $2::text,
      'note', 'Payment was charged twice and this may be about the second charge; not applied. Staff must choose.'))).* FROM payment_adjustment_evidence evidence WHERE payment_id = $1 AND outcome = 'conflict' LIMIT 1`, [payout.paymentId, crypto.randomUUID()]);
    assert.equal((await stateOf(payout)).payout, "held");
    const [old] = await conflictsOf(payout);
    assert.equal(old!.entity_id, payout.paymentId);
    assert.ok((await paymentAdjustmentOperationsPage(db)).alerts.some((alert) => alert.id === old!.id));
    await closeOnly(payout);
    assert.equal((await stateOf(payout)).payout, "held", "staff have not seen the second one yet");
    assert.match((await conflictsOf(payout))[0]!.message, /NGN 10200\.00/);
    await closeOnly(payout);
    assert.equal((await stateOf(payout)).payout, "eligible");

    // A server that still runs the earlier version during a release stores one more.
    await asEarlier("later", FULL + 300_00, false);
    assert.equal((await stateOf(payout)).payout, "held");
    await closeOnly(payout);
    assert.deepEqual(await conflictsOf(payout), []);
    assert.equal((await stateOf(payout)).payout, "eligible");
  });
});

test("an alert is closed once, completely or not at all, and only by a finance admin with a note", async (t) => {
  await t.test("two staff members at the same moment", async () => {
    const payout = await unsurePayout();
    const [alert] = await conflictsOf(payout);
    const second = await createUser(db, { phoneNumber: uniquePhone("84"), roles: ["super_admin"] });
    const results = await Promise.allSettled([closeAlert(payout, alert!.id), closeAlert(payout, alert!.id, { on: other, actor: { actorType: "admin", actorId: second.id } })]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    assert.match(String((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason), /This alert is already closed\./);
    await assert.rejects(closeAlert(payout, alert!.id), /This alert is already closed\./, "a page that is still open");
    assert.equal((await closings(payout)).length, 1);
  });
  await t.test("the second waits for the first one's transaction", async () => {
    const payout = await unsurePayout();
    const [alert] = await conflictsOf(payout);
    let second: Promise<unknown> | undefined, waited = false;
    await closeAlert(payout, alert!.id, { on: beforeExecute(other, /UPDATE financial_operations_alerts/, async () => {
      second = closeAlert(payout, alert!.id);
      second.catch(() => undefined);
      waited = await isWaitingForPayment(payout);
    }) });
    assert.equal(waited, true);
    await assert.rejects(second!, /This alert is already closed\./);
    assert.equal((await closings(payout)).length, 1);
  });
  await t.test("another conflict that arrives during the closing holds the payout", async () => {
    const payout = await unsurePayout();
    const [alert] = await conflictsOf(payout);
    let arriving: Promise<unknown> | undefined;
    await closeAlert(payout, alert!.id, { on: beforeExecute(other, /UPDATE financial_operations_alerts/, async () => {
      arriving = report(payout, "lost", FULL + 200_00, "arriving");
      assert.equal(await isWaitingForPayment(payout), true);
    }) });
    await arriving;
    assert.match((await conflictsOf(payout))[0]!.message, /NGN 10200\.00/);
    assert.equal((await stateOf(payout)).payout, "held");
  });
  await t.test("a failure while it is written changes nothing", async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened", { amount: HALF });
    await report(payout, "lost", FULL + 100_00, "too-much");
    await chargeback(payout, "lost", { amount: HALF });
    const [alert] = await conflictsOf(payout);
    await assert.rejects(closeAlert(payout, alert!.id, { on: failOn(other, /UPDATE orders SET status/) }), /forced failure/);
    assert.equal((await conflictsOf(payout)).length, 1);
    assert.deepEqual(await closings(payout), []);
    assert.equal((await stateOf(payout)).order, "disputed");
  });
  await t.test("roles, note and the other answers", async () => {
    const payout = await unsurePayout();
    const [alert] = await conflictsOf(payout);
    const support = await createUser(db, { phoneNumber: uniquePhone("85"), roles: ["support_admin"] });
    await assert.rejects(closeAlert(payout, alert!.id, { actor: { actorType: "admin", actorId: support.id } }), /admin access is required/);
    await assert.rejects(closeAlert(payout, alert!.id, { actor: ownerOf(payout) }), /admin access is required/);
    await assert.rejects(closeAlert(payout, alert!.id, { note: " " }), /note is required/);
    await assert.rejects(closeAlert(payout, alert!.id, { decision: "leave" }), /cannot be decided here/);
    assert.equal((await conflictsOf(payout)).length, 1);
    assert.deepEqual(await closings(payout), []);
  });
});

// ---- The bank reports a loss of more than what is left ----

/** The reserves of a payment that are still open, and every journal of the database that does not balance. */
async function books(payout: Payout) {
  const unbalanced = await db.query(`SELECT t.id FROM financial_journal_transactions t LEFT JOIN financial_journal_entries e ON e.journal_transaction_id = t.id GROUP BY t.id, t.debit_total, t.credit_total
    HAVING COALESCE(SUM(e.amount) FILTER (WHERE e.direction = 'debit'), 0) <> COALESCE(SUM(e.amount) FILTER (WHERE e.direction = 'credit'), 0) OR t.debit_total <> t.credit_total`);
  return { reserves: await count("SELECT COUNT(*) AS count FROM settlement_reserve_lots WHERE payment_id = $1 AND status = 'active'", payout.paymentId), unbalanced: unbalanced.length };
}
const CLOSED_BOOKS = { reserves: 0, unbalanced: 0 };
const NOTHING_LEFT = { order: "refunded", ...STILL_HELD, held: 0, available: 0 };
const ledgerRows = (payout: Payout) => count("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE source_id = $1", payout.paymentId);
const answersOf = async (payout: Payout) => (await db.query<{ action: string; after_snapshot: string }>("SELECT action, after_snapshot FROM audit_logs WHERE entity_type = 'payment' AND entity_id = $1 AND action LIKE 'payment.adjustment_conflict_%'", [payout.paymentId]))
  .map((row) => [row.action.replace("payment.adjustment_conflict_", ""), JSON.parse(row.after_snapshot).left]);

for (const owner of ["merchant", "creator"] as const) for (const isOpened of [false, true]) test(`${owner}: a loss of more than what is left, ${isOpened ? "after" : "without"} an opened event`, async (t) => {
  const share = (amount: number) => owner === "merchant" ? amount : amount / 10;
  const free = (left: number) => ({ order: "completed", payout: "eligible", amount: share(left), held: 0, available: share(left) });
  /** Half is lost in one case. Another case then takes the whole amount, although only the other half is left. */
  const tooMuch = async () => {
    const payout = await executablePayout(owner);
    await loseHalf(payout);
    if (isOpened) await report(payout, "opened", FULL, "b");
    const event = adjustmentEvent(await getPayment(db, payout.paymentId), "lost", FULL, caseReference(payout, "b"));
    const send = async () => (await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome;
    assert.equal(await send(), "conflict");
    assert.equal((await stateOf(payout)).payout, "held");
    const [alert] = await conflictsOf(payout);
    const loss = (await lossOnPage(alert!.id))!;
    assert.deepEqual([loss.event.amount, loss.left, loss.isExtra], [FULL, LEFT, false]);
    if (owner === "merchant") assert.equal(loss.seller, LEFT);
    return { payout, alertId: alert!.id, send };
  };
  const again = async (payout: Payout, send: () => Promise<string>) => {
    const before = [await stateOf(payout), await ledgerRows(payout)];
    assert.equal(await send(), "duplicate");
    assert.deepEqual([await stateOf(payout), await ledgerRows(payout)], before);
    assert.deepEqual(await conflictsOf(payout), []);
  };
  await t.test("the bank took it: all that is left is counted once, and nothing is paid", async () => {
    const { payout, alertId, send } = await tooMuch();
    await closeAlert(payout, alertId, { decision: "count" });
    assert.equal((await getPayment(db, payout.paymentId)).status, "refunded");
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
    assert.equal(await owedBack(payout), 0);
    assert.deepEqual(await answersOf(payout), [["counted", LEFT]]);
    const counted = await db.query<{ amount: number; actor_id: string }>("SELECT amount, actor_id FROM payment_adjustment_evidence WHERE payment_id = $1 AND outcome = 'applied' AND provider_status = 'lost' ORDER BY created_at", [payout.paymentId]);
    assert.deepEqual(counted.map((row) => ({ ...row })), [{ amount: HALF, actor_id: "mock" }, { amount: LEFT, actor_id: payout.adminId }]);
    await assert.rejects(queue(payout));
    await again(payout, send);
    // Whatever the provider reports later, there is no money left to move.
    for (const [status, amount] of [["lost", HALF], ["won", FULL]] as const) {
      await report(payout, status, amount, "b");
      for (const later of await conflictsOf(payout)) {
        assert.equal((await lossOnPage(later.id))?.left ?? 0, 0);
        await assert.rejects(closeAlert(payout, later.id, { decision: "count" }), /There is nothing to count here/);
        await closeAlert(payout, later.id);
      }
      assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    }
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("the provider took nothing: the chargeback ends, and what is left is paid", async () => {
    const { payout, alertId, send } = await tooMuch();
    await closeAlert(payout, alertId);
    assert.deepEqual(await stateOf(payout), free(LEFT));
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
    assert.deepEqual(await answersOf(payout), [["closed", LEFT]]);
    assert.equal(await count("SELECT COUNT(*) AS count FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_status = 'won'", payout.paymentId), isOpened ? 1 : 0, "only an open chargeback can end");
    await again(payout, send);
    await queue(payout);
    await deliver(payout);
    assert.equal(payout.calls.length, 1);
    assert.equal((await stateOf(payout)).payout, "paid");
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("a new result after nothing was taken counts in the normal way", async () => {
    const { payout, alertId } = await tooMuch();
    await closeAlert(payout, alertId);
    assert.equal((await report(payout, "lost", 1_000_00, "b")).outcome, "applied");
    assert.deepEqual(await stateOf(payout), free(LEFT - 1_000_00));
    assert.equal((await report(payout, "lost", FULL, "b")).outcome, "conflict");
    assert.equal((await stateOf(payout)).payout, "held");
    const [alert] = await conflictsOf(payout);
    assert.equal((await lossOnPage(alert!.id))!.left, LEFT - 1_000_00);
    await closeAlert(payout, alert!.id, { decision: "count" });
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
});

test("the answer about a loss of more than what is left fits what else is going on", async (t) => {
  const answers = ["count", "close"] as const;
  /** The first chargeback of the payment opened for all of it, and its loss names more than that. */
  const first = async () => {
    const payout = await executablePayout();
    await chargeback(payout, "opened");
    await report(payout, "lost", FULL + 100_00);
    assert.equal((await stateOf(payout)).order, "disputed");
    return payout;
  };
  const isFree = async (payout: Payout, left = FULL) => assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: left, held: 0, available: left });
  const only = async (payout: Payout) => {
    const open = await conflictsOf(payout);
    assert.equal(open.length, 1);
    return open[0]!;
  };
  for (const decision of answers) {
    await t.test(`${decision}: the first chargeback of a payment`, async () => {
      const payout = await first();
      await closeAlert(payout, (await only(payout)).id, { decision });
      if (decision === "count") assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
      else await isFree(payout);
      assert.deepEqual(await books(payout), CLOSED_BOOKS);
    });
    await t.test(`${decision}: a second loss in a case that opened again, of the same amount as the first one`, async () => {
      const payout = await executablePayout();
      await loseHalf(payout);
      await report(payout, "opened", FULL);
      await report(payout, "lost", FULL);
      await closeAlert(payout, (await only(payout)).id, { decision });
      if (decision === "count") assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
      else await isFree(payout, LEFT);
      assert.equal(await alerts(payout, "provider_chargeback_ended_again"), 0, "staff just checked this");
      assert.deepEqual(await books(payout), CLOSED_BOOKS);
    });
    await t.test(`${decision}: the same amount again in a case that did not open again`, async () => {
      const payout = await executablePayout();
      await loseHalf(payout);
      await report(payout, "lost", FULL);
      await closeAlert(payout, (await only(payout)).id, { decision });
      if (decision === "count") assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
      else await isFree(payout, LEFT);
    });
    await t.test(`${decision}: a refund that waits`, async () => {
      const payout = await executablePayout();
      await loseHalf(payout);
      await report(payout, "opened", FULL, "b");
      const sent = new Array<number>();
      const provider = { ...mockPaymentProvider, createRefund: (request: { amount: number }) => { sent.push(request.amount); return { providerReference: `refund-${payout.id}`, status: "pending" as const, rawPayload: {} }; } };
      const refund = await queuePaymentRefund(db, { actor: admin(payout), paymentId: payout.paymentId, provider, reason: "The buyer gets the rest.", refundsEnabled: true });
      const send = async () => await deliverPaymentRefundCommand(db, refund.command, provider, true);
      await report(payout, "lost", FULL, "b");
      await assert.rejects(send(), /Waiting/);
      await closeAlert(payout, (await only(payout)).id, { decision });
      if (decision === "close") {
        await send();
        assert.deepEqual(sent, [LEFT]);
        assert.equal((await stateOf(payout)).payout, "held", "the refund holds it now");
        await processPaymentAdjustmentEvent(db, { provider: "mock", event: adjustmentEvent(await getPayment(db, payout.paymentId), "succeeded", LEFT, `refund-${payout.id}`) });
      } else {
        await assert.rejects(send(), /only NGN 0\.00 of the payment is left/);
        assert.deepEqual(sent, []);
      }
      assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
      assert.deepEqual(await books(payout), CLOSED_BOOKS);
    });
    await t.test(`${decision}: another chargeback stays open`, async () => {
      const payout = await executablePayout();
      await loseHalf(payout);
      await report(payout, "opened", FULL, "b");
      await report(payout, "opened", 1_000_00, "other");
      await report(payout, "lost", FULL, "b");
      await closeAlert(payout, (await only(payout)).id, { decision });
      const { order, payout: status, amount } = await stateOf(payout);
      assert.deepEqual({ order, payout: status, amount }, { order: decision === "count" ? "refunded" : "disputed", ...STILL_HELD });
      assert.deepEqual(await books(payout), { reserves: 1, unbalanced: 0 });
      await report(payout, "won", 1_000_00, "other");
      if (decision === "count") assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
      else await isFree(payout, LEFT);
      assert.equal((await books(payout)).unbalanced, 0);
    });
    await t.test(`${decision}: a payout that was already sent`, async () => {
      const payout = await executablePayout();
      await queue(payout);
      await deliver(payout);
      await report(payout, "lost", FULL + 100_00);
      await closeAlert(payout, (await only(payout)).id, { decision });
      assert.equal(await owedBack(payout), decision === "count" ? FULL : 0);
      assert.equal((await stateOf(payout)).payout, "paid");
      assert.deepEqual(await books(payout), CLOSED_BOOKS);
    });
    await t.test(`${decision}: an old page is refused, and the new amount is shown`, async () => {
      const payout = await executablePayout();
      await loseHalf(payout);
      await report(payout, "opened", FULL, "b");
      await report(payout, "lost", FULL, "b");
      const alert = await only(payout);
      await chargeback(payout, "lost", { caseId: "meanwhile", amount: 1_000_00 });
      const before = [await stateOf(payout), await ledgerRows(payout)];
      for (const left of [LEFT, undefined]) await assert.rejects(closeAlert(payout, alert.id, { decision, left }), /NGN 4000\.00 of this payment is left now\. Nothing was changed/);
      assert.deepEqual([await stateOf(payout), await ledgerRows(payout)], before);
      assert.deepEqual(await answersOf(payout), []);
      await closeAlert(payout, alert.id, { decision, left: LEFT - 1_000_00 });
      if (decision === "count") assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
      else await isFree(payout, LEFT - 1_000_00);
      assert.deepEqual(await books(payout), CLOSED_BOOKS);
    });
    await t.test(`${decision} wins when two people choose differently at once`, async () => {
      const payout = await first();
      const { id } = await only(payout);
      let second: Promise<unknown> | undefined;
      await closeAlert(payout, id, { decision, on: beforeExecute(other, /UPDATE financial_operations_alerts/, async () => {
        second = closeAlert(payout, id, { decision: decision === "count" ? "close" : "count", left: FULL });
        second.catch(() => undefined);
        assert.equal(await isWaitingForPayment(payout), true);
      }) });
      await assert.rejects(second!, /This alert is already closed\./);
      if (decision === "count") assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
      else await isFree(payout);
      assert.equal((await answersOf(payout)).length, 1);
      assert.deepEqual(await books(payout), CLOSED_BOOKS);
    });
    await t.test(`${decision}: a failure while it is written changes nothing`, async () => {
      const payout = await first();
      const before = [await stateOf(payout), await ledgerRows(payout)];
      await assert.rejects(closeAlert(payout, (await only(payout)).id, { decision, on: failOn(other, /UPDATE orders SET status/) }), /forced failure/);
      assert.deepEqual([await stateOf(payout), await ledgerRows(payout), (await answersOf(payout)).length], [...before, 0]);
      // The same when the answer is already on record, although the alert is still open.
      const alert = await only(payout);
      await db.execute(`INSERT INTO payment_adjustment_evidence SELECT (jsonb_populate_record(evidence, jsonb_build_object('id', $2::text, 'provider_event_id', provider_event_id || $3::text, 'note', 'test'))).*
        FROM payment_adjustment_evidence evidence WHERE payment_id = $1 AND outcome = 'conflict'`, [payout.paymentId, crypto.randomUUID(), decision === "count" ? ":rest-taken" : ":nothing-taken"]);
      await assert.rejects(closeAlert(payout, alert.id, { decision }), /could not record this answer/);
      await only(payout);
    });
    await t.test(`${decision}: a question about the same chargeback must be answered first`, async () => {
      const payout = await first();
      const alert = await only(payout);
      const question = crypto.randomUUID();
      await db.execute(`INSERT INTO financial_operations_alerts (id, alert_type, entity_type, entity_id, severity, message, details_json, status, created_at)
        VALUES ($1, 'payment_adjustment_held', 'payment', $2, 'critical', 'Which charge?', '{}', 'open', $3)`, [question, alert.entity_id, now()]);
      await assert.rejects(closeAlert(payout, alert.id, { decision }), /Answer that one first/);
      assert.equal((await stateOf(payout)).order, "disputed");
      assert.equal(await alerts(payout, "payment_adjustment_held"), 1);
      await db.execute("UPDATE financial_operations_alerts SET status = 'resolved' WHERE id = $1", [question]);
      await closeAlert(payout, (await only(payout)).id, { decision });
      assert.deepEqual(await books(payout), CLOSED_BOOKS);
    });
  }
  await t.test("two alerts about one chargeback: it ends when both are closed", async () => {
    const payout = await first();
    await report(payout, "lost", FULL + 200_00);
    const [one, two] = await conflictsOf(payout);
    await closeAlert(payout, one!.id);
    assert.deepEqual(await stateOf(payout), { order: "disputed", ...STILL_HELD, held: FULL, available: 0 });
    await closeAlert(payout, two!.id);
    await isFree(payout);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
});

test("other amounts that Neo could not count can only be closed", async (t) => {
  const kinds: Array<[string, (payout: Payout) => Promise<{ outcome: string }>]> = [
    ["a win after a loss that Neo counted", (payout) => report(payout, "won", FULL)],
    ["a loss in another currency", async (payout) => await processPaymentAdjustmentEvent(db, { provider: "mock", event: { ...adjustmentEvent(await getPayment(db, payout.paymentId), "lost", FULL, caseReference(payout, "usd")), currency: "USD" as "NGN" } })],
  ];
  for (const [name, happen] of kinds) await t.test(name, async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    assert.equal((await happen(payout)).outcome, "conflict");
    const [alert] = await conflictsOf(payout);
    assert.equal(await lossOnPage(alert!.id), undefined);
    const rows = await ledgerRows(payout);
    await assert.rejects(closeAlert(payout, alert!.id, { decision: "count" }), /There is nothing to count here/);
    await closeAlert(payout, alert!.id);
    assert.equal(await ledgerRows(payout), rows);
    assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
  });
});

/** The only link of a completed order is charged a second time. */
async function chargeAgain(payout: Payout): Promise<void> {
  await db.execute("UPDATE payments SET provider_transaction_id = 'tx-1' WHERE id = $1", [payout.paymentId]);
  const { providerReference } = await getPayment(db, payout.paymentId);
  await processPaymentWebhookEvent(db, { provider: "mock", event: { eventId: crypto.randomUUID(), providerReference, status: "confirmed", providerTransactionId: "tx-2", rawPayload: {} } });
}
const questionsOf = (payout: Payout) => db.query<{ id: string; message: string }>("SELECT id, message FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_held' AND status = 'open' AND split_part(entity_id, ':', 1) = $1", [payout.paymentId]);

for (const opened of ["never", "before the second charge", "after the second charge"] as const) test(`charged twice, then a loss of more than what is left; it opened ${opened}`, async (t) => {
  const free = (left: number, share = left) => ({ order: "completed", payout: "eligible", amount: share, held: 0, available: share });
  /** Half is lost before the second charge. Another case then takes the whole amount, and the provider does not say of which charge. */
  const tooMuch = async (owner: "merchant" | "creator" = "merchant", beforeLoss?: (payout: Payout) => Promise<unknown>) => {
    const payout = await executablePayout(owner);
    await loseHalf(payout);
    if (opened === "before the second charge") await report(payout, "opened", FULL, "b");
    await chargeAgain(payout);
    if (opened === "after the second charge") await report(payout, "opened", FULL, "b");
    await beforeLoss?.(payout);
    const event = adjustmentEvent(await getPayment(db, payout.paymentId), "lost", FULL, caseReference(payout, "b"));
    const send = async () => (await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome;
    assert.equal(await send(), "conflict");
    assert.equal((await stateOf(payout)).payout, "held");
    await assert.rejects(queue(payout));
    const questions = await questionsOf(payout);
    assert.equal(questions.length, 1);
    assert.match(questions[0]!.message, /This payment was charged twice/ );
    const { event: shown, left, isExtra } = (await lossOnPage(questions[0]!.id))!;
    assert.deepEqual([shown.amount, left, isExtra], [FULL, LEFT, false]);
    return { payout, id: questions[0]!.id, send };
  };
  const again = async (payout: Payout, send: () => Promise<string>) => {
    const before = [await stateOf(payout), await ledgerRows(payout)];
    assert.equal(await send(), "duplicate");
    assert.deepEqual([await stateOf(payout), await ledgerRows(payout), (await questionsOf(payout)).length], [...before, 0]);
  };
  const choices = async (payout: Payout) => (await db.query<{ after_snapshot: string }>("SELECT after_snapshot FROM audit_logs WHERE entity_id = $1 AND action = 'payment.charged_twice_decided'", [payout.paymentId]))
    .map((row) => JSON.parse(row.after_snapshot)).map(({ decision, left }) => [decision, left]);
  for (const owner of ["merchant", "creator"] as const) await t.test(`${owner}: the bank took it, so what is left is counted once and nothing is paid`, async () => {
    const { payout, id, send } = await tooMuch(owner);
    await closeAlert(payout, id, { decision: "count" });
    assert.equal((await getPayment(db, payout.paymentId)).status, "refunded");
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
    assert.deepEqual(await conflictsOf(payout), []);
    assert.deepEqual(await choices(payout), [["count", LEFT]]);
    assert.deepEqual((await db.query<{ amount: number }>("SELECT amount FROM payment_adjustment_evidence WHERE payment_id = $1 AND outcome = 'applied' AND provider_status = 'lost' ORDER BY created_at", [payout.paymentId])).map((row) => row.amount), [HALF, LEFT]);
    await assert.rejects(queue(payout));
    await again(payout, send);
    // Whatever the provider reports later, there is no money left to move.
    for (const [status, amount] of [["lost", 1_000_00], ["won", FULL]] as const) {
      await report(payout, status, amount, "b");
      assert.deepEqual(await questionsOf(payout), []);
      for (const later of await conflictsOf(payout)) await closeAlert(payout, later.id);
      assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    }
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("it is about the second charge, and a later loss of the order's own charge still counts", async () => {
    const { payout, id, send } = await tooMuch();
    await closeAlert(payout, id, { decision: "leave" });
    assert.deepEqual(await stateOf(payout), free(LEFT));
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
    await again(payout, send);
    const own = { ...adjustmentEvent(await getPayment(db, payout.paymentId), "lost", FULL, caseReference(payout, "b")), providerTransactionId: "tx-1" };
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event: own })).outcome, "conflict");
    await closeAlert(payout, (await questionsOf(payout))[0]!.id, { decision: "count" });
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  for (const decision of ["count", "leave"] as const) await t.test(`${decision}: a refund that waits`, async () => {
    const sent = new Array<number>();
    let send = async (): Promise<unknown> => undefined;
    const { payout, id } = await tooMuch("merchant", async (ready) => {
      const provider = { ...mockPaymentProvider, createRefund: (request: { amount: number }) => { sent.push(request.amount); return { providerReference: `refund-${ready.id}`, status: "pending" as const, rawPayload: {} }; } };
      const refund = await queuePaymentRefund(db, { actor: admin(ready), paymentId: ready.paymentId, provider, reason: "The buyer gets the rest.", refundsEnabled: true });
      send = async () => await deliverPaymentRefundCommand(db, refund.command, provider, true);
    });
    await assert.rejects(send(), /Waiting/);
    await closeAlert(payout, id, { decision });
    if (decision === "leave") await send();
    else await assert.rejects(send(), /only NGN 0\.00 of the payment is left/);
    assert.deepEqual(sent, decision === "leave" ? [LEFT] : []);
    if (decision === "count") assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.equal((await stateOf(payout)).payout, "held");
    assert.equal((await books(payout)).unbalanced, 0);
  });
  await t.test("an old page is refused, and the new amount is shown", async () => {
    for (const taken of [1_000_00, LEFT]) {
      const { payout, id } = await tooMuch();
      const meanwhile = { ...adjustmentEvent(await getPayment(db, payout.paymentId), "lost", taken, caseReference(payout, "meanwhile")), providerTransactionId: "tx-1" };
      assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event: meanwhile })).outcome, "applied");
      const before = [await stateOf(payout), await ledgerRows(payout)], left = LEFT - taken;
      for (const old of [LEFT, undefined]) await assert.rejects(closeAlert(payout, id, { decision: "count", left: old }), new RegExp(`NGN ${left / 100}\\.00 of this payment is left now\\. Nothing was changed`));
      assert.deepEqual([await stateOf(payout), await ledgerRows(payout), (await questionsOf(payout)).length], [...before, 1]);
      await closeAlert(payout, id, { decision: "count" });
      // When nothing is left there is nothing to count, so the loss gets its own alert instead of the advice to choose "Leave".
      const open = await conflictsOf(payout);
      assert.equal(open.length, left ? 0 : 1);
      for (const alert of open) await closeAlert(payout, alert.id);
      const { order, ...rest } = await stateOf(payout);
      assert.deepEqual({ order, ...rest }, NOTHING_LEFT);
      assert.equal((await books(payout)).unbalanced, 0);
    }
  });
  for (const decision of ["count", "leave"] as const) await t.test(`${decision} wins when two people choose differently at once`, async () => {
    const { payout, id } = await tooMuch();
    let second: Promise<unknown> | undefined;
    await closeAlert(payout, id, { decision, on: beforeExecute(other, /UPDATE financial_operations_alerts/, async () => {
      second = closeAlert(payout, id, { decision: decision === "count" ? "leave" : "count", left: LEFT });
      second.catch(() => undefined);
      assert.equal(await isWaitingForPayment(payout), true);
    }) });
    await assert.rejects(second!, /This alert is already closed\./);
    assert.deepEqual(await stateOf(payout), decision === "count" ? NOTHING_LEFT : free(LEFT));
    assert.equal((await choices(payout)).length, 1);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("a failure while it is written changes nothing", async () => {
    const { payout, id } = await tooMuch();
    const before = [await stateOf(payout), await ledgerRows(payout)];
    await assert.rejects(closeAlert(payout, id, { decision: "count", on: failOn(other, /UPDATE orders SET status/) }), /forced failure/);
    assert.deepEqual([await stateOf(payout), await ledgerRows(payout), (await questionsOf(payout)).length, await choices(payout)], [...before, 1, []]);
  });
  await t.test("the chargeback opened again and was won before the answer: the loss counts, and staff hear of the rest", async () => {
    const { payout, id } = await tooMuch();
    await report(payout, "opened", FULL, "b");
    await report(payout, "won", FULL, "b");
    assert.equal((await lossOnPage(id))!.left, LEFT);
    await closeAlert(payout, id, { decision: "count" });
    const later = await conflictsOf(payout);
    assert.ok(later.length > 0);
    for (const alert of later) await closeAlert(payout, alert.id);
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
});

test("charged twice: which loss in a question is more than what is left", async (t) => {
  const only = async (payout: Payout) => {
    const open = await questionsOf(payout);
    assert.equal(open.length, 1);
    return open[0]!.id;
  };
  await t.test("the first loss fits and the second does not: the first counts, and the second gets its own alert with the choice", async () => {
    const payout = await executablePayout();
    await chargeAgain(payout);
    await report(payout, "lost", HALF, "b");
    await report(payout, "opened", FULL, "b");
    await report(payout, "lost", FULL, "b");
    assert.equal(await lossOnPage(await only(payout)), undefined);
    await closeAlert(payout, await only(payout), { decision: "count" });
    assert.deepEqual([(await stateOf(payout)).payout, (await getPayment(db, payout.paymentId)).status], ["held", "partially_refunded"]);
    const [alert] = await conflictsOf(payout);
    await closeAlert(payout, alert!.id, { decision: "count" });
    assert.deepEqual(await answersOf(payout), [["counted", LEFT]]);
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("a loss that fits exactly is counted in the normal way", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    await chargeAgain(payout);
    await report(payout, "lost", LEFT, "b");
    assert.equal(await lossOnPage(await only(payout)), undefined);
    await closeAlert(payout, await only(payout), { decision: "count" });
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
  });
  await t.test("the case lost as much as what is left before, and did not open again", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    await chargeAgain(payout);
    await report(payout, "lost", FULL);
    await closeAlert(payout, await only(payout), { decision: "count" });
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  for (const isReopened of [false, true]) await t.test(`the same loss again, ${isReopened ? "after it opened again: what is left is counted" : "without opening again: it counts once"}`, async () => {
    const payout = await executablePayout();
    await report(payout, "opened", 7_000_00);
    await report(payout, "lost", 7_000_00);
    await chargeAgain(payout);
    if (isReopened) await report(payout, "opened", 7_000_00);
    await report(payout, "lost", 7_000_00);
    const id = await only(payout);
    assert.equal((await lossOnPage(id))?.left, isReopened ? 3_000_00 : undefined);
    await closeAlert(payout, id, { decision: "count" });
    assert.deepEqual(await stateOf(payout), isReopened ? NOTHING_LEFT : { order: "completed", payout: "eligible", amount: 3_000_00, held: 0, available: 3_000_00 });
    assert.equal(await alerts(payout, "provider_chargeback_loss_repeated"), isReopened ? 0 : 1);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("a question that is older than the loss", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    await chargeAgain(payout);
    await report(payout, "opened", FULL, "b");
    await report(payout, "lost", FULL, "b");
    // The question about the opening is the open one, and not the later one about the loss.
    await db.execute("UPDATE financial_operations_alerts SET status = CASE status WHEN 'open' THEN 'resolved' ELSE 'open' END WHERE alert_type = 'payment_adjustment_held' AND split_part(entity_id, ':', 1) = $1", [payout.paymentId]);
    assert.equal((await lossOnPage(await only(payout)))!.left, LEFT);
    await closeAlert(payout, await only(payout), { decision: "count" });
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
  });
});

// ---- A refund from outside Neo of more than what is left, and "The provider took nothing more" ----

const freeWith = (left: number, share = left) => ({ order: "completed", payout: "eligible", amount: share, held: 0, available: share });
/** The only open alert of these kinds. */
async function onlyAlert(payout: Payout, isQuestion: boolean): Promise<{ id: string; message: string }> {
  const [open, others] = isQuestion ? [await questionsOf(payout), await conflictsOf(payout)] : [await conflictsOf(payout), await questionsOf(payout)];
  assert.deepEqual([open.length, others.length], [1, 0]);
  return open[0]!;
}

for (const isTwice of [false, true]) test(`a refund from outside Neo of more than what is left, ${isTwice ? "on a link charged twice" : "on a link charged once"}`, async (t) => {
  /** Half is lost to a chargeback. Then the provider reports a refund of the whole amount that Neo did not send. */
  const tooMuch = async (owner: "merchant" | "creator" = "merchant", beforeRefund?: (payout: Payout) => Promise<unknown>) => {
    const payout = await executablePayout(owner);
    await loseHalf(payout);
    if (isTwice) await chargeAgain(payout);
    await beforeRefund?.(payout);
    const event = adjustmentEvent(await getPayment(db, payout.paymentId), "succeeded", FULL, caseReference(payout, "dashboard"));
    const send = async () => (await processPaymentAdjustmentEvent(db, { provider: "mock", event })).outcome;
    assert.equal(await send(), "conflict");
    assert.equal((await stateOf(payout)).payout, "held");
    const { id } = await onlyAlert(payout, isTwice), facts = (await factsOnPage(id))!;
    assert.deepEqual([facts.event.amount, facts.left, facts.isTooMuch, facts.isQuestion], [FULL, LEFT, true, isTwice]);
    return { payout, id, send };
  };
  const again = async (payout: Payout, send: () => Promise<string>) => {
    const before = [await stateOf(payout), await ledgerRows(payout)];
    assert.equal(await send(), "duplicate");
    assert.deepEqual([await stateOf(payout), await ledgerRows(payout), (await questionsOf(payout)).length, (await conflictsOf(payout)).length], [...before, 0, 0]);
  };
  for (const owner of ["merchant", "creator"] as const) await t.test(`${owner}: the buyer got it, so what is left is counted once and nothing is paid`, async () => {
    const { payout, id, send } = await tooMuch(owner);
    await closeAlert(payout, id, { decision: "count" });
    assert.equal((await getPayment(db, payout.paymentId)).status, "refunded");
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
    assert.equal(await owedBack(payout), 0);
    assert.deepEqual((await db.query<{ adjustment_type: string; amount: number }>("SELECT adjustment_type, amount FROM payment_adjustment_evidence WHERE payment_id = $1 AND outcome = 'applied' AND provider_status IN ('lost', 'succeeded') ORDER BY created_at", [payout.paymentId])).map((row) => [row.adjustment_type, row.amount]), [["chargeback", HALF], ["refund", LEFT]]);
    await assert.rejects(queue(payout));
    await again(payout, send);
    for (const [status, caseId] of [["succeeded", "dashboard"], ["lost", "later"], ["won", "case"]] as const) {
      await report(payout, status, 1_000_00, caseId);
      for (const later of await questionsOf(payout)) await closeAlert(payout, later.id, { decision: "close" });
      for (const later of await conflictsOf(payout)) await closeAlert(payout, later.id, { left: (await factsOnPage(later.id))?.left });
      assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    }
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("the provider took nothing more: what is left is paid, and a later refund is not lost", async () => {
    const { payout, id, send } = await tooMuch();
    await closeAlert(payout, id, { decision: "close" });
    assert.deepEqual(await stateOf(payout), freeWith(LEFT));
    await again(payout, send);
    await queue(payout);
    await deliver(payout);
    assert.equal(payout.calls.length, 1);
    const later = adjustmentEvent(await getPayment(db, payout.paymentId), "succeeded", 1_000_00, caseReference(payout, "dashboard"));
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event: later })).outcome, isTwice ? "conflict" : "applied");
    if (isTwice) await closeAlert(payout, (await onlyAlert(payout, true)).id, { decision: "count" });
    assert.equal(await owedBack(payout), 1_000_00);
    assert.equal((await books(payout)).unbalanced, 0);
  });
  for (const decision of ["count", "close"] as const) await t.test(`${decision}: a refund by Neo that waits`, async () => {
    const sent = new Array<number>();
    let send = async (): Promise<unknown> => undefined;
    const { payout, id } = await tooMuch("merchant", async (ready) => {
      await executablePayout(); // Its money keeps Neo's own cash above the refund.
      const provider = { ...mockPaymentProvider, createRefund: (request: { amount: number }) => { sent.push(request.amount); return { providerReference: `refund-${ready.id}`, status: "pending" as const, rawPayload: {} }; } };
      const refund = await queuePaymentRefund(db, { actor: admin(ready), paymentId: ready.paymentId, provider, reason: "The buyer gets the rest.", refundsEnabled: true });
      send = async () => await deliverPaymentRefundCommand(db, refund.command, provider, true);
    });
    await assert.rejects(send(), /Waiting/);
    await closeAlert(payout, id, { decision });
    if (decision === "close") await send();
    else await assert.rejects(send(), /only NGN 0\.00 of the payment is left/);
    assert.deepEqual(sent, decision === "close" ? [LEFT] : []);
    assert.equal((await stateOf(payout)).payout, "held");
    assert.equal((await books(payout)).unbalanced, 0);
  });
  await t.test("a refund by Neo that is at the provider must be polled before anything is counted", async () => {
    const { payout, id } = await tooMuch();
    await db.execute(`INSERT INTO payment_adjustment_attempts (id, payment_id, order_id, adjustment_type, status, provider, idempotency_key, amount, currency, owner_allocation_json, reason, requested_by_type, requested_by_id, created_at, updated_at)
      VALUES ($1::text, $2, $3, 'refund', 'reconciling', 'mock', $1::text, 100, 'NGN', '{"merchant":100,"creator":0,"courier":0,"neo":0}', 'Test', 'admin', $4, $5, $5)`, [crypto.randomUUID(), payout.paymentId, payout.orderId, payout.adminId, now()]);
    const before = await ledgerRows(payout);
    await assert.rejects(closeAlert(payout, id, { decision: "count" }), /Poll it first/);
    assert.equal((await onlyAlert(payout, isTwice)).id, id);
    assert.equal(await ledgerRows(payout), before);
  });
  await t.test("an old page is refused, and the new amount is shown", async () => {
    const { payout, id } = await tooMuch();
    const own = { ...adjustmentEvent(await getPayment(db, payout.paymentId), "lost", 1_000_00, caseReference(payout, "meanwhile")), providerTransactionId: "tx-1" };
    assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event: own })).outcome, "applied");
    const before = [await stateOf(payout), await ledgerRows(payout)];
    for (const decision of ["count", "close"] as const) for (const left of [LEFT, undefined]) await assert.rejects(closeAlert(payout, id, { decision, left }), /NGN 4000\.00 of this payment is left now\. Nothing was changed/);
    assert.deepEqual([await stateOf(payout), await ledgerRows(payout)], before);
    await closeAlert(payout, id, { decision: "count" });
    assert.deepEqual(await stateOf(payout), NOTHING_LEFT);
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  for (const decision of ["count", "close"] as const) await t.test(`${decision} wins when two people choose differently at once`, async () => {
    const { payout, id } = await tooMuch();
    let second: Promise<unknown> | undefined;
    await closeAlert(payout, id, { decision, on: beforeExecute(other, /UPDATE financial_operations_alerts/, async () => {
      second = closeAlert(payout, id, { decision: decision === "count" ? "close" : "count", left: LEFT });
      second.catch(() => undefined);
      assert.equal(await isWaitingForPayment(payout), true);
    }) });
    await assert.rejects(second!, /This alert is already closed\./);
    assert.deepEqual(await stateOf(payout), decision === "count" ? NOTHING_LEFT : freeWith(LEFT));
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
});

test("a refund from outside Neo while Neo's own is only queued can be counted, also when it fits", async () => {
  for (const [amount, left] of [[1_000_00, LEFT - 1_000_00], [FULL, 0]] as const) {
    const payout = await executablePayout();
    await loseHalf(payout);
    await queuePaymentRefund(db, { actor: admin(payout), paymentId: payout.paymentId, provider: mockPaymentProvider, reason: "The buyer gets the rest.", refundsEnabled: true });
    assert.equal((await report(payout, "succeeded", amount)).outcome, "conflict");
    const { id } = await onlyAlert(payout, false);
    assert.equal((await factsOnPage(id))!.isTooMuch, amount === FULL);
    await closeAlert(payout, id, { decision: "count" });
    const { held, available, payout: status } = await stateOf(payout);
    assert.deepEqual([held + available, status], [left, "held"]);
    assert.equal((await books(payout)).unbalanced, 0);
  }
});

test("an amount of Neo's own refund that does not fit can only be closed", async () => {
  const payout = await executablePayout();
  await loseHalf(payout);
  assert.equal((await report(payout, "succeeded", FULL)).outcome, "conflict");
  const { id } = await onlyAlert(payout, false), attempt = crypto.randomUUID();
  await db.execute(`INSERT INTO payment_adjustment_attempts (id, payment_id, order_id, adjustment_type, status, provider, idempotency_key, amount, currency, owner_allocation_json, reason, requested_by_type, requested_by_id, started_at, created_at, updated_at)
    VALUES ($1::text, $2, $3, 'refund', 'failed', 'mock', $1::text, 100, 'NGN', '{"merchant":100,"creator":0,"courier":0,"neo":0}', 'Test', 'admin', $4, $5, $5, $5)`, [attempt, payout.paymentId, payout.orderId, payout.adminId, now()]);
  // Evidence cannot be changed, so the same news is written again as news about Neo's own refund.
  await db.execute(`INSERT INTO payment_adjustment_evidence SELECT (jsonb_populate_record(evidence, jsonb_build_object('id', $2::text, 'provider_event_id', 'own-' || provider_event_id, 'payment_adjustment_attempt_id', $3::text))).*
    FROM payment_adjustment_evidence evidence WHERE payment_id = $1 AND outcome = 'conflict'`, [payout.paymentId, crypto.randomUUID(), attempt]);
  await db.execute("UPDATE financial_operations_alerts SET entity_id = replace(entity_id, ':', ':own-') WHERE id = $1", [id]);
  assert.equal(await factsOnPage(id), undefined);
  await assert.rejects(closeAlert(payout, id, { decision: "count" }), /There is nothing to count here/);
});

test("charged twice: the provider took nothing more", async (t) => {
  type Step = "second charge" | "opened" | "lost" | "too much" | "refund" | "won";
  /** The case "b" goes through these steps, and then staff have one question. */
  const after = async (steps: readonly Step[], payout?: Payout) => {
    const ready = payout ?? await executablePayout();
    for (const step of steps) {
      if (step === "second charge") await chargeAgain(ready);
      else if (step === "refund") await processPaymentAdjustmentEvent(db, { provider: "mock", event: adjustmentEvent(await getPayment(db, ready.paymentId), "succeeded", HALF, caseReference(ready, "b")) });
      else await report(ready, step === "too much" ? "lost" : step, step === "too much" ? FULL + 100_00 : HALF, "b");
    }
    return ready;
  };
  for (const steps of [
    ["opened", "second charge"], ["opened", "second charge", "lost"], ["opened", "second charge", "too much"],
    ["second charge", "opened"], ["second charge", "lost"], ["second charge", "opened", "lost"], ["second charge", "too much"], ["second charge", "refund"], ["second charge", "lost", "opened"],
  ] as const) await t.test(`${steps.join(", ")}: nothing is counted, the payout goes on, and only later news counts`, async () => {
    const payout = await after(steps), { id } = await onlyAlert(payout, true), rows = await count("SELECT COUNT(*) AS count FROM payment_adjustment_evidence WHERE payment_id = $1 AND outcome = 'applied' AND provider_status IN ('lost', 'succeeded')", payout.paymentId);
    assert.equal((await stateOf(payout)).payout, "held");
    await closeAlert(payout, id, { decision: "close" });
    assert.deepEqual(await stateOf(payout), freeWith(FULL));
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
    assert.equal(rows, 0);
    assert.deepEqual([(await questionsOf(payout)).length, (await conflictsOf(payout)).length], [0, 0]);
    // The provider confirms it, and nobody is asked again.
    if (!steps.includes("refund" as never)) {
      await report(payout, "won", HALF, "b");
      assert.deepEqual([(await questionsOf(payout)).length, (await conflictsOf(payout)).length], [0, 0]);
      assert.deepEqual(await stateOf(payout), freeWith(FULL));
    }
    // It opens again without a result yet, so staff are asked about the opening, and what they answered before stays answered.
    if (steps.at(-1) === "lost" && steps.includes("opened" as never)) {
      await report(payout, "opened", HALF, "b");
      await closeAlert(payout, (await onlyAlert(payout, true)).id, { decision: "count" });
      assert.equal((await getPayment(db, payout.paymentId)).status, "confirmed", "the old loss is not counted");
      assert.equal((await stateOf(payout)).payout, "held");
    }
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: { ...adjustmentEvent(await getPayment(db, payout.paymentId), steps.includes("refund" as never) ? "succeeded" : "lost", 1_000_00, caseReference(payout, "b")) } });
    for (const question of await questionsOf(payout)) await closeAlert(payout, question.id, { decision: "count" });
    const { held, available } = await stateOf(payout);
    assert.equal(held + available, FULL - 1_000_00, "only the new amount counts");
    assert.equal((await books(payout)).unbalanced, 0);
  });
  await t.test("another chargeback stays open", async () => {
    const payout = await executablePayout();
    await report(payout, "opened", 1_000_00, "other");
    await chargeAgain(payout);
    for (const question of await questionsOf(payout)) await closeAlert(payout, question.id, { decision: "count" });
    await after(["lost"], payout);
    await closeAlert(payout, (await onlyAlert(payout, true)).id, { decision: "close" });
    const { order, payout: status } = await stateOf(payout);
    assert.deepEqual([order, status, (await books(payout)).reserves], ["disputed", "held", 1]);
    await report(payout, "won", 1_000_00, "other");
    assert.deepEqual(await stateOf(payout), freeWith(FULL));
  });
  await t.test("another chargeback ended while the question kept the order disputed", async () => {
    const payout = await executablePayout();
    await loseHalf(payout);
    await report(payout, "opened", 1_000_00, "other");
    await chargeAgain(payout);
    for (const question of await questionsOf(payout)) await closeAlert(payout, question.id, { decision: "count" });
    await report(payout, "lost", 1_000_00, "b");
    await report(payout, "won", 1_000_00, "other");
    assert.equal((await stateOf(payout)).order, "disputed");
    await closeAlert(payout, (await onlyAlert(payout, true)).id, { decision: "close" });
    assert.deepEqual(await stateOf(payout), freeWith(LEFT));
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("an alert about an amount of the same chargeback is open: the chargeback ends when both are answered", async () => {
    const payout = await after(["opened", "too much", "second charge", "lost"]);
    const [question] = await questionsOf(payout), [alert] = await conflictsOf(payout);
    await assert.rejects(closeAlert(payout, alert!.id), /Answer that one first/);
    await closeAlert(payout, question!.id, { decision: "close" });
    assert.deepEqual([(await stateOf(payout)).order, (await books(payout)).reserves], ["disputed", 1]);
    await closeAlert(payout, alert!.id);
    assert.deepEqual(await stateOf(payout), freeWith(FULL));
    assert.deepEqual(await books(payout), CLOSED_BOOKS);
  });
  await t.test("staff chose a charge before: they are asked again, because this answer says nothing about the charge", async () => {
    for (const [first, transaction] of [["leave", "tx-1"], ["count", "tx-2"]] as const) {
      const payout = await after(["second charge", "opened"]);
      await closeAlert(payout, (await onlyAlert(payout, true)).id, { decision: first });
      const named = { ...adjustmentEvent(await getPayment(db, payout.paymentId), "lost", HALF, caseReference(payout, "b")), providerTransactionId: transaction };
      assert.equal((await processPaymentAdjustmentEvent(db, { provider: "mock", event: named })).outcome, "conflict");
      await closeAlert(payout, (await onlyAlert(payout, true)).id, { decision: "close" });
      assert.deepEqual(await stateOf(payout), freeWith(FULL));
      assert.equal((await report(payout, "lost", 1_000_00, "b")).outcome, "conflict");
      await onlyAlert(payout, true);
    }
  });
  await t.test("a failure while it is written changes nothing, and two people cannot both answer", async () => {
    const payout = await after(["opened", "second charge", "lost"]), { id } = await onlyAlert(payout, true);
    const before = [await stateOf(payout), await ledgerRows(payout)];
    await assert.rejects(closeAlert(payout, id, { decision: "close", on: failOn(other, /UPDATE orders SET status/) }), /forced failure/);
    assert.deepEqual([await stateOf(payout), await ledgerRows(payout), (await onlyAlert(payout, true)).id], [...before, id]);
    let second: Promise<unknown> | undefined;
    await closeAlert(payout, id, { decision: "close", on: beforeExecute(other, /UPDATE financial_operations_alerts/, async () => {
      second = closeAlert(payout, id, { decision: "count" });
      second.catch(() => undefined);
      assert.equal(await isWaitingForPayment(payout), true);
    }) });
    await assert.rejects(second!, /This alert is already closed\./);
    assert.deepEqual(await stateOf(payout), freeWith(FULL));
  });
  await t.test("the page showed another amount as left: every button is refused, also for a loss that fits", async () => {
    const payout = await after(["second charge", "lost"]), { id } = await onlyAlert(payout, true);
    const own = { ...adjustmentEvent(await getPayment(db, payout.paymentId), "lost", 1_000_00, caseReference(payout, "meanwhile")), providerTransactionId: "tx-1" };
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: own });
    for (const decision of ["count", "close", "leave"] as const) await assert.rejects(closeAlert(payout, id, { decision, left: FULL }), /NGN 9000\.00 of this payment is left now/);
    await onlyAlert(payout, true);
  });
});

test("staff are warned when Neo already counted the same amount", async () => {
  const today = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Lagos" });
  const SEVEN = 7_000_00, warning = (payout: Payout, what: string, caseId?: string) => `Neo already counted a ${what} of NGN 7000.00 on this payment on ${today}, ${caseId ? `in case ${caseReference(payout, caseId)}` : "in the same case"}. Check that this is not the same one.`;
  for (const isTwice of [false, true]) for (const [status, caseId] of [["lost", "b"], ["succeeded", undefined]] as const) {
    const payout = await executablePayout();
    await report(payout, "lost", SEVEN, "a");
    if (isTwice) await chargeAgain(payout);
    await report(payout, status, SEVEN, caseId);
    const { id, message } = await onlyAlert(payout, isTwice), text = warning(payout, "loss", "a");
    assert.ok(message.includes(text), message);
    assert.equal((await factsOnPage(id))!.sameAmount, text);
    await closeAlert(payout, id, { decision: "close" });
    assert.deepEqual(await stateOf(payout), freeWith(FULL - SEVEN), "it was the same one, so it counts once");
  }
  // The same case again, a refund that was counted, and another amount.
  const same = await executablePayout();
  await report(same, "lost", SEVEN, "a");
  await chargeAgain(same);
  await report(same, "lost", SEVEN, "a");
  const { id, message } = await onlyAlert(same, true);
  assert.ok(message.includes(warning(same, "loss")), message);
  assert.deepEqual([(await factsOnPage(id))!.isRepeated, (await factsOnPage(id))!.isTooMuch], [true, false]);
  const refunded = await executablePayout();
  await report(refunded, "succeeded", SEVEN);
  await report(refunded, "lost", SEVEN, "b");
  assert.ok((await onlyAlert(refunded, false)).message.includes(warning(refunded, "refund", "refund")));
  // Another case is the one to check, also when the same case is the newer one.
  const both = await executablePayout();
  for (const caseId of ["z", "a"]) await report(both, "lost", 2_000_00, caseId);
  await chargeAgain(both);
  await report(both, "lost", 2_000_00, "a");
  assert.match((await onlyAlert(both, true)).message, new RegExp(`in case ${caseReference(both, "z")}\\.`));
  const other = await executablePayout();
  await report(other, "lost", SEVEN, "a");
  await report(other, "lost", SEVEN + 1, "b");
  const { id: otherId, message: otherMessage } = await onlyAlert(other, false);
  assert.doesNotMatch(otherMessage, /already counted/);
  assert.equal((await factsOnPage(otherId))!.sameAmount, undefined);
  // It was counted after the alert was written, so only the page can say it.
  const later = await executablePayout();
  await chargeAgain(later);
  await report(later, "lost", SEVEN, "b");
  await processPaymentAdjustmentEvent(db, { provider: "mock", event: { ...adjustmentEvent(await getPayment(db, later.paymentId), "lost", SEVEN, caseReference(later, "a")), providerTransactionId: "tx-1" } });
  const question = await onlyAlert(later, true);
  assert.doesNotMatch(question.message, /already counted/);
  assert.equal((await factsOnPage(question.id))!.sameAmount, warning(later, "loss", "a"));
});

test("a payout waits until staff say which charge a chargeback is about, and goes on after the answer", async (t) => {
  const asked = async (payout: Payout) => {
    await chargeAgain(payout);
    await report(payout, "opened", FULL);
    assert.equal(await alerts(payout, "payment_adjustment_held"), 1);
    assert.equal((await getOrder(db, payout.orderId)).status, "completed");
  };
  const answer = async (payout: Payout, decision: "count" | "leave") => {
    const question = await db.queryOne<{ id: string }>("SELECT id FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_held' AND status = 'open' AND entity_id LIKE $1 || ':%'", [payout.paymentId]);
    await decideChargedTwice(db, { actor: admin(payout), alertId: question!.id, decision, note: "Checked with the provider." });
  };
  const isSentOnce = async (payout: Payout, attempts: string[], commands: string[]) =>
    await assertMoney(payout, { payout: "paid", attempts, commands, sent: 1, order: "completed", recovery: 0 });
  await t.test("before the seller asks for it", async () => {
    const payout = await executablePayout();
    await asked(payout);
    await assert.rejects(queue(payout), /current status is held/);
    const another = await executablePayout();
    await queue(another);
    await deliver(another);
    await isSentOnce(another, ["paid"], ["completed"]);
    await answer(payout, "leave");
    assert.equal(await readStatus(payout), "eligible");
    await queue(payout);
    await deliver(payout);
    await isSentOnce(payout, ["paid"], ["completed"]);
  });
  await t.test("after it was queued", async () => {
    const payout = await executablePayout();
    await queue(payout);
    await asked(payout);
    await deliver(payout);
    assert.deepEqual(payout.calls, []);
    assert.equal(await readStatus(payout), "held");
    await answer(payout, "leave");
    assert.equal(await readStatus(payout), "eligible", "it goes on without staff");
    await queue(payout);
    await deliver(payout);
    assert.equal(payout.calls.length, 1);
  });
  await t.test("the chargeback ends and opens again before staff answer", async () => {
    for (const [first, choice] of [["won", "leave"], ["won", "count"], ["lost", "leave"], ["lost", "count"]] as const) {
      const payout = await executablePayout(), left = first === "lost" && choice === "count" ? LEFT : FULL;
      await asked(payout);
      await report(payout, first, HALF);
      await report(payout, "opened", HALF);
      await assert.rejects(queue(payout), /current status is held/, `${first}, before the answer`);
      await answer(payout, choice);
      if (choice === "count") {
        await assert.rejects(queue(payout), /current status is held/, `${first}, while the chargeback is open`);
        await report(payout, "won", HALF);
      }
      assert.equal(await readStatus(payout), "eligible");
      await queue(payout);
      await deliver(payout);
      assert.deepEqual((await payoutTransferAttemptsForPayout(db, payout.id)).map((attempt) => [attempt.status, attempt.amount]), [["paid", left]], `${first}, ${choice}`);
    }
  });
  await t.test("the seller's page shows the payout as held and says why", async () => {
    const payout = await executablePayout();
    await asked(payout);
    // Rows from before this rule can still say eligible.
    await db.execute("UPDATE payouts SET status = 'eligible', amount = $1, reason = 'The return window is closed; payout is ready for review.' WHERE id = $2", [FULL, payout.id]);
    assert.equal(await readStatus(payout), "held");
    await db.execute("UPDATE payouts SET status = 'held', amount = 0, reason = 'Staff must say which charge a refund or chargeback is about.' WHERE id = $1", [payout.id]);
    const { status, amount, reason } = await getPayout(db, payout.id);
    assert.deepEqual([status, amount], ["held", 0]);
    assert.equal(reason, "Staff must say which charge a refund or chargeback is about.");
    // WhatsApp reads this and must not say that the money is available.
    const waitingReason = "Neo is checking a refund or chargeback on one of your payments. That payout can be sent after that.";
    const { heldBalance, availableBalance, ...said } = await merchantPayoutReadSnapshot(db, payout.ownerId);
    assert.deepEqual([heldBalance, availableBalance, said.waitingReason], [FULL, 0, waitingReason]);
    assert.equal(await readStatus(payout), "held");
    assert.equal((await getPayout(db, payout.id)).reason, "Neo is checking a refund or chargeback on this payment. The payout can be sent after that.");
    await answer(payout, "leave");
    const { waitingReason: none, ...after } = await merchantPayoutReadSnapshot(db, payout.ownerId);
    assert.deepEqual([after.heldBalance, after.availableBalance, none], [0, FULL, undefined]);
  });
  await t.test("a creator's payout waits in the same way", async () => {
    const payout = await executablePayout("creator");
    await asked(payout);
    assert.equal(await readStatus(payout), "held");
    assert.equal((await getPayout(db, payout.id)).reason, "Neo is checking a refund or chargeback on this payment. The payout can be sent after that.");
    await answer(payout, "leave");
    assert.equal(await readStatus(payout), "eligible");
  });
  await t.test("an open chargeback or question holds the payout, also when the order and the payout say otherwise", async () => {
    for (const status of ["opened", "question"]) for (const isQueued of [false, true]) {
      const payout = await executablePayout(), open = await executablePayout();
      if (status === "opened") {
        await report(open, "opened", FULL);
        await db.execute("UPDATE orders SET status = 'completed' WHERE id = $1", [open.orderId]);
        if (!isQueued) assert.equal(await readStatus(open), "held");
        await db.execute("UPDATE payouts SET status = 'eligible', amount = $1 WHERE id = $2", [FULL, open.id]);
      }
      if (isQueued) await queue(payout);
      // The lot or the alert of the other payment moves to this one, so nothing else about it changes.
      if (status === "opened") await db.execute("UPDATE settlement_reserve_lots SET payment_id = $1 WHERE payment_id = $2", [payout.paymentId, open.paymentId]);
      else await db.execute("INSERT INTO financial_operations_alerts (id, alert_type, entity_type, entity_id, severity, message, details_json, status, created_at) VALUES ($1, 'payment_adjustment_held', 'payment', $2, 'critical', 'A question.', '{}', 'open', $3)", [crypto.randomUUID(), `${payout.paymentId}:event`, new Date().toISOString()]);
      if (isQueued) await deliver(payout); else await assert.rejects(queue(payout), /Neo is checking/);
      assert.deepEqual(payout.calls, [], `${status}, queued: ${isQueued}`);
      if (!isQueued) assert.equal(await readStatus(payout), "held");
    }
  });
  await t.test("staff count it, so the chargeback itself holds the payout until it ends", async () => {
    const payout = await executablePayout();
    await asked(payout);
    await answer(payout, "count");
    assert.deepEqual(await stateOf(payout), { order: "disputed", payout: "held", amount: 0, held: FULL, available: 0 });
    await report(payout, "won", FULL);
    assert.equal(await readStatus(payout), "eligible");
    await queue(payout);
    await deliver(payout);
    await isSentOnce(payout, ["paid"], ["completed"]);
  });
});

test("an amount that Neo could not count holds the payout of a payment that lost nothing yet", async (t) => {
  for (const owner of ["merchant", "creator"] as const) for (const isOldId of [false, true]) for (const when of ["before it is asked for", "after it was queued"] as const)
    await t.test(`${owner}, ${when}, alert id ${isOldId ? "of earlier versions" : "with its event"}`, async () => {
      const payout = await executablePayout(owner);
      const isQueued = when === "after it was queued";
      if (isQueued) await queue(payout);
      // The first news of this chargeback is a loss of more than the whole payment.
      assert.equal((await report(payout, "lost", (await getPayment(db, payout.paymentId)).amount + 500_00)).outcome, "conflict");
      await db.execute("UPDATE financial_operations_alerts SET entity_id = $1 WHERE alert_type = 'payment_adjustment_conflict' AND split_part(entity_id, ':', 1) = $2", [isOldId ? payout.paymentId : `${payout.paymentId}:event`, payout.paymentId]);
      if (isQueued) await deliver(payout);
      else {
        // A page that was opened before the alert still offers the money.
        await db.execute("UPDATE payouts SET status = 'eligible', amount = $1 WHERE id = $2", [payout.amount, payout.id]);
        await assert.rejects(queue(payout), /Neo is checking a refund or chargeback on this payment/);
      }
      assert.deepEqual(payout.calls, []);
      assert.equal(await readStatus(payout), "held");
      assert.equal((await getPayout(db, payout.id)).amount, 0);
      await db.execute("UPDATE financial_operations_alerts SET status = 'resolved' WHERE alert_type = 'payment_adjustment_conflict' AND split_part(entity_id, ':', 1) = $1", [payout.paymentId]);
      assert.equal(await readStatus(payout), "eligible", "it goes on through the normal checks, without a new attempt by staff");
      await queue(payout);
      await deliver(payout);
      assert.equal(payout.calls.length, 1);
      assert.equal(await readStatus(payout), "paid");
    });
});

test("orders that something else holds do not hide a stuck order from operations", async () => {
  const payout = await executablePayout();
  await loseHalf(payout);
  await db.execute("DELETE FROM audit_logs WHERE entity_id = $1 AND action = 'order.provider_chargeback_partly_lost'", [payout.orderId]);
  await db.execute("UPDATE orders SET status = 'disputed' WHERE id = $1", [payout.orderId]);
  await db.execute("UPDATE payouts SET status = 'held' WHERE id = $1", [payout.id]);
  // 200 older copies without the record of what the chargeback changed, so operations cannot release them.
  const tables = [
    ["orders", "id", payout.orderId, "'order_number', row.order_number || copy.n"],
    ["payments", "id", payout.paymentId, "'order_id', row.order_id || copy.n, 'provider_reference', row.provider_reference || copy.n"],
    ["payouts", "id", payout.id, "'order_id', row.order_id || copy.n, 'payment_id', row.payment_id || copy.n, 'updated_at', '2000-01-01T00:00:00.000Z'"],
    ["payment_adjustment_evidence", "payment_id", payout.paymentId, "'payment_id', row.payment_id || copy.n, 'provider_event_id', row.provider_event_id || copy.n"],
  ] as const;
  let listed: string[] = [];
  await assert.rejects(db.transaction(async (transaction) => {
    for (const [table, column, id, changes] of tables) {
      await transaction.execute(`INSERT INTO ${table} SELECT (jsonb_populate_record(row, jsonb_build_object('id', row.id || copy.n, ${changes}))).* FROM ${table} row, (SELECT '-copy-' || n AS n FROM generate_series(1, 200) n) copy WHERE row.${column} = $1`, [id]);
    }
    listed = (await payoutReconciliationOperationsPage(transaction)).stopped.map((row) => row.payout.id).filter((id) => id.startsWith(payout.id));
    throw new Error("remove the copies");
  }), /remove the copies/);
  assert.deepEqual(listed, [payout.id]);
});

test("the same loss counts once: again, under another event id, and from two servers at once", async () => {
  const payout = await executablePayout();
  await chargeback(payout, "opened", { amount: HALF });
  const event = adjustmentEvent(await getPayment(db, payout.paymentId), "lost", HALF, caseReference(payout));
  const results = await Promise.all([db, other].map((on) => processPaymentAdjustmentEvent(on, { provider: "mock", event })));
  assert.ok(results.every((result) => ["applied", "duplicate"].includes(result.outcome)), JSON.stringify(results.map((result) => result.outcome)));
  const expected = { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT };
  assert.deepEqual(await stateOf(payout), expected);
  assert.equal((await report(payout, "lost", HALF)).outcome, "observed");
  assert.deepEqual(await stateOf(payout), expected);
  assert.equal(await count("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payment_chargeback' AND source_id = $1", payout.paymentId), 1);
});

test("a connection lost while a partial loss is counted changes nothing, and the repeat finishes it", async () => {
  const payout = await executablePayout();
  await chargeback(payout, "opened", { amount: HALF });
  const before = await stateOf(payout);
  await assert.rejects(chargeback(payout, "lost", { amount: HALF, on: failOn(other, /UPDATE orders SET status/) }), /forced failure/);
  assert.deepEqual(await stateOf(payout), before);
  assert.equal((await getPayment(db, payout.paymentId)).status, "confirmed");
  await chargeback(payout, "lost", { amount: HALF });
  assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
});

test("operations can release an order that an earlier release left disputed after a partial loss", async () => {
  for (const isReserveLeft of [false, true]) {
    const payout = await executablePayout();
    await loseHalf(payout);
    // What the earlier release stored: no restore, and a payout nobody updated. When the case was opened for more than was lost, the rest of its reserve stayed held.
    await db.execute("DELETE FROM audit_logs WHERE entity_id = $1 AND action = 'order.provider_chargeback_partly_lost'", [payout.orderId]);
    await db.execute("UPDATE orders SET status = 'disputed' WHERE id = $1", [payout.orderId]);
    await db.execute("UPDATE payouts SET status = 'held', amount = $1 WHERE id = $2", [payout.amount, payout.id]);
    if (isReserveLeft) {
      await postSettlementReserve(db, { paymentId: payout.paymentId, orderId: payout.orderId, providerCaseReference: `old-${payout.id}`, currency: "NGN", merchantId: payout.ownerId, owners: { merchant: LEFT, creator: 0 }, reason: "Old.", occurredAt: now() });
      await db.execute("UPDATE settlement_reserve_lots SET status = 'consumed' WHERE provider_case_reference = $1", [`old-${payout.id}`]);
    }
    await assert.rejects(queue(payout), /current status is held/);
    const row = (await payoutReconciliationOperationsPage(db)).stopped.find((entry) => entry.payout.id === payout.id);
    assert.equal(row?.canReopen, true);
    await reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "The rest belongs to the seller." });
    assert.deepEqual(await stateOf(payout), { order: "completed", payout: "eligible", amount: LEFT, held: 0, available: LEFT });
  }
});

test("after a partial loss the seller and the buyer read what is true", async () => {
  const payout = await executablePayout();
  const payment = await getPayment(db, payout.paymentId);
  const { orderNumber } = await getOrder(db, payout.orderId);
  await chargeback(payout, "opened", { amount: HALF });
  assert.match(await trackingText(orderNumber), /Partially Refunded|Payment confirmed/);
  await processPaymentAdjustmentEvent(db, { provider: "mock", notificationProvider: "mock", event: adjustmentEvent(payment, "lost", HALF, caseReference(payout)) });
  const notices = (await db.query<{ payload: string }>("SELECT canonical_payload_json AS payload FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_id = $1 ORDER BY ordering_sequence", [payment.id])).map((row) => JSON.parse(row.payload).message.body as string);
  assert.deepEqual(notices, [
    `A partial NGN 5000.00 refund for order ${orderNumber} was confirmed by the payment provider. The remaining payment is still recorded on the order.`,
    `A NGN 5000.00 chargeback was confirmed for order ${orderNumber}; the payment is partially refunded. The order is no longer disputed. What is left of your payout goes through the normal checks.`,
  ]);
  const text = await trackingText(orderNumber);
  assert.match(text, /Payment is confirmed\./);
  assert.match(text, /Partly refunded\. The rest of the payment is still on this order\./);
  assert.doesNotMatch(text, /waiting for payment confirmation|Payment pending|Upload a clear receipt|if you already paid|after payment confirmation/);
  await db.execute("UPDATE orders SET status = 'disputed' WHERE id = $1", [payout.orderId]);
  assert.match(await trackingText(orderNumber), /Partially Refunded\. Message support/, "a stopped order reads as before");
});

const AFTER_PAID = ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const;

async function loseHalf(payout: Payout) {
  await chargeback(payout, "opened", { amount: HALF });
  await chargeback(payout, "lost", { amount: HALF });
}

/** What the owner's page shows, after it applied the normal eligibility rules, and what the ledger holds for them. */
async function stateOf(payout: Payout) {
  await readStatus(payout);
  const stored = await getPayout(db, payout.id);
  const { held, available } = await recipientSettlementBalance(db, { paymentId: payout.paymentId, recipientType: payout.ownerType, recipientId: payout.ownerId, currency: "NGN" });
  return { order: (await getOrder(db, payout.orderId)).status as string, payout: stored.status as string, amount: stored.amount, held, available };
}

/** A second completed order of the same shop, ready to pay out. */
async function secondOrder(payout: Payout): Promise<Pick<Payout, "id" | "amount" | "orderId" | "paymentId">> {
  const { orderId, paymentId } = await payForOrder(payout.sale);
  const row = (await payoutLedgerForMerchant(db, payout.ownerId)).items.find((item) => item.order.id === orderId)!.payout;
  assert.equal(row.status, "eligible");
  return { id: row.id, amount: row.amount, orderId, paymentId };
}

/** Another paid order of the same shop, moved on to `status`, with its payout row. */
async function orderAt(sale: Sale, ownerId: string, status: "paid" | "delivered"): Promise<Payout> {
  const actor = { actorType: "user" as const, actorId: sale.buyerId };
  const order = await createOrderFromVariant(db, { buyerId: sale.buyerId, merchantId: sale.merchantId, storeId: sale.storeId, productVariantId: sale.variantId, quantity: 1, actor });
  const initiated = await initiatePayment(db, { orderId: order.id, actor });
  const { payment } = await processPaymentWebhook(db, { payload: { eventId: `paid-${order.id}`, providerReference: initiated.providerReference, status: "confirmed", confirmedAt: now() } });
  for (const next of status === "paid" ? [] : AFTER_PAID.slice(0, -1)) await transitionOrderStatus(db, order.id, next, { actorType: "system", actorId: "payout-stranded-test" });
  const { payout } = (await payoutLedgerForMerchant(db, ownerId)).items.find((item) => item.order.id === order.id)!;
  return { db, sale, id: payout.id, amount: payout.amount, ownerType: "merchant", ownerId, userId: "", buyerId: sale.buyerId, adminId: "", orderId: order.id, paymentId: payment.id, verificationAttemptId: "", calls: [] };
}

function adjustmentEvent(payment: Awaited<ReturnType<typeof getPayment>>, status: "opened" | "won" | "lost" | "succeeded", amount: number, providerCaseReference: string) {
  return {
    kind: "adjustment" as const, eventId: crypto.randomUUID(), providerReference: payment.providerReference!, providerCaseReference, adjustmentType: status === "succeeded" ? "refund" as const : "chargeback" as const,
    status, amount, currency: "NGN" as const, occurredAt: now(), rawPayload: { synthetic: true },
  };
}
async function report(payout: Payout, status: "opened" | "won" | "lost" | "succeeded", amount: number, caseId?: string) {
  return await processPaymentAdjustmentEvent(db, { provider: "mock", event: adjustmentEvent(await getPayment(db, payout.paymentId), status, amount, caseReference(payout, status === "succeeded" ? "refund" : caseId)) });
}
async function alerts(payout: Payout, type: string): Promise<number> {
  return await count(`SELECT COUNT(*) AS count FROM financial_operations_alerts WHERE alert_type = '${type}' AND status = 'open' AND split_part(entity_id, ':', 1) = $1`, payout.paymentId);
}
/** The seller's page writes the release of a payment while a chargeback on it is lost. */
async function releaseDuringLoss(payout: Payout, ownerId: string, caseId: string, amount: number) {
  let loss: Promise<unknown> | undefined;
  await settle(payoutLedgerForMerchant(beforeStatement(other, (_sql, params) => params.includes(`payment:${payout.paymentId}:payable-release`) && params.includes("payable_release") && params.length > 10, async () => {
    let ended = false;
    loss = chargeback(payout, "lost", { caseId, amount }).finally(() => { ended = true; });
    loss.catch(() => undefined);
    const watcher = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
    for (const deadline = Date.now() + 10_000; !ended && Date.now() < deadline;) {
      if (await watcher.queryOne("SELECT 1 AS blocked FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0 LIMIT 1")) break;
      await new Promise((done) => setTimeout(done, 10));
    }
    await watcher.close();
  }), ownerId));
  assert.ok(loss, "the loss must arrive during the release");
  await loss;
}
/** Runs `action` once, just before the first statement that `matches`. */
function beforeStatement(target: AppDatabase, matches: (sql: string, params: readonly unknown[]) => boolean, action: () => Promise<unknown>): AppDatabase {
  let pending = true;
  const reach = async (sql: string, params: readonly unknown[] = []) => {
    if (!pending || !matches(sql, params)) return;
    pending = false;
    await action();
  };
  const wrapped: AppDatabase = {
    dialect: target.dialect,
    query: (sql, params) => target.query(sql, params),
    queryOne: async (sql, params) => { await reach(sql, params); return await target.queryOne(sql, params); },
    execute: async (sql, params) => { await reach(sql, params); return await target.execute(sql, params); },
    transaction: (work, options) => target.transaction(() => work(wrapped), options),
    withAdvisoryLock: (key, work) => target.withAdvisoryLock(key, work),
    close: () => target.close(),
  };
  return wrapped;
}
async function trackingText(orderNumber: string): Promise<string> { return renderOrderTrackingPage((await getOrderTrackingPage(db, orderNumber))!); }

test("after a win the payout meets the recipient, risk and approval checks again", async () => {
  const payout = await executablePayout();
  await queue(payout);
  await chargeback(payout, "opened");
  await chargeback(payout, "won");
  assert.equal(await readStatus(payout), "eligible");
  await assert.rejects(queue(payout, { actor: { actorType: "user", actorId: payout.buyerId } }), /Only the payout owner/);
  await assert.rejects(queue(payout, { transfersEnabled: false }), /kill switch/);
  await reviewPayoutVerification(db, { actor: admin(payout), attemptId: payout.verificationAttemptId, decision: "revoke", notes: "Recipient changed during the chargeback.", ownerId: payout.ownerId, ownerType: "merchant" });
  await assert.rejects(queue(payout), /not eligible for transfer/);
  await assertMoney(payout, { payout: "eligible", attempts: ["cancelled"], commands: ["cancelled"], sent: 0 });
});

// ---- An attempt that may have reached the provider never gets another ----

test("a worker that dies between the marker and the call leaves an uncertain attempt", async () => {
  const payout = await executablePayout();
  await queue(payout);
  const worker = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  await new Promise<void>((entered, missed) => {
    void deliver(payout, { on: worker, call: () => { entered(); return new Promise(() => undefined); }, count: false }).then(() => missed(new Error("The worker never called the provider.")), missed);
  });
  await worker.close();
  const [attempt] = await payoutTransferAttemptsForPayout(db, payout.id);
  assert.equal(attempt!.status, "processing");
  assert.ok(attempt!.startedAt, "the marker is committed before the call");
  assert.equal(payout.calls.length, 0);

  await chargeback(payout, "opened");
  await assertMoney(payout, { payout: "processing", attempts: ["processing"], commands: ["processing"], sent: 0 });
  await chargeback(payout, "won");
  await resolvePayoutTransferManually(db, { attemptId: attempt!.id, actor: admin(payout), outcome: "failed", note: "Closed by staff." });
  await assertMoney(payout, { payout: "failed", attempts: ["failed"], commands: ["dead_letter"], sent: 0, owed: payout.amount });
  await assertNoSecondAttempt(payout);
});

test("an enabled worker reclaims an expired marked lease without another provider call", async () => {
  const payout = await executablePayout();
  await queue(payout);
  const worker = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  await new Promise<void>((entered, missed) => {
    void deliver(payout, { on: worker, call: () => {
      entered();
      return new Promise(() => undefined);
    } }).then(() => missed(new Error("The worker never called the provider.")), missed);
  });
  await worker.close();
  const [started] = await payoutTransferAttemptsForPayout(db, payout.id);
  assert.ok(started!.startedAt);
  await deliver(payout, { at: new Date(Date.now() + 60_000).toISOString() });
  await assertMoney(payout, { payout: "processing", attempts: ["reconciling"], commands: ["reconciling"], sent: 1 });
  assert.equal((await payoutTransferAttemptsForPayout(db, payout.id))[0]!.startedAt, started!.startedAt);
  await assertNoSecondAttempt(payout);
});

test("a worker that dies before the marker leaves the attempt to be sent once", async () => {
  const payout = await executablePayout();
  await queue(payout);
  const worker = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  await new Promise<void>((reached, missed) => {
    void deliver(payout, { on: beforeExecute(worker, /SET status = 'processing', started_at/, () => { reached(); return new Promise(() => undefined); }) }).then(() => missed(new Error("The worker never reached the marker.")), missed);
  });
  await worker.close();
  await assertMoney(payout, { payout: "processing", attempts: ["queued"], commands: ["processing"], sent: 0 });
  await deliver(payout, { at: new Date(Date.now() + 60_000).toISOString() });
  await assertMoney(payout, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1 });
});

test("the provider is not called when the marker cannot be written", async () => {
  const payout = await executablePayout();
  await queue(payout);
  await deliver(payout, { on: failOn(db, /SET status = 'processing', started_at/) });
  await assertMoney(payout, { payout: "failed", attempts: ["failed"], commands: ["dead_letter"], sent: 0 });
  assert.equal((await payoutTransferAttemptsForPayout(db, payout.id))[0]!.neverSent, true);
});

test("a provider rejection and a not-found poll after a call never allow another attempt", async () => {
  const rejected = await executablePayout();
  await queue(rejected);
  await deliver(rejected, { call: async () => { throw new PayoutTransferRejectedError("Provider rejected the recipient."); } });
  await assertMoney(rejected, { payout: "failed", attempts: ["failed"], commands: ["dead_letter"], sent: 1 });
  await assertNoSecondAttempt(rejected);

  const missing = await uncertainPayout();
  const [attempt] = await payoutTransferAttemptsForPayout(db, missing.id);
  await pollPayoutTransferAttempt(db, { actor: admin(missing), attemptId: attempt!.id, provider: createMockPayoutProvider(), note: "Provider has no record." });
  await resolvePayoutTransferManually(db, { attemptId: attempt!.id, actor: admin(missing), outcome: "failed", note: "Provider has no record." });
  await assertMoney(missing, { payout: "failed", attempts: ["failed"], commands: ["dead_letter"], sent: 1 });
  await assertNoSecondAttempt(missing);
});

test("a transport reset reconciles immediately and an enabled worker cannot resend a legacy retry", async () => {
  const payout = await executablePayout();
  await queue(payout);
  await deliver(payout, { call: async () => { throw new Error("ECONNRESET while sending the transfer"); } });
  await assertMoney(payout, { payout: "processing", attempts: ["reconciling"], commands: ["reconciling"], sent: 1 });

  // A previous release could have scheduled a retry after the call before this worker was deployed.
  const [attempt] = await payoutTransferAttemptsForPayout(db, payout.id);
  await db.execute("UPDATE payout_transfer_attempts SET status = 'processing' WHERE id = $1", [attempt!.id]);
  await db.execute("UPDATE outbox_commands SET status = 'retry' WHERE id = $1", [attempt!.outboxCommandId!]);
  await deliver(payout, { at: new Date(Date.now() + 60_000).toISOString() });
  await assertMoney(payout, { payout: "processing", attempts: ["reconciling"], commands: ["reconciling"], sent: 1 });
  await assertNoSecondAttempt(payout);
});

test("newer signed pending evidence after a not-found poll cannot reopen dispatch", async () => {
  const payout = await uncertainPayout();
  const [attempt] = await payoutTransferAttemptsForPayout(db, payout.id);
  const provider = createMockPayoutProvider();
  const poll = await pollPayoutTransferAttempt(db, { actor: admin(payout), attemptId: attempt!.id, provider, note: "Provider lookup returned no transfer." });
  assert.equal(poll.evidence.providerStatus, "not_found");
  await providerCallback(payout, "pending");
  const evidence = (await payoutReconciliationOperationsPage(db)).evidence.find((item) =>
    item.attemptId === attempt!.id && item.evidenceType === "callback" && item.providerStatus === "pending");
  assert.equal(evidence?.outcome, "observed");
  assert.ok(evidence!.occurredAt >= poll.evidence.occurredAt);

  const staff = await getUser(db, payout.adminId);
  const cookie = adminSessionCookie(await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, staff.phoneNumber)).token), SECRET);
  const path = "/admin/payout-execution";
  const context = { cookie, payoutProvider: provider };
  const page = await webResponseForRequest(db, webEnv(), "GET", path, undefined, context);
  assert.match(String(page?.body), /Check transfer status/);
  assert.doesNotMatch(String(page?.body), /Replay after not-found/);
  const csrfToken = /name="csrfToken" value="([^"]+)"/.exec(String(page?.body))![1]!;
  const stalePost = new URLSearchParams({ action: "replay", attemptId: attempt!.id, note: "Stale form", csrfToken });
  const response = await webResponseForRequest(db, webEnv(), "POST", path, stalePost.toString(), context);
  assert.equal(response?.status, 400);
  assert.match(String(response?.body), /Choose a supported payout reconciliation action/);
  assert.equal((await deliver(payout)).outbox, undefined);
  await assertMoney(payout, { payout: "processing", attempts: ["reconciling"], commands: ["reconciling"], sent: 1 });
});

test("each kind of stored doubt closes a stopped payout to a new attempt", async (t) => {
  const evidence = (type: string, status: string, reference: string | null) => async (attemptId: string) => {
    await db.execute(
      `INSERT INTO payout_reconciliation_evidence (id, payout_transfer_attempt_id, provider, evidence_type, provider_status, provider_reference, outcome, note, details_json, actor_type, actor_id, occurred_at, created_at)
       VALUES ($1, $2, 'mock-hosted', $3, $4, $5, 'observed', 'test', '{}', 'provider', 'mock-hosted', $6, $6)`,
      [crypto.randomUUID(), attemptId, type, status, reference, now()],
    );
  };
  const event = (status: string, actorType: string, reference: string | null) => async (attemptId: string) => {
    await db.execute("INSERT INTO payout_transfer_events (id, payout_transfer_attempt_id, status, actor_type, actor_id, reason, provider_reference, created_at) VALUES ($1, $2, $3, $4, 'test', 'test', $5, $6)", [crypto.randomUUID(), attemptId, status, actorType, reference, now()]);
  };
  const doubts: Record<string, (attemptId: string, commandId: string) => Promise<unknown>> = {
    "started marker": (id) => db.execute("UPDATE payout_transfer_attempts SET started_at = $1 WHERE id = $2", [now(), id]),
    "provider reference on the attempt": (id) => db.execute("UPDATE payout_transfer_attempts SET provider_reference = 'TRF_x' WHERE id = $1", [id]),
    "processing event": event("processing", "system", null),
    "reconciling event": event("reconciling", "system", null),
    "failure reported by the provider": event("failed", "provider", null),
    "event with a provider reference": event("failed", "admin", "TRF_x"),
    "success callback": evidence("callback", "succeeded", null),
    "pending poll": evidence("poll", "pending", null),
    "unknown poll": evidence("poll", "unknown", null),
    "failed callback": evidence("callback", "failed", null),
    "staff failure that names a provider reference": evidence("manual", "failed", "TRF_x"),
    "provider reference on the command": (_id, command) => db.execute("UPDATE outbox_commands SET provider_reference = 'TRF_x' WHERE id = $1", [command]),
    "provider response on the command": (_id, command) => db.execute("UPDATE outbox_commands SET response_json = '{}' WHERE id = $1", [command]),
  };
  for (const [name, doubt] of Object.entries(doubts)) {
    await t.test(name, async () => {
      const payout = await stoppedPayout();
      const [attempt] = await payoutTransferAttemptsForPayout(db, payout.id);
      assert.equal(attempt!.neverSent, true);
      await doubt(attempt!.id, attempt!.outboxCommandId!);
      await assertNoSecondAttempt(payout);
      assert.equal((await payoutReconciliationOperationsPage(db)).stopped.find((item) => item.payout.id === payout.id)?.canReopen, false);
    });
  }
  await t.test("a not-found poll and a plain staff failure are not doubt", async () => {
    const payout = await stoppedPayout();
    const [attempt] = await payoutTransferAttemptsForPayout(db, payout.id);
    await evidence("poll", "not_found", null)(attempt!.id);
    await evidence("manual", "failed", null)(attempt!.id);
    assert.equal((await payoutTransferAttemptsForPayout(db, payout.id))[0]!.neverSent, true);
  });
});

test("provider evidence for a cancelled or replaced attempt stops the new one before the provider", async () => {
  const payout = await executablePayout();
  await queue(payout);
  await chargeback(payout, "opened");
  await chargeback(payout, "won");
  await readStatus(payout);
  await queue(payout);
  const [first, second] = await payoutTransferAttemptsForPayout(db, payout.id);
  assert.deepEqual([first!.idempotencyKey, second!.idempotencyKey], [`payout:${payout.id}:transfer:v1`, `payout:${payout.id}:transfer:v2`]);
  await providerCallback(payout, "succeeded", { key: first!.idempotencyKey, runOutbox: false });
  assert.equal(await count("SELECT COUNT(*) AS count FROM payout_reconciliation_evidence WHERE payout_transfer_attempt_id = $1 AND outcome = 'conflict'", first!.id), 1);
  await deliver(payout);
  await assertMoney(payout, { payout: "failed", attempts: ["cancelled", "failed"], commands: ["cancelled", "dead_letter"], sent: 0 });
  await assertNoSecondAttempt(payout);
});

test("staff cannot record an old attempt as paid while a newer one is active", async () => {
  const payout = await stoppedPayout();
  await reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "Stopped by the pause." });
  assert.equal(await readStatus(payout), "eligible");
  await queue(payout);
  const [first] = await payoutTransferAttemptsForPayout(db, payout.id);
  await assert.rejects(resolvePayoutTransferManually(db, { attemptId: first!.id, actor: admin(payout), outcome: "paid", providerReference: "TRF_outside", note: "Paid outside." }), /active or paid/);
  await deliver(payout);
  await assertMoney(payout, { payout: "paid", attempts: ["failed", "paid"], commands: ["cancelled", "completed"], sent: 1 });
});

// ---- Pause, staff review and the new attempt ----

for (const owner of ["merchant", "creator"] as const) {
  test(`a ${owner} payout stopped by the pause is reopened by staff and sent once`, async () => {
    const payout = await stoppedPayout(owner);
    await assert.rejects(queue(payout), /current status is failed/);
    const reopen = (actor: Parameters<typeof reopenPayoutTransfer>[1]["actor"], note = "Transfers were paused.") => reopenPayoutTransfer(db, { payoutId: payout.id, actor, note });
    await assert.rejects(reopen(ownerOf(payout)), /Ops admin access/);
    await assert.rejects(reopen({ actorType: "admin", actorId: payout.buyerId }), /Ops admin access/);
    await assert.rejects(reopen(admin(payout), "  "), /note is required/);
    await assertMoney(payout, { payout: "failed", attempts: ["failed"], commands: ["dead_letter"], sent: 0 });

    assert.equal((await reopen(admin(payout))).status, "held");
    await assertMoney(payout, { payout: "eligible", attempts: ["failed"], commands: ["cancelled"], sent: 0 });
    const audit = await db.queryOne<{ actor_id: string; after_snapshot: string }>("SELECT actor_id, after_snapshot FROM audit_logs WHERE entity_id = $1 AND action = 'payout.transfer_reopened'", [payout.id]);
    assert.equal(audit?.actor_id, payout.adminId);
    assert.equal(JSON.parse(audit!.after_snapshot).note, "Transfers were paused.");
    await assert.rejects(reopen(admin(payout)), /not waiting for operations/);
    assert.equal((await deliver(payout)).outbox, undefined, "reopening sends nothing");

    assert.equal(await readStatus(payout), "eligible");
    await queue(payout);
    await deliver(payout);
    await assertMoney(payout, { payout: "paid", attempts: ["failed", "paid"], commands: ["cancelled", "completed"], sent: 1 });
    assert.deepEqual(payout.calls, [`payout:${payout.id}:transfer:v2`]);
    await assertNoSecondAttempt(payout);
  });
}

test("checks that stop delivery before the call leave proof", async (t) => {
  const stops: Record<string, (payout: Payout) => Promise<Parameters<typeof deliver>[1]>> = {
    "recipient revoked": async (payout) => {
      await reviewPayoutVerification(db, { actor: admin(payout), attemptId: payout.verificationAttemptId, decision: "revoke", notes: "Replaced.", ownerId: payout.ownerId, ownerType: "merchant" });
      return {};
    },
    "recipient cannot be decrypted": async () => ({ secret: "a-different-secret" }),
    "another provider configured": async () => ({ providerName: "another-provider" }),
  };
  for (const [name, arrange] of Object.entries(stops)) {
    await t.test(name, async () => {
      const payout = await executablePayout();
      await queue(payout);
      await deliver(payout, await arrange(payout));
      await assertMoney(payout, { payout: "failed", attempts: ["failed"], commands: ["dead_letter"], sent: 0 });
      assert.equal((await reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "Checked." })).status, "held");
    });
  }
});

test("staff reopen a payout whose chargeback was won before this release", async () => {
  const payout = await executablePayout();
  await chargeback(payout, "opened");
  // The previous release released the reserve and recorded the win, but left the order disputed.
  const payment = await getPayment(db, payout.paymentId);
  await releaseSettlementReserve(db, { paymentId: payout.paymentId, providerCaseReference: caseReference(payout), occurredAt: now() });
  await db.execute(
    `INSERT INTO payment_adjustment_evidence (id, payment_id, provider, provider_event_id, provider_case_reference, adjustment_type, provider_status, amount, currency, owner_allocation_json, outcome, note, actor_type, actor_id, occurred_at, created_at)
     VALUES ($1, $2, 'mock', $1, $3, 'chargeback', 'won', $4, 'NGN', '{}', 'applied', 'old release', 'provider', 'mock', $5, $5)`,
    [crypto.randomUUID(), payout.paymentId, caseReference(payout), payment.amount, now()],
  );
  await db.execute("UPDATE payouts SET status = 'dispute_held' WHERE id = $1", [payout.id]);
  assert.equal(await readStatus(payout), "held");
  assert.equal((await payoutReconciliationOperationsPage(db)).stopped.find((item) => item.payout.id === payout.id)?.canReopen, true);
  await reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "Chargeback was won in May." });
  assert.equal((await getOrder(db, payout.orderId)).status, "completed");
  assert.equal(await readStatus(payout), "eligible");
});

test("staff cannot reopen a payout that is held for a live reason", async () => {
  const payout = await executablePayout();
  await chargeback(payout, "opened");
  await assert.rejects(reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "Try." }), /not waiting for operations/);
  assert.equal((await getOrder(db, payout.orderId)).status, "disputed");
});

test("a command the old release left dead-lettered blocks neither a new attempt nor a buyer refund", async () => {
  const payout = await executablePayout();
  await queue(payout);
  await chargeback(payout, "opened");
  await db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE aggregate_id = $1", [payout.id]);
  const refund = await requestOrderRefundByBuyer(db, { orderId: payout.orderId, buyerId: payout.buyerId, expectedOrderStatus: "disputed", expectedPaymentId: payout.paymentId, expectedPaymentStatus: "confirmed", reason: "Item never arrived" });
  assert.equal(refund.order.status, "refund_requested");

  const next = await executablePayout();
  await queue(next);
  await chargeback(next, "opened");
  await db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE aggregate_id = $1", [next.id]);
  await chargeback(next, "won");
  await readStatus(next);
  await queue(next);
  await deliver(next);
  await assertMoney(next, { payout: "paid", attempts: ["cancelled", "paid"], commands: ["cancelled", "completed"], sent: 1 });
});

test("staff and sellers use the existing pages, roles and CSRF checks", async () => {
  const payout = await stoppedPayout();
  const env = webEnv();
  const staff = async (phoneNumber: string) => adminSessionCookie(await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phoneNumber)).token), SECRET);
  const cookie = await staff((await getUser(db, payout.adminId)).phoneNumber);
  const request = (method: string, path: string, body: Record<string, string> | undefined, session: string) =>
    webResponseForRequest(db, env, method, path, body && new URLSearchParams(body).toString(), { cookie: session, payoutProvider: createMockPayoutProvider() });
  const token = (body: unknown, name = "csrfToken") => new RegExp(`name="${name}" value="([^"]+)"`).exec(String(body))![1]!;

  const page = await request("GET", "/admin/payout-execution", undefined, cookie);
  assert.match(String(page?.body), new RegExp(`name="payoutId" value="${payout.id}"[\\s\\S]*?Allow a new attempt`));
  const action = { action: "reopen", payoutId: payout.id, note: "Transfers were paused." };
  assert.equal((await request("POST", "/admin/payout-execution", action, cookie))?.status, 403);
  const support = await createUser(db, { phoneNumber: uniquePhone("87"), roles: ["support_admin"] });
  assert.equal((await request("POST", "/admin/payout-execution", { ...action, csrfToken: token(page?.body) }, await staff(support.phoneNumber)))?.status, 403);
  assert.equal((await getPayout(db, payout.id)).status, "failed");
  const reviewStep = await request("POST", "/admin/payout-execution", { ...action, csrfToken: token(page?.body) }, cookie);
  assert.equal(reviewStep?.status, 200);
  assert.match(String(reviewStep?.body), /Allow a new payout attempt\?/);
  assert.equal((await getPayout(db, payout.id)).status, "failed");
  assert.equal((await request("POST", "/admin/payout-execution", { ...action, csrfToken: token(page?.body), confirmation: token(reviewStep?.body, "confirmation") }, cookie))?.status, 303);

  const seller = sellerSessionCookie(await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, (await getUser(db, payout.userId)).phoneNumber)).token), SECRET);
  const sellerPage = await request("GET", "/seller/payouts", undefined, seller);
  assert.match(String(sellerPage?.body), /Request payout/);
  const csrfToken = token(sellerPage?.body);
  assert.equal((await request("POST", "/seller/payouts", { csrfToken, intent: "confirm_payout", payoutId: payout.id }, seller))?.status, 400);
  const review = await request("POST", "/seller/payouts", { csrfToken, intent: "review_payout", payoutId: payout.id }, seller);
  const confirmed = await request("POST", "/seller/payouts", { csrfToken, intent: "confirm_payout", payoutId: payout.id, payoutConfirmationToken: token(review?.body, "payoutConfirmationToken") }, seller);
  assert.equal(confirmed?.status, 303);
  await deliver(payout);
  await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE command_type = 'whatsapp_send' AND status = 'pending'");
  assert.equal(payout.calls.length, 1);
});

test("seller and creator Paid pages retain a transfer confirmed after a chargeback loss", async () => {
  const seller = await uncertainPayout();
  const creator = await uncertainPayout(await executablePayout("creator"));
  for (const payout of [seller, creator]) {
    await chargeback(payout, "opened");
    await chargeback(payout, "lost");
    await providerCallback(payout, "succeeded");
    await finishSentOnce(payout, "lost");
  }

  const sellerUser = await getUser(db, seller.userId);
  const sellerCookie = sellerSessionCookie(await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, sellerUser.phoneNumber)).token), SECRET);
  const sellerPage = await webResponseForRequest(db, webEnv(), "GET", "/seller/payouts?status=paid", undefined, { cookie: sellerCookie });
  const sellerBody = String(sellerPage?.body);
  assert.equal(sellerPage?.status, 200);
  assert.ok(sellerBody.includes((await getOrder(db, seller.orderId)).orderNumber));
  assert.ok(!sellerBody.includes((await getOrder(db, creator.orderId)).orderNumber));
  assert.match(sellerBody, /Order: Refunded/);
  assert.doesNotMatch(sellerBody, /Request payout/);
  assert.equal((await payoutLedgerForMerchant(db, seller.ownerId)).totals.paid, seller.amount);
  assert.equal((await merchantPayoutReadSnapshot(db, seller.ownerId)).totals.paid, seller.amount);

  const creatorUser = await getUser(db, creator.userId);
  const creatorCookie = creatorSessionCookie(await verifyCreatorAuthChallenge(db, (await createCreatorAuthChallenge(db, creatorUser.phoneNumber)).token), SECRET);
  const creatorPage = await webResponseForRequest(db, webEnv(), "GET", "/creator/payouts", undefined, { cookie: creatorCookie });
  const creatorBody = String(creatorPage?.body);
  assert.equal(creatorPage?.status, 200);
  assert.match(creatorBody, /order-status">Paid</);
  assert.match(creatorBody, /NGN 1,000.00/);
  assert.doesNotMatch(creatorBody, /Send through payout provider|NGN 10,000.00/);
});

// ---- Forced races ----

test("a chargeback waits for a transfer being queued, then cancels it", async () => {
  const payout = await executablePayout();
  let opened: Promise<unknown> | undefined;
  await queue(payout, { on: beforeExecute(db, /INSERT INTO payout_transfer_attempts/, async () => {
    opened = chargeback(payout, "opened", { on: other });
    assert.equal(await isWaitingForPayment(payout), true);
  }) });
  await opened;
  await assertMoney(payout, { payout: "held", attempts: ["cancelled"], commands: ["cancelled"], sent: 0 });
});

test("a transfer request waits for a chargeback being recorded, then is refused", async () => {
  const payout = await executablePayout();
  let request: ReturnType<typeof settle> | undefined;
  await chargeback(payout, "opened", { on: beforeExecute(other, /UPDATE payouts SET status = 'held'/, async () => {
    request = settle(queue(payout));
    assert.equal(await isWaitingForPayment(payout), true);
  }) });
  assert.match(String((await request)?.error), /current status is held/);
  await assertMoney(payout, { payout: "held", attempts: [], commands: [], sent: 0 });
});

test("a chargeback that arrives as the marker is written waits for the call", async () => {
  const payout = await executablePayout();
  await queue(payout);
  let opened: Promise<unknown> | undefined;
  await deliver(payout, { on: beforeExecute(db, /SET status = 'processing', started_at/, async () => {
    opened = chargeback(payout, "opened", { on: other });
    assert.equal(await isWaitingForPayment(payout), true);
  }) });
  await opened;
  await assertMoney(payout, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1 });
});

test("a late success and a chargeback never spend the same money twice, in either order", async () => {
  const successFirst = await uncertainPayout();
  let opened: Promise<unknown> | undefined;
  await providerCallback(successFirst, "succeeded", { on: beforeExecute(db, /UPDATE payouts SET status = 'paid'/, async () => {
    opened = chargeback(successFirst, "opened", { on: other });
    assert.equal(await isWaitingForPayment(successFirst), true);
  }) });
  await opened;
  await chargeback(successFirst, "lost");
  await finishSentOnce(successFirst, "lost");

  const chargebackFirst = await uncertainPayout();
  let confirmed: Promise<unknown> | undefined;
  await chargeback(chargebackFirst, "opened", { on: beforeExecute(other, /UPDATE payouts SET status = 'held'/, async () => {
    confirmed = providerCallback(chargebackFirst, "succeeded");
    assert.equal(await isWaitingForPayment(chargebackFirst), true);
  }) });
  await confirmed;
  await chargeback(chargebackFirst, "won");
  await finishSentOnce(chargebackFirst, "won");
});

test("a page read cannot reset a payout whose transfer was queued meanwhile", async () => {
  const payout = await executablePayout();
  await db.execute("UPDATE payouts SET reason = 'older wording' WHERE id = $1", [payout.id]);
  const ledger = await payoutLedgerForMerchant(beforeExecute(db, /UPDATE payouts\s+SET payment_id/, async () => { await queue(payout, { on: other }); }), payout.ownerId);
  assert.equal(ledger.items[0]!.payout.status, "processing");
  await assertMoney(payout, { payout: "processing", attempts: ["queued"], commands: ["pending"], sent: 0 });
  await deliver(payout);
});

test("every path that locks the payment and payout can run together without a deadlock", async () => {
  const payouts = [await executablePayout(), await stoppedPayout(), await uncertainPayout(), await executablePayout()];
  await queue(payouts[3]!);
  const paths = payouts.flatMap((payout): Array<() => Promise<unknown>> => [
    () => chargeback(payout, "opened", { on: other }),
    () => queue(payout),
    () => queue(payout, { on: other }),
    () => reopenPayoutTransfer(other, { payoutId: payout.id, actor: admin(payout), note: "Concurrent." }),
    () => requestOrderRefundByBuyer(db, { orderId: payout.orderId, buyerId: payout.buyerId, expectedOrderStatus: "disputed", expectedPaymentId: payout.paymentId, expectedPaymentStatus: "confirmed", reason: "Concurrent" }),
    () => readStatus(payout),
    () => chargeback(payout, "won", { on: db }),
  ]);
  for (const order of [paths, [...paths].reverse()]) {
    const results = await Promise.all(order.map(async (path) => await settle(path())));
    for (const { error } of results) assert.doesNotMatch(String(error), /deadlock|timed out|cannot be negative|does not reconcile/i);
  }
  for (const payout of payouts) {
    await assertPagesLoad(payout);
    assert.ok(payout.calls.length <= 1);
    await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE aggregate_id = $1 AND status = 'pending'", [payout.id]);
  }
});

// ---- Operations scan ----

test("the scan reports a processing payout with no active attempt until staff reopen it", async () => {
  const payout = await executablePayout();
  await queue(payout);
  // What the previous release leaves after a chargeback: the attempt is cancelled and the payout is not.
  await db.execute("UPDATE payout_transfer_attempts SET status = 'cancelled' WHERE payout_id = $1", [payout.id]);
  await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE aggregate_id = $1", [payout.id]);
  const live = await uncertainPayout();
  const scan = async () => {
    await runOperationsConvergenceScan(db, { idempotencyKey: crypto.randomUUID(), ownerAdminId: payout.adminId, mode: "blocking" });
    return (await operationsConvergenceCases(db)).filter((item) => item.sourceType === "payout");
  };
  const [found, ...rest] = (await scan()).filter((item) => [payout.id, live.id].includes(item.sourceId));
  assert.equal(rest.length, 0);
  assert.deepEqual([found?.sourceId, found?.severity, found?.status, found?.scopeId], [payout.id, "critical", "open", payout.id]);

  await reopenPayoutTransfer(db, { payoutId: payout.id, actor: admin(payout), note: "Cancelled before the call." });
  assert.equal(await readStatus(payout), "eligible");
  await assert.rejects(queue(payout), /temporarily blocked by unresolved operations/);
  assert.equal((await scan()).find((item) => item.sourceId === payout.id)?.status, "resolved");
  await queue(payout);
  await deliver(payout);
  await assertMoney(payout, { payout: "paid", attempts: ["cancelled", "paid"], commands: ["cancelled", "completed"], sent: 1 });
});

/** What staff see about one queued payout: the operations page, and the case that a blocking scan opens. */
async function reportedWait(payout: Payout) {
  const cookie = adminSessionCookie(await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, (await getUser(db, payout.adminId)).phoneNumber)).token), SECRET);
  const page = String((await webResponseForRequest(db, webEnv(), "GET", "/admin/payout-execution", undefined, { cookie }))?.body);
  await runOperationsConvergenceScan(db, { idempotencyKey: crypto.randomUUID(), ownerAdminId: payout.adminId, mode: "blocking" });
  const commandId = (await payoutTransferAttemptsForPayout(db, payout.id))[0]!.outboxCommandId;
  const found = (await operationsConvergenceCases(db)).find((item) => item.detector === "aged_command" && item.sourceId === commandId);
  return {
    onPage: /<section class="seller-panel" style="animation: none"><h2>Payouts still waiting to be sent<\/h2>[\s\S]*?<\/section>/.exec(page)?.[0].includes(payout.id) ?? false,
    scanCase: found?.status,
    blocks: await count("SELECT COUNT(*) AS count FROM operations_effect_blocks WHERE status = 'active' AND scope_id = $1", payout.id),
  };
}
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

test("a payout that keeps waiting for a lock is reported to staff after 15 minutes, and is still sent once", async () => {
  const ready = await executablePayout();
  await queue(ready);
  await other.transaction(async () => {
    await lockOwnerDebt(other, { ownerType: "merchant", ownerId: ready.ownerId, currency: "NGN" });
    for (const [age, expected] of [[14, { onPage: false, scanCase: undefined, blocks: 0 }], [16, { onPage: true, scanCase: "open", blocks: 0 }]] as const) {
      await db.execute("UPDATE payout_transfer_attempts SET created_at = $1 WHERE payout_id = $2", [minutesAgo(age), ready.id]);
      await assertBackInQueue(ready, (await deliver(ready, { at: afterRetryDelay() })).outbox);
      assert.deepEqual(await reportedWait(ready), expected);
    }
  });
  await deliver(ready, { at: afterRetryDelay() });
  await assertMoney(ready, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1 });
  assert.deepEqual(await reportedWait(ready), { onPage: false, scanCase: "resolved", blocks: 0 });
});

test("a payout left queued because the worker stopped is still blocked by the scan", async () => {
  const ready = await executablePayout();
  await queue(ready);
  await db.execute("UPDATE payout_transfer_attempts SET created_at = $1 WHERE payout_id = $2", [minutesAgo(16), ready.id]);
  await db.execute("UPDATE outbox_commands SET updated_at = $1 WHERE aggregate_id = $2", [minutesAgo(16), ready.id]);
  assert.deepEqual(await reportedWait(ready), { onPage: true, scanCase: "open", blocks: 1 });
});

test("the scan keeps a case open for each of more than 500 waiting payouts when a stopped worker resumes", async () => {
  // Earlier cases leave unrelated blocks whose updates would count against this scan's statement budget.
  const isolatedDb = openDatabase(postgresUrl, { schema: `neo_payout_scan_${crypto.randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(isolatedDb);
    const count = async (sql: string) => Number((await isolatedDb.queryOne<{ count: number }>(sql))!.count);
    const ready = await executablePayout("merchant", isolatedDb);
    await queue(ready);
    const commandId = (await payoutTransferAttemptsForPayout(isolatedDb, ready.id))[0]!.outboxCommandId!;
    const copies = 504;
    const copy = async (table: string, where: string, id: string, changes: string) => await isolatedDb.execute(
      `INSERT INTO ${table} SELECT (jsonb_populate_record(source, jsonb_build_object('id', 'late-' || n, ${changes}))).*
     FROM ${table} source, generate_series(1, ${copies}) n WHERE source.${where} = $1`, [id]);
    await copy("payouts", "id", ready.id, "'recipient_id', 'late-' || n, 'order_id', NULL");
    await copy("outbox_commands", "id", commandId, "'idempotency_key', 'late-' || n, 'aggregate_id', 'late-' || n");
    // The last ones queued were tried first, so the two age orders disagree about which 500 are the oldest.
    await copy("payout_transfer_attempts", "payout_id", ready.id, `'idempotency_key', 'late-' || n, 'owner_id', 'late-' || n, 'payout_id', 'late-' || n, 'outbox_command_id', 'late-' || n,
      'created_at', to_char(now() AT TIME ZONE 'UTC' - interval '2 hours' + n * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
    await isolatedDb.execute(`UPDATE outbox_commands SET updated_at = to_char(now() AT TIME ZONE 'UTC' - interval '1 hour' - ordering.n * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      FROM generate_series(1, ${copies}) ordering(n) WHERE id = 'late-' || ordering.n`);
    const statements = { count: 0 };
    const scan = async (mode: "shadow" | "blocking") => {
      const result = await runOperationsConvergenceScan(counted(isolatedDb, statements), { idempotencyKey: crypto.randomUUID(), ownerAdminId: ready.adminId, mode });
      return { closed: result.resolvedCount, open: (await operationsConvergenceCases(isolatedDb)).filter((item) => item.sourceId.startsWith("late-") && item.status !== "resolved").length };
    };
    assert.equal((await scan("shadow")).open, copies);
    await isolatedDb.execute("UPDATE outbox_commands SET updated_at = $1 WHERE id LIKE 'late-%'", [now()]);
    assert.deepEqual(await scan("blocking"), { closed: 0, open: copies });
    assert.equal(await count("SELECT COUNT(*) AS count FROM operations_effect_blocks WHERE status = 'active' AND scope_id LIKE 'late-%'"), 0);
    await isolatedDb.execute("UPDATE operations_convergence_cases SET status = 'acknowledged', acknowledged_at = last_seen_at WHERE source_id LIKE 'late-%'");
    await isolatedDb.execute("UPDATE payout_transfer_attempts SET status = 'cancelled' WHERE id LIKE 'late-%'");
    await isolatedDb.execute("UPDATE payouts SET status = 'held' WHERE id LIKE 'late-%'");
    assert.deepEqual(await scan("blocking"), { closed: copies, open: 0 });
    await isolatedDb.execute("UPDATE payout_transfer_attempts SET status = 'queued' WHERE id LIKE 'late-%'");
    await isolatedDb.execute("UPDATE payouts SET status = 'processing' WHERE id LIKE 'late-%'");
    assert.deepEqual(await scan("blocking"), { closed: 0, open: copies });
    assert.equal(await count("SELECT COUNT(*) AS count FROM operations_convergence_cases WHERE source_id LIKE 'late-%' AND status = 'open' AND acknowledged_at IS NULL AND resolved_at IS NULL"), copies);
    assert.ok(statements.count < copies / 2, `four scans must not write case by case, but ran ${statements.count} statements`);
    // The history keeps one entry for each payout and scan.
    assert.deepEqual(await isolatedDb.query(`SELECT event.event_type, COUNT(*)::integer AS entries, COUNT(DISTINCT stored.source_id)::integer AS payouts
      FROM operations_convergence_case_events event JOIN operations_convergence_cases stored ON stored.id = event.case_id
      WHERE stored.source_id LIKE 'late-%' GROUP BY 1 ORDER BY 1`),
    ["observed", "opened", "reopened", "resolved"].map((event_type) => ({ event_type, entries: copies, payouts: copies })));
  } finally {
    await isolatedDb.close();
  }
});

test("a blocking scan records and closes waiting payouts before it changes a block", async () => {
  const pair: Array<{ payout: Payout; commandId: string }> = [];
  for (const payout of [await executablePayout(), await executablePayout()]) {
    pair.push({ payout, commandId: (await queue(payout), (await payoutTransferAttemptsForPayout(db, payout.id))[0]!.outboxCommandId!) });
    await db.execute("UPDATE payout_transfer_attempts SET created_at = $1 WHERE payout_id = $2", [minutesAgo(16), payout.id]);
  }
  // Cases are otherwise written in command order, so the stopped one would come first.
  const [stopped, waiting] = pair.sort((left, right) => left.commandId.localeCompare(right.commandId));
  await db.execute("UPDATE outbox_commands SET updated_at = $1 WHERE id = $2", [minutesAgo(16), stopped!.commandId]);
  /** One blocking scan. Returns the waiting payout's case as it was when the scan first changed a block. */
  const caseBeforeBlocks = async (change: RegExp) => {
    let stored: { status: string; occurrence_count: number } | undefined;
    await runOperationsConvergenceScan(beforeExecute(db, change, async () => {
      stored = await db.queryOne("SELECT status, occurrence_count FROM operations_convergence_cases WHERE source_id = $1", [waiting!.commandId]);
    }), { idempotencyKey: crypto.randomUUID(), ownerAdminId: stopped!.payout.adminId, mode: "blocking" });
    return stored;
  };
  const blocked = async () => (await db.query<{ scope_id: string }>("SELECT scope_id FROM operations_effect_blocks WHERE status = 'active' AND scope_id IN ($1, $2)", pair.map((item) => item.payout.id))).map((row) => row.scope_id);
  assert.deepEqual(await caseBeforeBlocks(/INTO operations_effect_blocks/), { status: "open", occurrence_count: 1 });
  assert.deepEqual(await blocked(), [stopped!.payout.id]);
  await db.execute("UPDATE outbox_commands SET updated_at = $1 WHERE id = $2", [now(), stopped!.commandId]);
  assert.deepEqual(await caseBeforeBlocks(/UPDATE operations_effect_blocks/), { status: "open", occurrence_count: 2 });
  assert.deepEqual(await blocked(), []);
  // The waiting payout is sent while the other one stops again.
  await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = $2", [new Date(Date.now() + 3_600_000).toISOString(), stopped!.commandId]);
  await deliver(waiting!.payout);
  assert.equal(waiting!.payout.calls.length, 1);
  await db.execute("UPDATE outbox_commands SET updated_at = $1 WHERE id = $2", [minutesAgo(16), stopped!.commandId]);
  assert.deepEqual(await caseBeforeBlocks(/INTO operations_effect_blocks/), { status: "resolved", occurrence_count: 2 });
  assert.deepEqual(await blocked(), [stopped!.payout.id]);
});

// ---- Upgrade ----

test("migration 184 corrects populated rows, can run twice and leaves everything uncertain alone", async () => {
  const upgradeSchema = `neo_payout_upgrade_${crypto.randomUUID().replaceAll("-", "")}`;
  const directory = mkdtempSync(join(tmpdir(), "neo-payout-upgrade-"));
  const old = openDatabase(postgresUrl, { schema: upgradeSchema, dropSchemaOnClose: true });
  try {
    for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < "184")) copyFileSync(join(migrations, file), join(directory, file));
    await runMigrations(old, directory);
    const reason = "Provider chargeback opened; settlement is reserved.";
    const make = async (...changes: string[]) => {
      const payout = await executablePayout("merchant", old);
      if (changes.some((sql) => sql.includes("payout_transfer_attempts"))) await queue(payout);
      for (const sql of changes) await old.execute(sql, [payout.id]);
      return payout;
    };
    const cancelAttempt = "UPDATE payout_transfer_attempts SET status = 'cancelled' WHERE payout_id = $1";
    const rows = {
      disputeHeld: await make("UPDATE orders SET status = 'disputed' WHERE id = (SELECT order_id FROM payouts WHERE id = $1)", `UPDATE payouts SET status = 'dispute_held', amount = 0, reason = '${reason}' WHERE id = $1`),
      stranded: await make(cancelAttempt),
      strandedAfterMarker: await make(cancelAttempt, "UPDATE payout_transfer_attempts SET started_at = '2026-01-01T00:00:00.000Z' WHERE payout_id = $1"),
      uncertain: await make("UPDATE payout_transfer_attempts SET status = 'reconciling' WHERE payout_id = $1"),
      queued: await make("UPDATE payout_transfer_attempts SET status = 'queued' WHERE payout_id = $1"),
      failed: await make("UPDATE payout_transfer_attempts SET status = 'failed' WHERE payout_id = $1", "UPDATE payouts SET status = 'failed' WHERE id = $1"),
      eligible: await make(),
    };
    // Readers cope before the migration has run.
    await assertPagesLoad(rows.disputeHeld);
    assert.equal((await getPayout(old, rows.disputeHeld.id)).status, "held");
    await old.execute(`UPDATE payouts SET status = 'dispute_held', amount = 0, reason = '${reason}' WHERE id = $1`, [rows.disputeHeld.id]);

    const stored = async () => Object.fromEntries(await Promise.all(Object.entries(rows).map(async ([name, payout]) => {
      const row = await old.queryOne<{ status: string; amount: number; updated_at: string }>("SELECT status, amount, reason, updated_at FROM payouts WHERE id = $1", [payout.id]);
      return [name, { ...row! }];
    })));
    const before = await stored();
    await runMigrations(old);
    const corrected = await stored();
    assert.deepEqual([corrected.disputeHeld!.status, corrected.disputeHeld!.amount, (corrected.disputeHeld as { reason?: string }).reason], ["held", 0, reason]);
    assert.deepEqual([corrected.stranded!.status, corrected.stranded!.amount], ["held", 0]);
    assert.match(corrected.stranded!.updated_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    for (const name of ["strandedAfterMarker", "uncertain", "queued", "failed", "eligible"]) assert.deepEqual(corrected[name], before[name], name);
    const audits = async () => Number((await old.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE actor_id = 'migration-184' AND action = 'payout.status_corrected'"))!.count);
    assert.equal(await audits(), 2);

    const again = readFileSync(join(migrations, MIGRATION_184), "utf8");
    await old.execute(again);
    assert.deepEqual(await stored(), corrected);
    assert.equal(await audits(), 2);

    // The previous release writes the old value again during the rollout.
    await old.execute("UPDATE payouts SET status = 'dispute_held' WHERE id = $1", [rows.disputeHeld.id]);
    await assertPagesLoad(rows.disputeHeld);
    await old.execute("UPDATE payouts SET status = 'dispute_held' WHERE id = $1", [rows.disputeHeld.id]);
    await old.execute(again);
    assert.equal((await stored()).disputeHeld!.status, "held");

    // A corrected payout can be sent once through the normal checks.
    assert.equal(await readStatus(rows.stranded), "eligible");
    await old.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE command_type = 'payout_transfer'");
    await queue(rows.stranded);
    await deliver(rows.stranded);
    assert.equal(rows.stranded.calls.length, 1);
    await assertNoSecondAttempt(rows.strandedAfterMarker);
  } finally {
    await old.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---- A debt repaid from a later sale ----

for (const owner of ["merchant", "creator"] as const) {
  test(`a ${owner} whose sale repaid part of a debt is paid the rest`, async () => {
    const { payout, next, debt } = await saleAfterDebt(owner);
    assert.deepEqual(await balanceOf(next), { held: next.amount - debt, available: 0, total: next.amount - debt });
    await complete(next.orderId);
    await overRelease(next);
    assert.equal(await heldOf(next), -debt, "the state an earlier version left behind");
    await assert.rejects(queue(next), /current status is pending/);

    assert.equal(await readStatus(next), "eligible");
    const journals = await count("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE source_id = $1", next.paymentId);
    assert.equal((await getPayout(db, next.id)).amount, next.amount - debt);
    assert.deepEqual(await balanceOf(next), { held: 0, available: next.amount - debt, total: next.amount - debt });
    await assertPagesLoad(next);
    assert.equal(await count("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE source_id = $1", next.paymentId), journals, "a second view posts nothing");

    const sent = { ...next, amount: next.amount - debt };
    await queue(sent);
    await deliver(sent);
    await assertMoney(sent, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1 });
    await assertPagesLoad(payout);
    await assertBooks(sent);
  });
}

test("a stuck payment can be reserved or charged back before anyone opens the page", async () => {
  for (const status of ["opened", "lost"] as const) {
    const { next, debt } = await saleAfterDebt("merchant");
    await complete(next.orderId);
    await overRelease(next);
    await chargeback(next, status);
    assert.deepEqual(await balanceOf(next), status === "opened" ? { held: next.amount - debt, available: 0, total: next.amount - debt } : { held: 0, available: 0, total: 0 });
    assert.equal(await owedBack(next), status === "opened" ? 0 : debt, "a lost sale brings its repaid debt back");
    await assertPagesLoad(next);
    await assertBooks(next);
  }
});

test("a stuck seller on a risk hold can open the page, and is paid the rest once the hold ends", async () => {
  const { next, debt } = await saleAfterDebt("merchant");
  await complete(next.orderId);
  await overRelease(next);
  await db.execute("UPDATE merchants SET verification_status = 'suspended' WHERE id = $1", [next.ownerId]);
  assert.equal(await readStatus(next), "held");
  await assertPagesLoad(next);
  await db.execute("UPDATE merchants SET verification_status = 'verified' WHERE id = $1", [next.ownerId]);
  assert.equal(await readStatus(next), "eligible");
  assert.equal((await getPayout(db, next.id)).amount, next.amount - debt);
  await assertBooks(next);
});

test("the seller's page view also corrects the creator's part of a release", async () => {
  const { next, debt } = await saleAfterDebt("creator");
  await complete(next.orderId);
  await payoutLedgerForMerchant(db, (await getOrder(db, next.orderId)).merchantId);
  assert.deepEqual(await balanceOf(next), { held: 0, available: next.amount - debt, total: next.amount - debt });
  await assertBooks(next);
});

test("a debt as large as the next sale leaves nothing to pay", async () => {
  const first = await paidPayout("merchant");
  const second = await openSale(first);
  await complete(second.orderId);
  await readStatus(second);
  await queue(second);
  await deliver(second);
  for (const paid of [first, second]) await chargeback(paid, "lost", { amount: paid.amount / 2 });
  const next = await openSale(first);
  assert.equal(await owedBack(first), 0);
  await complete(next.orderId);
  assert.equal(await readStatus(next), "eligible");
  assert.equal((await getPayout(db, next.id)).amount, 0);
  assert.deepEqual(await balanceOf(next), { held: 0, available: 0, total: 0 });
  await assertPagesLoad(next);
  await assert.rejects(queue(next), /positive integer/);
  await assertBooks(next);
});

test("two debts, two sales, a refund after recovery and another chargeback keep the books right", async () => {
  const { payout, next, debt } = await saleAfterDebt("merchant");
  await chargeback(payout, "lost", { caseId: "second", amount: debt / 2 });
  assert.equal(await owedBack(payout), debt / 2, "the second debt waits, because this sale already repaid the first");
  await complete(next.orderId);
  await readStatus(next);
  await assertBooks(next);
  await assert.rejects(queue(next), /Outstanding negative settlement balance/);

  const third = await openSale(payout);
  assert.equal(await owedBack(payout), 0);
  await chargeback(third, "opened");
  await chargeback(third, "lost");
  assert.equal(await owedBack(payout), debt / 2, "the refunded sale's repayment is owed again");
  await assertBooks(third);
  await chargeback(next, "opened");
  await chargeback(next, "lost");
  assert.equal(await owedBack(payout), debt / 2 + debt);
  await assertPagesLoad(next);
  await assertBooks(next);
});

test("two page views at once repay a debt only once", async () => {
  const first = await paidPayout("merchant");
  const second = await openSale(first);
  await complete(second.orderId);
  await readStatus(second);
  await queue(second);
  await deliver(second);
  const open = await openSale(first);
  for (const paid of [first, second]) await chargeback(paid, "lost");
  assert.equal(await owedBack(first), 2 * open.amount);
  let view: Promise<unknown> | undefined;
  await sync(open, beforeExecute(db, /UPDATE settlement_negative_balances/, async () => {
    view = sync(open, other);
    await Promise.race([view, isWaitingForRow()]);
  }));
  assert.ok(view, "the second view must run during the first");
  await view;
  assert.equal(await owedBack(first), open.amount);
  await assertBooks(open);
});

test("winning a chargeback returns only what a debt left in the reserve", async () => {
  const first = await paidPayout("merchant");
  const reserved = await openSale(first);
  await complete(reserved.orderId);
  await readStatus(reserved);
  await chargeback(reserved, "opened");
  const debt = first.amount / 2;
  await chargeback(first, "lost", { amount: debt });
  await readStatus(reserved);
  assert.equal(await owedBack(first), 0);
  await chargeback(reserved, "won");
  assert.deepEqual(await balanceOf(reserved), { held: 0, available: reserved.amount - debt, total: reserved.amount - debt });
  assert.equal(await readStatus(reserved), "eligible");
  assert.equal((await getPayout(db, reserved.id)).amount, reserved.amount - debt);
  await assertBooks(reserved);
});

test("an earlier version's chargeback after a correction gets a second correction", async () => {
  const { next, debt } = await saleAfterDebt("merchant");
  const readBalance = /GROUP BY financial_accounts\.account_code/;
  const beforeRelease = await balanceOf(next);
  await complete(next.orderId);
  assert.equal(await readStatus(next), "eligible");
  const payment = await getPayment(db, next.paymentId);
  // The earlier version read the balance before the page view and did not lock the payment.
  const stale = replaceRead(db, readBalance, [{ account_code: "merchant_payable_held", balance: beforeRelease.held }]);
  await chargeback(next, "lost", { on: stale, amount: payment.amount / 5 });
  const taken = next.amount / 5;
  assert.equal(await heldOf(next), -taken);

  await Promise.all([payoutLedgerForMerchant(db, next.ownerId), payoutLedgerForMerchant(other, next.ownerId)]);
  await assertPagesLoad(next);
  assert.deepEqual(await balanceOf(next), { held: 0, available: next.amount - debt - taken, total: next.amount - debt - taken });
  assert.deepEqual((await db.query<{ amount: number }>("SELECT debit_total AS amount FROM financial_journal_transactions WHERE transaction_type = 'payable_release_correction' AND source_id = $1 ORDER BY created_at", [next.paymentId])).map((row) => row.amount), [debt, taken]);
  const { status, amount } = await getPayout(db, next.id);
  assert.deepEqual([status, amount], ["eligible", next.amount - debt - taken]);
  assert.equal((await payoutTransferAttemptsForPayout(db, next.id)).length, 0);
  assert.equal(await count("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE source_id = $1 AND transaction_type = 'payout_transfer'", next.paymentId), 0);
  await assertBooks(next);
});

for (const result of ["won", "lost"] as const) {
  test(`a chargeback opened during an earlier version's page view can be ${result} before anyone opens the page`, async () => {
    const { next, debt } = await saleAfterDebt("merchant");
    await complete(next.orderId);
    await chargeback(next, "opened");
    await overRelease(next);
    assert.equal(await heldOf(next), -debt);
    await chargeback(next, result);
    const left = result === "won" ? next.amount - debt : 0;
    assert.deepEqual(await balanceOf(next), { held: 0, available: left, total: left });
    assert.equal(await owedBack(next), result === "won" ? 0 : debt);
    assert.equal(await readStatus(next), result === "won" ? "eligible" : "held");
    await assertBooks(next);
  });
}

test("a transfer confirmed during a page view does not lose the seller's debt", async () => {
  const first = await paidPayout("merchant");
  const sent = await openSale(first);
  await complete(sent.orderId);
  await readStatus(sent);
  await uncertainPayout(sent);
  await chargeback(sent, "opened");
  const debt = first.amount / 2;
  await chargeback(first, "lost", { amount: (await getPayment(db, first.paymentId)).amount / 2 });
  const [attempt] = await payoutTransferAttemptsForPayout(db, sent.id);
  let view: Promise<unknown> | undefined;
  await resolvePayoutTransferManually(beforeExecute(db, /INSERT INTO financial_journal_transactions/, async () => {
    view = payoutLedgerForMerchant(other, sent.ownerId);
    await Promise.race([view, isWaitingForRow()]);
  }), { attemptId: attempt!.id, actor: admin(sent), outcome: "paid", providerReference: "TRF_confirmed", note: "Provider dashboard shows it paid." });
  assert.ok(view, "the page must open during the confirmation");
  await view;
  assert.deepEqual(await balanceOf(sent), { held: 0, available: 0, total: 0 });
  assert.equal(await owedBack(sent), debt);
  await assertPagesLoad(sent);
  await assertBooks(sent);
});

test("a refund queued while a page view corrects the same payment does not deadlock", async () => {
  await executablePayout(); // Its money covers the refund.
  const sale = await openSale(await executablePayout(), { isKnown: true });
  await complete(sale.orderId);
  await chargeback(sale, "lost", { amount: (await getPayment(db, sale.paymentId)).amount / 2 });
  await overRelease(sale);
  await db.execute("UPDATE payouts SET status = 'eligible', amount = $1 WHERE id = $2", [sale.amount, sale.id]);
  await db.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [sale.orderId]);
  let refund: Promise<unknown> | undefined;
  await sync(sale, beforeExecute(db, /UPDATE payouts\s+SET payment_id/, async () => {
    refund = queuePaymentRefund(other, { actor: admin(sale), paymentId: sale.paymentId, provider: mockPaymentProvider, reason: "Approved refund", refundsEnabled: true });
    refund.catch(() => undefined);
    assert.ok(await isWaitingForRow(), "the refund must wait for the page write");
  }));
  assert.ok(refund, "the refund must be queued during the page view");
  await refund;
  assert.deepEqual(await balanceOf(sale), { held: sale.amount / 2, available: 0, total: sale.amount / 2 });
  await assertPagesLoad(sale);
  await assertBooks(sale);
});

test("a correction uses the balances from after it waited for the payment", async () => {
  const { next, debt } = await saleAfterDebt("merchant");
  await complete(next.orderId);
  await overRelease(next);
  let isMoved = false;
  // The same money goes back to held while the page view waits for the lock.
  await sync(next, beforeExecute(db, /SELECT id FROM payments WHERE id = \$1 FOR SHARE/, async () => { await wrongRelease(next, -debt); isMoved = true; }));
  assert.ok(isMoved, "the money must move before the lock");
  assert.deepEqual(await balanceOf(next), { held: 0, available: next.amount - debt, total: next.amount - debt });
  await assertBooks(next);
});

test("a wrong entry on a payment whose repaid debt was already corrected is refused", async () => {
  const { next, debt } = await saleAfterDebt("merchant");
  await complete(next.orderId);
  await readStatus(next);
  await wrongRelease(next, debt / 2);
  await assert.rejects(readStatus(next), /Held settlement balance cannot be negative/);
});

// ---- An earlier version can leave a debt out of the stored amount until the next payout view ----

const debts = {
  "a stored debt the ledger does not have": async (paid: Payout) => {
    await db.execute("INSERT INTO settlement_negative_balances (owner_type, owner_id, currency, amount, created_at, updated_at) VALUES ($1, $2, 'NGN', 500, $3, $3) ON CONFLICT (owner_type, owner_id, currency) DO UPDATE SET amount = 500", [paid.ownerType, paid.ownerId, now()]);
  },
  "a stored debt that is too low": async (paid: Payout) => {
    await chargeback(paid, "lost", { amount: (await getPayment(db, paid.paymentId)).amount / 2 });
    await db.execute("UPDATE settlement_negative_balances SET amount = 0 WHERE owner_type = $1 AND owner_id = $2", [paid.ownerType, paid.ownerId]);
  },
  "a sale that paid out more than it had": async (paid: Payout) => {
    const id = `short-${paid.id}`;
    await postJournalTransaction(db, { transactionType: "payout_transfer", sourceType: "payment", sourceId: paid.paymentId, sourceEventId: id, idempotencyKey: id, policyVersion: "test", currency: "NGN", description: "Short.", occurredAt: now(), entries: [
      { account: { ownerType: paid.ownerType, ownerId: paid.ownerId, accountCode: `${paid.ownerType}_payable_held`, accountClass: "liability", normalSide: "credit", currency: "NGN" }, direction: "debit", amount: 5_00, memo: "Short" },
      { account: { ownerType: "platform", ownerId: "neo", accountCode: "psp_clearing", accountClass: "asset", normalSide: "debit", currency: "NGN" }, direction: "credit", amount: 5_00, memo: "Short" }] });
  },
};

for (const owner of ["merchant", "creator"] as const) {
  for (const [debt, record] of Object.entries(debts)) {
    test(`${debt} stops a ${owner} payout from being requested or sent`, async () => {
      for (const isRequestedFirst of [false, true]) {
        const paid = await paidPayout(owner);
        const ready = await openSale(paid);
        await complete(ready.orderId);
        assert.equal(await readStatus(ready), "eligible");
        const debtor = { ownerType: owner, ownerId: paid.ownerId, currency: "NGN" as const };
        assert.equal(await amountOwedByOwner(db, debtor), 0);
        if (isRequestedFirst) await queue(ready);
        await record(paid);
        if (isRequestedFirst) await deliver(ready);
        else await assert.rejects(queue(ready), /Outstanding negative settlement balance blocks payout execution/);
        assert.deepEqual(ready.calls, []);
        const attempts = await payoutTransferAttemptsForPayout(db, ready.id);
        assert.deepEqual(attempts.map((attempt) => [attempt.status, attempt.neverSent]), isRequestedFirst ? [["failed", true]] : []);
      }
    });
  }
}

for (const owner of ["merchant", "creator"] as const) {
  /** A paid sale that can be charged back, and another payout of the same owner that is ready to send. */
  const paidAndQueued = async () => {
    const paid = await paidPayout(owner);
    const ready = await openSale(paid);
    await complete(ready.orderId);
    await readStatus(ready);
    await queue(ready);
    return { paid, ready, amount: (await getPayment(db, paid.paymentId)).amount / 2 };
  };

  test(`a chargeback on another sale stops a ${owner} payout until the moment it is sent`, async () => {
    const { paid, ready, amount } = await paidAndQueued();
    await deliver(ready, { on: beforeExecute(db, /INSERT INTO settlement_negative_balances/, async () => await chargeback(paid, "lost", { amount, on: other })) });
    assert.deepEqual(ready.calls, []);
    assert.deepEqual((await payoutTransferAttemptsForPayout(db, ready.id)).map((attempt) => [attempt.status, attempt.neverSent]), [["failed", true]]);
    assert.equal(await owedBack(paid), paid.amount / 2);
  });

  test(`a ${owner} payout waits for a chargeback that is being saved, and is then stopped`, async () => {
    const { paid, ready, amount } = await paidAndQueued();
    let sending: Promise<unknown> | undefined;
    // The debt is written but not committed.
    await chargeback(paid, "lost", { amount, on: beforeExecute(other, /UPDATE settlement_reserve_lots SET status = 'consumed'/, async () => {
      sending = deliver(ready);
      assert.ok(await isWaitingForRow());
    }) });
    await sending;
    assert.deepEqual(ready.calls, []);
  });

  test(`while a ${owner} payout is being marked as sent, only the same owner's debts wait`, async () => {
    const stranger = await paidPayout(owner);
    const { paid, ready, amount } = await paidAndQueued();
    let late: Promise<unknown> | undefined;
    await deliver(ready, { on: beforeExecute(db, /UPDATE payout_transfer_attempts SET status = 'processing'/, async () => {
      await chargeback(stranger, "lost", { amount, on: other });
      late = chargeback(paid, "lost", { amount, on: other });
      assert.ok(await isWaitingForRow());
    }) });
    await late;
    assert.equal(ready.calls.length, 1);
    assert.deepEqual([await owedBack(stranger), await owedBack(paid)], [stranger.amount / 2, paid.amount / 2]);
    await assertBooks(paid);
  });
}

/** Changes, other than a debt, that must stop a payout which waits for its owner's lock. */
const lateStops: Record<string, (ready: Payout) => Promise<() => Promise<unknown>>> = {
  "a hold on the seller": async (ready) => {
    const lost = await openSale(ready);
    return async () => await chargeback(lost, "lost", { on: other });
  },
  "a revoked recipient": async (ready) => async () => await reviewPayoutVerification(other, { actor: admin(ready), attemptId: ready.verificationAttemptId, decision: "revoke", notes: "Replaced.", ownerId: ready.ownerId, ownerType: ready.ownerType }),
  "an operations block": async (ready) => async () => {
    await other.execute(
      `INSERT INTO operations_convergence_cases (id, detector, source_type, source_id, severity, status, owner_admin_id, dependent_effect, scope_type, scope_id, occurrence_count, summary, evidence_json, first_seen_at, last_seen_at, created_at, updated_at)
       VALUES ($1, 'partial_effect', 'payout', $1, 'critical', 'open', $2, 'payout_transfer', 'payout', $1, 1, 'Test', '{}', $3, $3, $3, $3)`, [ready.id, ready.adminId, now()]);
    await other.execute("INSERT INTO operations_effect_blocks (case_id, effect_type, scope_type, scope_id, status, activated_at, updated_at) VALUES ($1, 'payout_transfer', 'payout', $1, 'active', $2, $2)", [ready.id, now()]);
  },
  "a failed books check": async (ready) => async () => {
    const period = await reconcileFinancialPeriod(other, {
      actor: admin(ready), environment: ready.id, provider: "mock", currency: "NGN", periodStart: "2020-01-01T00:00:00.000Z", periodEnd: "2020-01-02T00:00:00.000Z",
      providerOpeningBalance: 1, providerMovementTotal: 0, providerClosingBalance: 1, providerReference: ready.id, operationsOwnerId: ready.adminId, evidence: {},
    });
    assert.equal(period.status, "divergent");
  },
};
/** The payout did not reach the provider and is exactly as it was before the worker took it. */
async function assertBackInQueue(ready: Payout, command: Awaited<ReturnType<typeof deliver>>["outbox"]): Promise<void> {
  assert.deepEqual([command?.status, command?.attempts, command?.leaseOwner, command?.errorType], ["pending", 0, undefined, undefined]);
  assert.ok(Date.parse(command!.nextAttemptAt) > Date.now());
  assert.deepEqual(ready.calls, []);
  const [attempt, ...more] = await payoutTransferAttemptsForPayout(db, ready.id);
  assert.deepEqual([attempt!.status, attempt!.startedAt, attempt!.failureReason, more.length], ["queued", undefined, undefined, 0]);
  assert.equal(await count("SELECT COUNT(*) AS count FROM payout_transfer_events WHERE payout_transfer_attempt_id = $1", attempt!.id), 1);
  assert.equal((await getPayout(db, ready.id)).status, "processing");
}
/** Fails instead of hanging when a payout waits for a lock without a limit. */
async function givesUp<T>(turn: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the payout must stop waiting for the lock")), 8_000); });
  return await Promise.race([turn, limit]).finally(() => clearTimeout(timer));
}
const afterRetryDelay = () => new Date(Date.now() + 10_000).toISOString();

const tableStops = ["an operations block", "a failed books check"];
/** A failed books check stops every payout, so the next test needs it closed. */
const closeBooksCheck = async (ready: Payout) => await db.execute("UPDATE financial_reconciliation_cases SET status = 'resolved' WHERE environment = $1", [ready.id]);

/** The other ways a merchant's sale can hold all of that merchant's payouts. */
const sellerHolds: typeof lateStops = {
  "a buyer's refund request": async (ready) => {
    const sale = await openSale(ready);
    return async () => await requestRefund(sale);
  },
  "a dispute": async (ready) => {
    const sale = await openSale(ready);
    return async () => await transitionOrderStatus(other, sale.orderId, "disputed", { actorType: "user", actorId: ready.buyerId });
  },
  "a refund completed by the provider": async (ready) => {
    const sale = await openSale(ready);
    const payment = await getPayment(db, sale.paymentId);
    return async () => assert.equal((await processPaymentAdjustmentEvent(other, { provider: "mock", event: {
      kind: "adjustment", eventId: `refund-${sale.paymentId}`, providerReference: payment.providerReference!, providerCaseReference: `refund-${sale.paymentId}`,
      adjustmentType: "refund", status: "succeeded", amount: payment.amount, currency: "NGN", occurredAt: now(), rawPayload: { synthetic: true },
    } })).outcome, "applied");
  },
  "a won chargeback on a sale with a refund request": async (ready) => {
    const sale = await openSale(ready);
    await requestRefund(sale);
    await chargeback(sale, "opened");
    return async () => await chargeback(sale, "won", { on: other });
  },
};
async function requestRefund(sale: Payout) {
  return await requestOrderRefundByBuyer(other, { orderId: sale.orderId, buyerId: sale.buyerId, expectedOrderStatus: "paid", expectedPaymentId: sale.paymentId, expectedPaymentStatus: "confirmed", reason: "Broken." });
}

for (const owner of ["merchant", "creator"] as const) {
  for (const [stop, prepare] of Object.entries(lateStops)) {
    if (tableStops.includes(stop) || (owner === "creator" && stop === "a hold on the seller")) continue;
    test(`${stop} saved while a ${owner} payout waits for the lock stops it`, async () => {
      const ready = await executablePayout(owner);
      await queue(ready);
      const save = await prepare(ready);
      let sending: Promise<unknown> | undefined;
      await other.transaction(async (holder) => {
        await holder.execute(
          `INSERT INTO settlement_negative_balances (owner_type, owner_id, currency, amount, created_at, updated_at) VALUES ($1, $2, 'NGN', 0, $3, $3)
           ON CONFLICT (owner_type, owner_id, currency) DO UPDATE SET amount = settlement_negative_balances.amount`, [owner, ready.ownerId, now()]);
        sending = deliver(ready);
        assert.ok(await isWaitingForRow());
        await save();
      });
      await sending;
      assert.deepEqual(ready.calls, []);
      assert.deepEqual((await payoutTransferAttemptsForPayout(db, ready.id)).map((attempt) => [attempt.status, attempt.neverSent]), [["failed", true]]);
      assert.equal(await owedBack(ready), 0);
    });
  }

  for (const stop of tableStops) {
    test(`${stop} that is being saved puts a ${owner} payout back in the queue, and then stops it`, async () => {
      const ready = await executablePayout(owner);
      await queue(ready);
      const save = await lateStops[stop]!(ready);
      await other.transaction(async () => {
        await save();
        const turn = deliver(ready);
        assert.notEqual(await Promise.race([turn, isWaitingForRow()]), true, "the payout must not wait for these tables");
        await assertBackInQueue(ready, (await turn).outbox);
      });
      await deliver(ready, { at: afterRetryDelay() });
      await closeBooksCheck(ready);
      assert.deepEqual(ready.calls, []);
      assert.deepEqual((await payoutTransferAttemptsForPayout(db, ready.id)).map((attempt) => [attempt.status, attempt.neverSent]), [["failed", true]]);
    });
  }

  const heldRows: Record<string, (ready: Payout) => Promise<unknown>> = {
    "debt": async (ready) => await lockOwnerDebt(other, { ownerType: owner, ownerId: ready.ownerId, currency: "NGN" }),
    "bank account": async (ready) => await other.queryOne("SELECT id FROM payout_eligibilities WHERE owner_type = $1 AND owner_id = $2 FOR UPDATE", [owner, ready.ownerId]),
    ...(owner === "merchant" && { "seller": async (ready: Payout) => await other.queryOne("SELECT id FROM merchants WHERE id = $1 FOR UPDATE", [ready.ownerId]) }),
  };
  for (const [row, hold] of Object.entries(heldRows)) {
    test(`a ${owner} payout goes back in the queue while the ${row} row is held, stops no other write, and is sent once afterwards`, async () => {
      const ready = await executablePayout(owner);
      await queue(ready);
      const writer = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
      try {
        await other.transaction(async () => {
          await hold(ready);
          let isDone = false;
          const turn = deliver(ready).finally(() => { isDone = true; });
          assert.ok(await isWaitingForRow());
          await writer.transaction(async (transaction) => { await transaction.execute("LOCK TABLE operations_effect_blocks, financial_reconciliation_cases IN ROW EXCLUSIVE MODE NOWAIT"); });
          assert.equal(isDone, false, "the other write must finish while the payout waits");
          await assertBackInQueue(ready, (await givesUp(turn)).outbox);
        });
      } finally {
        await writer.close();
      }
      await deliver(ready, { at: afterRetryDelay() });
      await assertMoney(ready, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1 });
      await assertNoSecondAttempt(ready);
    });
  }

  const suspended = async (ready: Payout) => async () => await updateMerchantStatus(other, ready.ownerId, "suspended", admin(ready));
  const { "a hold on the seller": lostChargeback, ...ownerStops } = lateStops;
  for (const [stop, prepare] of Object.entries({ ...ownerStops, ...(owner === "merchant" && { "a suspension": suspended, "a lost chargeback on another sale": lostChargeback!, ...sellerHolds }) })) {
    test(`${stop} waits while a ${owner} payout is being marked as sent`, async () => {
      const ready = await executablePayout(owner);
      await queue(ready);
      const save = await prepare(ready);
      let late: Promise<unknown> | undefined;
      let isSaved = false;
      // The first check after all locks.
      await deliver(ready, { on: beforeExecute(db, /SELECT \(GREATEST\(/, async () => {
        late = save().then(() => { isSaved = true; });
        assert.ok(await isWaitingForRow());
        assert.equal(isSaved, false);
      }) });
      await late;
      await closeBooksCheck(ready);
      assert.equal(ready.calls.length, 1);
    });
  }

  test(`no transaction is open while the provider is called for a ${owner} payout`, async () => {
    const paid = await paidPayout(owner);
    const ready = await openSale(paid);
    await complete(ready.orderId);
    await readStatus(ready);
    await queue(ready);
    await deliver(ready, { call: async (send) => {
      assert.equal(await count("SELECT COUNT(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'"), 0);
      // The marker is saved and visible to others, and the same owner's debt does not wait for the provider.
      assert.deepEqual((await payoutTransferAttemptsForPayout(other, ready.id)).map((attempt) => attempt.status), ["processing"]);
      await chargeback(paid, "lost", { amount: (await getPayment(db, paid.paymentId)).amount / 2, on: other });
      return await send();
    } });
    assert.equal(ready.calls.length, 1);
    assert.equal(await owedBack(paid), paid.amount / 2);
    await assertBooks(paid);
  });
}

for (const first of ["rejection", "request for evidence"] as const) {
  test(`two people decide the same dispute, the ${first} first: the second is checked against the first`, async () => {
    const sale = await openSale(await executablePayout());
    const returnCaseId = crypto.randomUUID();
    await db.execute(
      `INSERT INTO return_cases (id, order_id, buyer_id, merchant_id, type, status, buyer_claim, evidence_urls_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'damaged', 'opened', 'Broken.', '[]', $5, $5)`, [returnCaseId, sale.orderId, sale.buyerId, sale.ownerId, now()]);
    const reject = (on: AppDatabase) => resolveReturnCase(on, { actor: admin(sale), nextStatus: "rejected", resolution: "No fault found.", returnCaseId });
    const ask = (on: AppDatabase) => resolveReturnCase(on, { actor: admin(sale), nextStatus: "evidence_requested", resolution: "Send photos.", returnCaseId });
    const [early, late] = first === "rejection" ? [reject, ask] : [ask, reject];
    let second: ReturnType<typeof settle> | undefined;
    // The first decision has read the case and is not saved yet.
    await early(beforeExecute(db, /UPDATE return_cases/, async () => {
      second = settle(late(other));
      await Promise.race([second, isWaitingForRow()]);
    }));
    const { error } = await second!;
    const trail = (await db.query<{ before: string; after: string }>("SELECT before_snapshot AS before, after_snapshot AS after FROM audit_logs WHERE entity_type = 'return_case' AND entity_id = $1 ORDER BY created_at, id", [returnCaseId]))
      .map((entry) => [JSON.parse(entry.before).status, JSON.parse(entry.after).status]);
    if (first === "rejection") {
      assert.match(String(error), /Cannot move case from rejected to evidence_requested/);
      assert.deepEqual(trail, [["opened", "rejected"]]);
    } else {
      assert.equal(error, undefined);
      assert.deepEqual(trail, [["opened", "evidence_requested"], ["evidence_requested", "rejected"]]);
    }
    assert.equal((await getReturnCase(db, returnCaseId)).status, "rejected");
  });
}

for (const status of ["succeeded", "pending"] as const) {
  test(`a payout that a second worker takes while the first one gives up on a lock is sent once, provider answers ${status}`, async () => {
    const ready = await executablePayout();
    await queue(ready);
    const call = async (send: Send) => ({ ...await send(), status });
    let taken: ReturnType<typeof settle> | undefined;
    await other.transaction(async () => {
      await lockOwnerDebt(other, { ownerType: "merchant", ownerId: ready.ownerId, currency: "NGN" });
      const slow = deliver(ready, { call });
      assert.ok(await isWaitingForRow());
      // The first worker's lease has ended, so a second one takes the same command and waits for the payment.
      taken = settle(deliver(ready, { at: new Date(Date.now() + 60_000).toISOString(), call }));
      assert.ok(await isWaitingForPayment(ready));
      await givesUp(slow);
    });
    // The first worker has put the command back, so the second one can send but not settle it. The next turn does.
    await taken;
    for (let turn = 1; turn <= 3; turn++) await deliver(ready, { at: new Date(Date.now() + turn * 120_000).toISOString(), call });
    assert.equal(ready.calls.length, 1);
    const [attempt, ...more] = await payoutTransferAttemptsForPayout(db, ready.id);
    assert.deepEqual([attempt!.status, more.length], [status === "succeeded" ? "paid" : "reconciling", 0]);
    assert.equal((await getOutboxCommand(db, attempt!.outboxCommandId!)).status, status === "succeeded" ? "completed" : "reconciling");
    if (status === "pending") await providerCallback(ready, "succeeded", { key: attempt!.idempotencyKey });
    await assertMoney(ready, { payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1 });
  });
}

test("a hold that an earlier version saves while a merchant payout is being marked as sent stops it", async () => {
  // The second one is the last read before the seller's holds. An earlier version does not lock the seller.
  for (const statement of [/UPDATE payout_transfer_attempts SET status = 'processing'/, /orders WHERE merchant_id = \$1 AND created_at/]) {
    const ready = await executablePayout();
    await queue(ready);
    const sale = await openSale(ready);
    await deliver(ready, { on: beforeExecute(db, statement, async () => { await other.execute("UPDATE orders SET status = 'refund_requested' WHERE id = $1", [sale.orderId]); }) });
    assert.deepEqual(ready.calls, []);
    assert.deepEqual((await payoutTransferAttemptsForPayout(db, ready.id)).map((attempt) => [attempt.status, attempt.neverSent]), [["failed", true]]);
  }
});

test("a creator who posts a payout request without opening the page is not paid while a debt is hidden", async () => {
  const paid = await paidPayout("creator");
  const ready = await openSale(paid);
  await complete(ready.orderId);
  await readStatus(ready);
  const cookie = creatorSessionCookie(await verifyCreatorAuthChallenge(db, (await createCreatorAuthChallenge(db, (await getUser(db, paid.userId)).phoneNumber)).token), SECRET);
  const page = await webResponseForRequest(db, webEnv(), "GET", "/creator/payouts", undefined, { cookie, payoutProvider: createMockPayoutProvider() });
  const csrfToken = /name="csrfToken" value="([^"]+)"/.exec(String(page?.body))?.[1];
  assert.ok(csrfToken);
  await debts["a stored debt that is too low"](paid);
  const answer = await webResponseForRequest(db, webEnv(), "POST", "/creator/payouts", new URLSearchParams({ csrfToken, payoutId: ready.id }).toString(), { cookie, payoutProvider: createMockPayoutProvider() });
  assert.equal(answer?.status, 400);
  assert.match(String(answer?.body), /Outstanding negative settlement balance/);
  assert.deepEqual(await payoutTransferAttemptsForPayout(db, ready.id), []);
});

test("a negative balance that no debt or refund explains is still refused", async () => {
  const payout = await executablePayout();
  await wrongRelease(payout, 5_00);
  await assert.rejects(readStatus(payout), /Held settlement balance cannot be negative/);
  await assert.rejects(queue(payout), /Held settlement balance cannot be negative/);
  await assert.rejects(chargeback(payout, "opened"), /Held settlement balance cannot be negative/);
});

// ---- A refund or lost chargeback that lands during a sync ----

for (const owner of ["merchant", "creator"] as const) {
  for (const [moment, statement, isKnown] of [
    ["after the payment was read", /SELECT \* FROM return_cases WHERE order_id/, false],
    ["before the release is posted", /INSERT INTO financial_journal_transactions/, false],
    ["before the first payout row is written", /INSERT INTO payouts/, false],
    ["before a known payout becomes eligible", /UPDATE payouts\s+SET payment_id/, true],
  ] as const) {
    test(`a chargeback lost ${moment} leaves no eligible ${owner} payout`, async () => {
      const ready = await executablePayout(owner);
      const sale = await openSale(ready, { isKnown });
      await complete(sale.orderId);
      let lost: Promise<unknown> | undefined;
      await sync(sale, beforeExecute(db, statement, async () => {
        lost = chargeback(sale, "lost", { on: other });
        await Promise.race([lost, isWaitingForRow()]);
      }));
      assert.ok(lost, "the chargeback must land during the sync");
      await lost;
      assert.equal(await count("SELECT COUNT(*) AS count FROM payouts WHERE order_id = $1 AND recipient_type = $2 AND (status IN ('pending', 'eligible') OR amount <> 0)", sale.orderId, owner), 0);
      assert.deepEqual(await balanceOf(sale), { held: 0, available: 0, total: 0 });
      await sync(sale, db);
      await assertBooks(sale);
    });
  }

  test(`a refunded ${owner} payout left eligible by an earlier version corrects itself on the next view`, async () => {
    const sale = await openSale(await executablePayout(owner), { isKnown: true });
    await complete(sale.orderId);
    await chargeback(sale, "lost");
    await overRelease(sale);
    await db.execute("UPDATE payouts SET status = 'eligible', amount = $1 WHERE id = $2", [sale.amount, sale.id]);
    assert.equal(await heldOf(sale), -sale.amount);

    await sync(sale, db);
    const corrected = await getPayout(db, sale.id);
    assert.deepEqual([corrected.status, corrected.amount, corrected.reason], ["held", 0, "Order has a dispute or refund review."]);
    assert.deepEqual(await balanceOf(sale), { held: 0, available: 0, total: 0 });
    if (owner === "merchant") assert.equal((await merchantPayoutReadSnapshot(db, sale.ownerId)).totals.eligible, undefined, "the lost order also holds the seller's other payouts");
    const audits = await count("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_id = $1", sale.id);
    await sync(sale, db);
    assert.equal(await count("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_id = $1", sale.id), audits, "a second view writes nothing");
    await assertBooks(sale);
  });
}

for (const owner of ["merchant", "creator"] as const) {
  test(`a chargeback opened during a page view leaves the ${owner} payout held`, async () => {
    const sale = await openSale(await executablePayout(owner), { isKnown: true });
    await complete(sale.orderId);
    await sync(sale, beforeExecute(db, /SELECT \* FROM return_cases WHERE order_id/, async () => { await chargeback(sale, "opened", { on: other }); }));
    const { status, amount, reason } = await getPayout(db, sale.id);
    assert.deepEqual([status, amount, reason], ["held", 0, "Neo is checking a refund or chargeback on this payment. The payout can be sent after that."]);
    await chargeback(sale, "won");
    await sync(sale, db);
    assert.deepEqual([(await getPayout(db, sale.id)).status, (await getPayout(db, sale.id)).amount], ["eligible", sale.amount]);
    await assertBooks(sale);
  });
}

for (const owner of ["merchant", "creator"] as const) {
  test(`a page view that changes nothing locks no payment, and a chargeback lost during it holds the ${owner} payout`, async () => {
    const sale = await openSale(await executablePayout(owner), { isKnown: true });
    await complete(sale.orderId);
    await sync(sale, db);
    // Every row lock changes xmax. It is a write, so each one makes the page wait for the disk.
    const rowLock = async () => (await db.queryOne<{ xmax: string }>("SELECT xmax::text AS xmax FROM payments WHERE id = $1", [sale.paymentId]))!.xmax;
    const before = await rowLock();
    await sync(sale, db);
    assert.equal(await rowLock(), before);

    // An outdated row makes the view read this order on its own, with its ledger entries already posted.
    await db.execute("UPDATE payouts SET reason = 'outdated' WHERE id = $1", [sale.id]);
    let isLost = false;
    const view = beforeExecute(db, /WHERE t\.transaction_type <> 'payout_transfer'/, async () => { await chargeback(sale, "lost", { on: other }); isLost = true; });
    if (owner === "merchant") await payoutLedgerForMerchant(view, sale.ownerId);
    else await creatorPayoutForOrder(view, sale.orderId);
    assert.ok(isLost, "the chargeback must land between the balance reads");
    const { status, amount } = await getPayout(db, sale.id);
    assert.deepEqual([status, amount], ["held", 0]);
    await assertBooks(sale);
  });
}

test("a chargeback and a page view that both correct a stuck payment do not deadlock", async () => {
  const { next, debt } = await saleAfterDebt("merchant");
  await complete(next.orderId);
  await overRelease(next);
  let lost: Promise<unknown> | undefined;
  await sync(next, beforeExecute(db, /INSERT INTO financial_journal_transactions/, async () => {
    lost = chargeback(next, "lost", { on: other });
    lost.catch(() => undefined);
    await isWaitingForRow();
  }));
  await lost;
  assert.equal(await owedBack(next), debt);
  await assertPagesLoad(next);
  await assertBooks(next);
});

// ---- Shared steps and checks ----

// ---- Damage an earlier version can do while it runs next to this one ----

/** Works like an earlier version, which changed a payment's money without locking the payment. */
function withoutPaymentLock(target: AppDatabase): AppDatabase {
  const wrapped: AppDatabase = {
    ...intercept(target, /(?!)/, async () => undefined),
    queryOne: async <T extends Record<string, unknown>>(sql: string, params?: Parameters<AppDatabase["queryOne"]>[1]) =>
      /FROM payments .* FOR NO KEY UPDATE/.test(sql) ? undefined : await target.queryOne<T>(sql, params),
    transaction: (work, options) => target.transaction(() => work(wrapped), options),
  };
  return wrapped;
}

/** Runs a page view just before the work posts its journal, when it has already read the balance. */
async function viewDuring(payout: Payout, work: (on: AppDatabase) => Promise<unknown>): Promise<void> {
  let viewed = false;
  await work(beforeExecute(withoutPaymentLock(other), /INSERT INTO financial_journal_transactions/, async () => {
    await sync(payout, db);
    viewed = true;
  }));
  assert.ok(viewed, "the page must open before the journal is posted");
}

/** Takes money from held, or adds a debt, without a reason. `isMove` puts the other side on the owner's other account. */
async function wrongDebit(payout: Payout, amount: number, { type = "wrong", onDebt = false, isMove = false } = {}): Promise<void> {
  const account = (ownerType: "merchant" | "creator" | "platform", ownerId: string, accountCode: string, isAsset = false) => ({ ownerType, ownerId, accountCode, accountClass: isAsset ? "asset" as const : "liability" as const, normalSide: isAsset ? "debit" as const : "credit" as const, currency: "NGN" as const });
  const own = (isDebt: boolean) => account(payout.ownerType, payout.ownerId, `${payout.ownerType}_${isDebt ? "recovery_receivable" : "payable_held"}`, isDebt);
  await postJournalTransaction(db, { transactionType: type, sourceType: "payment", sourceId: payout.paymentId, sourceEventId: `wrong-debit-${payout.paymentId}`, idempotencyKey: `wrong-debit-${payout.paymentId}`, policyVersion: "test", currency: "NGN", description: "Wrong", occurredAt: now(),
    entries: [{ account: own(onDebt), direction: "debit", amount, memo: "Wrong" }, { account: isMove ? own(!onDebt) : account("platform", "neo", "courier_payable"), direction: "credit", amount, memo: "Wrong" }] });
}

for (const owner of ["merchant", "creator"] as const) {
  test(`a ${owner} debt that was taken off twice is raised to the ledger's amount, once`, async () => {
    const payout = await paidPayout(owner);
    await chargeback(payout, "lost", { amount: (await getPayment(db, payout.paymentId)).amount / 2 });
    const store = async (amount: number) => await db.execute("UPDATE settlement_negative_balances SET amount = $1 WHERE owner_type = $2 AND owner_id = $3", [amount, owner, payout.ownerId]);
    const debt = payout.amount / 2;
    await store(debt / 4);
    await sync(payout, db);
    assert.equal(await owedBack(payout), debt);
    await sync(payout, db);
    assert.equal(await count("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'settlement_debt.restored' AND entity_id = $1", `${owner}:${payout.ownerId}:NGN`), 1);
    await store(debt + 1);
    await sync(payout, db);
    assert.equal(await owedBack(payout), debt + 1, "a stored debt is never lowered");
  });

  test(`a lost chargeback that an earlier version saves during a ${owner} page view does not lose the debt`, async () => {
    for (const isCompleted of [false, true]) {
      const payout = await paidPayout(owner);
      const next = await openSale(payout);
      if (isCompleted) await complete(next.orderId);
      const debt = payout.amount / 2;
      await chargeback(payout, "lost", { amount: (await getPayment(db, payout.paymentId)).amount / 2 });
      await viewDuring(next, async (on) => await chargeback(next, "lost", { on }));
      assert.equal(await owedBack(next), 0, "the debt looks repaid with money that went back to the buyer");
      await sync(next, db);
      await sync(next, db);
      assert.equal(await owedBack(next), debt);
      assert.deepEqual(await balanceOf(next), { held: 0, available: 0, total: 0 });
      await assertBooks(next);
      const later = await openSale(payout);
      assert.equal(await owedBack(next), 0, "the next sale repays it");
      assert.equal((await balanceOf(later)).held, later.amount - debt);
    }
  });
}

/** A sale that repaid a debt and was then charged back in full, so none of its money is left. */
async function repaidThenLost(owner: "merchant" | "creator"): Promise<{ sale: Payout; debt: number }> {
  const first = await paidPayout(owner);
  await chargeback(first, "lost", { amount: (await getPayment(db, first.paymentId)).amount / 2 });
  const sale = await openSale(first);
  assert.equal(await owedBack(sale), 0, "the sale repays the debt");
  await chargeback(sale, "lost");
  return { sale, debt: first.amount / 2 };
}

for (const owner of ["merchant", "creator"] as const) {
  test(`a wrong debit on a sale that repaid a ${owner} debt is not charged to the owner`, async () => {
    // The last three look like entries that take money for a reason, but no provider event, transfer or repayment is on record.
    for (const type of ["wrong", "payment_chargeback", "payout_transfer", "negative_balance_recovery"]) {
      const { sale, debt } = await repaidThenLost(owner);
      assert.equal(await owedBack(sale), debt);
      await wrongDebit(sale, 5_00, { type });
      await sync(sale, db);
      await sync(sale, db);
      assert.deepEqual([type, await heldOf(sale), await owedBack(sale)], [type, -5_00, debt]);
    }
    const { sale, debt } = await repaidThenLost(owner);
    await wrongDebit(sale, 5_00, { type: "negative_balance_recovery", isMove: true });
    await sync(sale, db);
    assert.deepEqual([await heldOf(sale), await owedBack(sale)], [-5_00, debt], "a repayment that is not on record");
  });

  test(`a wrong debit next to a real overlap leaves the ${owner} debt to staff`, async () => {
    const payout = await paidPayout(owner);
    const next = await openSale(payout);
    await chargeback(payout, "lost", { amount: (await getPayment(db, payout.paymentId)).amount / 2 });
    await viewDuring(next, async (on) => await chargeback(next, "lost", { on }));
    await wrongDebit(next, 5_00);
    await sync(next, db);
    assert.deepEqual([await heldOf(next), await owedBack(next)], [-payout.amount / 2 - 5_00, 0]);
  });

  test(`a wrong entry on the ${owner} debt account does not raise the stored debt`, async () => {
    for (const isMove of [false, true]) {
      const { sale, debt } = await repaidThenLost(owner);
      await wrongDebit(sale, 5_00, { onDebt: true, isMove });
      await sync(sale, db);
      assert.equal(await owedBack(sale), debt);
    }
  });
}

for (const owner of ["merchant", "creator"] as const) {
  test(`an entry that makes a ${owner} debt and money for the same sale is not charged to the owner`, async () => {
    // The application writes all of these types, but it never makes a debt while money is left on the sale.
    for (const type of ["payment_chargeback", "payment_refund", "payment_reversal", "payout_transfer", "payable_shortage_correction"]) {
      const paid = await paidPayout(owner);
      const sale = await openSale(paid);
      await chargeback(sale, "lost");
      await wrongDebit(sale, 5_00, { type, onDebt: true, isMove: true });
      await sync(sale, db);
      assert.deepEqual([type, await owedBack(sale)], [type, 0]);
      const debt = paid.amount / 2;
      await chargeback(paid, "lost", { amount: (await getPayment(db, paid.paymentId)).amount / 2 });
      assert.equal(await owedBack(sale), debt, "a real debt is still recorded");
      await openSale(paid);
      const repaid = await db.queryOne<{ total: number }>("SELECT SUM(amount) AS total FROM settlement_recovery_allocations WHERE owner_type = $1 AND owner_id = $2", [owner, paid.ownerId]);
      assert.deepEqual([type, Number(repaid?.total), await owedBack(sale)], [type, debt, 0], "later sales repay only the real debt");
    }
  });
}

test("a transfer that an earlier version confirms during a page view does not lose the debt or lock the page", async () => {
  const first = await paidPayout("merchant");
  const sent = await openSale(first);
  await complete(sent.orderId);
  await readStatus(sent);
  await uncertainPayout(sent);
  await chargeback(sent, "opened");
  await chargeback(first, "lost", { amount: (await getPayment(db, first.paymentId)).amount / 2 });
  const [attempt] = await payoutTransferAttemptsForPayout(db, sent.id);
  await viewDuring(sent, async (on) => await resolvePayoutTransferManually(on, { attemptId: attempt!.id, actor: admin(sent), outcome: "paid", providerReference: "TRF_confirmed", note: "Provider dashboard shows it paid." }));
  await sync(sent, db);
  assert.equal(await owedBack(sent), first.amount / 2);
  await assertPagesLoad(sent);
  assert.deepEqual(await balanceOf(sent), { held: 0, available: 0, total: 0 });
  await assertBooks(sent);
  // The repayment has been returned, so it explains nothing any more.
  await wrongRelease(sent, 5_00);
  await assert.rejects(readStatus(sent), /Held settlement balance cannot be negative/);
});

test("money missing without a repayment to explain it is left for staff", async () => {
  const refunded = await openSale(await paidPayout("merchant"));
  await chargeback(refunded, "lost");
  await wrongDebit(refunded, 5_00);
  await sync(refunded, db);
  assert.deepEqual([await heldOf(refunded), await owedBack(refunded)], [-5_00, 0]);

  const first = await paidPayout("merchant");
  const next = await openSale(first);
  await chargeback(first, "lost", { amount: (await getPayment(db, first.paymentId)).amount / 2 });
  await viewDuring(next, async (on) => await chargeback(next, "lost", { on }));
  await sync(next, db);
  await wrongDebit(next, 5_00);
  await sync(next, db);
  assert.deepEqual([await heldOf(next), await owedBack(next)], [-5_00, first.amount / 2], "one repayment is returned only once");
});

test("a chargeback saved while a debt is raised is not lost", async () => {
  const payout = await paidPayout("merchant");
  const paid = (await getPayment(db, payout.paymentId)).amount;
  await chargeback(payout, "lost", { amount: paid / 2, caseId: "first" });
  await db.execute("UPDATE settlement_negative_balances SET amount = 0 WHERE owner_id = $1", [payout.ownerId]);
  let view: Promise<unknown> | undefined;
  await chargeback(payout, "lost", { amount: paid / 4, caseId: "second", on: beforeExecute(other, /UPDATE settlement_reserve_lots SET status = 'consumed'/, async () => {
    view = sync(payout, db);
    await isWaitingForRow();
  }) });
  assert.ok(view, "the page must open during the chargeback");
  await view;
  assert.equal(await owedBack(payout), payout.amount * 0.75);
  await assertBooks(payout);
});

/** A payout that was sent and confirmed. */
async function paidPayout(owner: "merchant" | "creator"): Promise<Payout> {
  const payout = await executablePayout(owner);
  await queue(payout);
  await deliver(payout);
  return payout;
}

/** An owner lost part of a paid sale, and their next sale, still open, repaid it. */
async function saleAfterDebt(owner: "merchant" | "creator", share = 0.5): Promise<{ payout: Payout; next: Payout; debt: number }> {
  const payout = await paidPayout(owner);
  const debt = payout.amount * share;
  await chargeback(payout, "lost", { amount: (await getPayment(db, payout.paymentId)).amount * share });
  assert.equal(await owedBack(payout), debt);
  const next = await openSale(payout, { isKnown: true });
  assert.equal(await owedBack(payout), 0);
  return { payout, next, debt };
}

/** Another paid, open sale of the same owner. A known sale already has its payout row. */
async function openSale(payout: Payout, options: { isKnown?: boolean } = { isKnown: true }): Promise<Payout> {
  const { orderId, paymentId } = await payForOrder(payout.sale, { isOpen: true });
  const sale = { ...payout, orderId, paymentId, id: "", calls: [] };
  if (options.isKnown) {
    await sync(sale, db);
    sale.id = (await db.queryOne<{ id: string }>("SELECT id FROM payouts WHERE order_id = $1 AND recipient_type = $2", [orderId, payout.ownerType]))!.id;
  }
  return sale;
}

async function sync(payout: Payout, on: AppDatabase): Promise<void> {
  if (payout.ownerType === "merchant") await payoutLedgerForMerchant(on, payout.ownerId);
  else await creatorPayoutsForCreator(on, payout.ownerId);
}

/** Posts the full release on its own, which is all an earlier version did. */
async function overRelease(payout: Payout): Promise<void> {
  await ensurePaymentSettlement(db, { order: await getOrder(db, payout.orderId), payment: await getPayment(db, payout.paymentId), releaseState: "releasable" });
}

/** Moves money from held to available without a reason, or back when the amount is negative. */
async function wrongRelease(payout: Payout, amount: number): Promise<void> {
  const account = (state: "held" | "available") => ({ ownerType: "merchant" as const, ownerId: payout.ownerId, accountCode: `merchant_payable_${state}`, accountClass: "liability" as const, normalSide: "credit" as const, currency: "NGN" as const });
  await postJournalTransaction(db, { transactionType: "payable_release", sourceType: "payment", sourceId: payout.paymentId, sourceEventId: `wrong-${payout.paymentId}`, idempotencyKey: `wrong-${payout.paymentId}`, policyVersion: "platform-collected-ngn-v1", currency: "NGN", description: "Wrong release.", occurredAt: now(),
    entries: [{ account: account("held"), direction: amount > 0 ? "debit" : "credit", amount: Math.abs(amount), memo: "Wrong" }, { account: account("available"), direction: amount > 0 ? "credit" : "debit", amount: Math.abs(amount), memo: "Wrong" }] });
}

/** The same database, except that the first read that matches returns old rows. */
function replaceRead(target: AppDatabase, statement: RegExp, rows: unknown[]): AppDatabase {
  let pending = true;
  const wrapped: AppDatabase = {
    ...intercept(target, /(?!)/, async () => undefined),
    query: async <T extends Record<string, unknown>>(sql: string, params?: Parameters<AppDatabase["query"]>[1]) => {
      if (!pending || !statement.test(sql)) return await target.query<T>(sql, params);
      pending = false;
      return rows as T[];
    },
    transaction: (work, options) => target.transaction(() => work(wrapped), options),
  };
  return wrapped;
}

async function balanceOf(payout: Payout) {
  return await recipientSettlementBalance(db, { paymentId: payout.paymentId, recipientType: payout.ownerType, recipientId: payout.ownerId, currency: "NGN" });
}
async function heldOf(payout: Payout): Promise<number> {
  return Number((await accountTotals(payout)).find((row) => row.source_id === payout.paymentId && row.account_code.endsWith("_held"))?.total ?? 0);
}
async function accountTotals(payout: Payout) {
  return await db.query<{ source_id: string; account_code: string; total: number }>(
    `SELECT t.source_id, a.account_code, SUM(CASE WHEN e.direction = a.normal_side THEN e.amount ELSE -e.amount END) AS total
     FROM financial_journal_entries e INNER JOIN financial_accounts a ON a.id = e.account_id INNER JOIN financial_journal_transactions t ON t.id = e.journal_transaction_id
     WHERE a.owner_type = $1 AND a.owner_id = $2 GROUP BY t.source_id, a.account_code`, [payout.ownerType, payout.ownerId]);
}

/** Every journal balances, no payment owes a negative amount, and the owner's debt is the same in both places it is kept. */
async function assertBooks(payout: Payout): Promise<void> {
  assert.equal(await count(
    `SELECT COUNT(*) AS count FROM (SELECT t.id FROM financial_journal_transactions t LEFT JOIN financial_journal_entries e ON e.journal_transaction_id = t.id
     GROUP BY t.id HAVING COALESCE(SUM(CASE WHEN e.direction = 'debit' THEN e.amount ELSE -e.amount END), 0) <> 0 OR t.debit_total <> t.credit_total) wrong`), 0);
  const totals = await accountTotals(payout);
  assert.deepEqual(totals.filter((row) => /_payable_/.test(row.account_code) && row.total < 0), []);
  assert.equal(totals.filter((row) => /_recovery_receivable$/.test(row.account_code)).reduce((sum, row) => sum + row.total, 0), await owedBack(payout));
}

/** True once the other connection waits for something this one holds. */
async function isWaitingForRow(): Promise<boolean> {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
    if (await other.queryOne("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' LIMIT 1")) return true;
    await new Promise((done) => setTimeout(done, 10));
  }
  return false;
}

async function complete(orderId: string, on: AppDatabase = db): Promise<void> {
  for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const) {
    await transitionOrderStatus(on, orderId, status, { actorType: "system", actorId: "payout-stranded-test" });
  }
}

type Payout = Awaited<ReturnType<typeof executablePayout>>;

async function finishNeverSent(payout: Payout, result: "won" | "lost") {
  await chargeback(payout, result);
  if (result === "lost") {
    await assertMoney(payout, { payout: "held", attempts: ["cancelled"], commands: ["cancelled"], sent: 0, order: "refunded" });
    await assertNoSecondAttempt(payout, /current status is held/, /not waiting for operations/);
    return;
  }
  assert.equal((await deliver(payout)).outbox, undefined, "winning sends nothing");
  assert.equal(await readStatus(payout), "eligible");
  await assertMoney(payout, { payout: "eligible", attempts: ["cancelled"], commands: ["cancelled"], sent: 0, order: "completed" });
  await queue(payout);
  assert.equal((await queue(payout)).duplicate, true);
  await deliver(payout);
  assert.deepEqual(payout.calls, [`payout:${payout.id}:transfer:v2`]);
  await assertMoney(payout, { payout: "paid", attempts: ["cancelled", "paid"], commands: ["cancelled", "completed"], sent: 1, order: "completed" });
  await assertNoSecondAttempt(payout);
}

async function finishSentOnce(payout: Payout, result: "won" | "lost") {
  await assertMoney(payout, {
    payout: "paid", attempts: ["paid"], commands: ["completed"], sent: 1,
    order: result === "won" ? "completed" : "refunded", recovery: result === "lost" ? payout.amount : 0,
  });
  await assertNoSecondAttempt(payout);
}

/** Checks every stored state, the money and both seller pages. `owed` is what the ledger still owes the owner. */
async function assertMoney(payout: Payout, expected: { payout: string; attempts: string[]; commands: string[]; sent: number; order?: string; owed?: number; recovery?: number }) {
  await assertPagesLoad(payout);
  const attempts = await payoutTransferAttemptsForPayout(payout.db, payout.id);
  const stored = await payout.db.queryOne<{ status: string }>("SELECT status FROM payouts WHERE id = $1", [payout.id]);
  assert.deepEqual({
    payout: stored!.status,
    attempts: attempts.map((attempt) => attempt.status),
    commands: await Promise.all(attempts.map(async (attempt) => (await getOutboxCommand(payout.db, attempt.outboxCommandId!)).status)),
    sent: payout.calls.length,
  }, { payout: expected.payout, attempts: expected.attempts, commands: expected.commands, sent: expected.sent });
  assert.ok((PAYOUT_STATUSES as readonly string[]).includes(stored!.status));
  if (expected.order) assert.equal((await getOrder(payout.db, payout.orderId)).status, expected.order);

  const paid = expected.payout === "paid";
  const lost = (await getPayment(payout.db, payout.paymentId)).status === "refunded";
  const balance = await recipientSettlementBalance(payout.db, { paymentId: payout.paymentId, recipientType: payout.ownerType, recipientId: payout.ownerId, currency: "NGN" });
  if ((await getPayment(payout.db, payout.paymentId)).status !== "partially_refunded") {
    assert.equal(balance.total, expected.owed ?? (paid || lost ? 0 : payout.amount), "money still owed to the owner");
    assert.equal(await owedBack(payout), expected.recovery ?? (paid && lost ? payout.amount : 0), "money to recover from the owner");
  } else {
    assert.equal(balance.total, 0);
    assert.equal(await owedBack(payout), expected.recovery);
  }
  assert.deepEqual((await payout.db.query<{ amount: number }>("SELECT debit_total AS amount FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer' AND source_id = $1", [payout.paymentId])).map((row) => row.amount), paid ? [payout.amount] : [], "one payout journal per paid payout");
  const unbalanced = await payout.db.query(
    `SELECT t.id FROM financial_journal_transactions t LEFT JOIN financial_journal_entries e ON e.journal_transaction_id = t.id
     GROUP BY t.id, t.debit_total, t.credit_total
     HAVING COALESCE(SUM(e.amount) FILTER (WHERE e.direction = 'debit'), 0) <> COALESCE(SUM(e.amount) FILTER (WHERE e.direction = 'credit'), 0) OR t.debit_total <> t.credit_total`,
  );
  assert.deepEqual(unbalanced, [], "every journal balances");
  assert.ok(Number.isSafeInteger(await platformClearingBalance(payout.db, "NGN")));
}

/** The seller's summary and page both load, and no stored status is unknown to the application. */
async function assertPagesLoad(payout: Payout) {
  if (payout.ownerType !== "merchant") {
    await creatorPayoutForOrder(payout.db, payout.orderId);
    return;
  }
  const snapshot = await merchantPayoutReadSnapshot(payout.db, payout.ownerId);
  assert.ok(snapshot.itemCount >= 1);
  const page = await getSellerPayoutsPage(payout.db, { merchant: await getMerchant(payout.db, payout.ownerId), user: await getUser(payout.db, payout.userId) }, { transfersEnabled: true });
  assert.match(renderSellerPayoutsPage(page), /Payout ledger/);
}

/** Neither the owner nor staff can start another transfer, and trying changes nothing. */
async function assertNoSecondAttempt(payout: Payout, queueError = /may have reached the provider|already been paid/, reopenError = /may have reached the provider|active transfer attempt|not waiting for operations/) {
  const before = { calls: payout.calls.length, attempts: (await payoutTransferAttemptsForPayout(payout.db, payout.id)).map((attempt) => [attempt.id, attempt.status]) };
  const queued = await settle(queue(payout));
  if (queued.value) assert.equal(queued.value.duplicate, true);
  else assert.match(String(queued.error), queueError);
  await assert.rejects(reopenPayoutTransfer(payout.db, { payoutId: payout.id, actor: admin(payout), note: "Send it again." }), reopenError);
  assert.deepEqual({ calls: payout.calls.length, attempts: (await payoutTransferAttemptsForPayout(payout.db, payout.id)).map((attempt) => [attempt.id, attempt.status]) }, before);
}

async function queue(payout: Payout, options: { on?: AppDatabase; actor?: { actorType: "user" | "admin"; actorId: string }; transfersEnabled?: boolean } = {}) {
  return await queuePayoutTransfer(options.on ?? payout.db, { actor: options.actor ?? ownerOf(payout), payoutId: payout.id, provider: createMockPayoutProvider(), transfersEnabled: options.transfersEnabled ?? true });
}

type Send = () => Promise<{ providerReference: string; status: "pending" | "succeeded" }>;

/** Runs one worker turn. `payout.calls` records every provider call, including one that throws. */
async function deliver(payout: Payout, options: { on?: AppDatabase; at?: string; call?: (send: Send) => ReturnType<Send>; count?: boolean; afterClaim?: () => Promise<void>; transfersEnabled?: boolean; secret?: string; providerName?: string } = {}) {
  const on = options.on ?? payout.db;
  const base = createMockPayoutProvider();
  const runtime = createRuntimeWorkerHandlers(on, {
    whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", paymentRefundsEnabled: false, logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true,
    payoutTransfersEnabled: options.transfersEnabled ?? true, payoutEncryptionSecret: options.secret ?? SECRET,
    payoutProvider: { ...base, name: options.providerName ?? base.name, async createTransfer(input) {
      if (options.count !== false) payout.calls.push(input.idempotencyKey);
      const send: Send = async () => ({ providerReference: reference(input.idempotencyKey), status: "succeeded" });
      return options.call ? await options.call(send) : await send();
    } },
  });
  const turn = await runDurableWorkerOnce(on, { ...runtime, async outbox(command) {
    await options.afterClaim?.();
    return await runtime.outbox(command);
  } }, { workerId: `payout-${crypto.randomUUID()}`, now: options.at });
  if (turn.outbox) assert.equal(turn.outbox.aggregateId, payout.id, "the worker must have run this payout's command");
  return turn;
}

/** A transfer whose provider call timed out. */
async function uncertainPayout(ready?: Payout): Promise<Payout> {
  const payout = ready ?? await executablePayout();
  await queue(payout);
  await deliver(payout, { call: async () => { throw new AmbiguousProviderError("Provider timed out after the request was sent."); } });
  return payout;
}

/** A transfer the kill switch stopped before the provider. */
async function stoppedPayout(owner: "merchant" | "creator" = "merchant"): Promise<Payout> {
  const payout = await executablePayout(owner);
  await queue(payout);
  await deliver(payout, { transfersEnabled: false });
  await assertMoney(payout, { payout: "failed", attempts: ["failed"], commands: ["dead_letter"], sent: 0 });
  return payout;
}

async function providerCallback(payout: Payout, status: "pending" | "succeeded" | "failed", options: { on?: AppDatabase; key?: string; runOutbox?: boolean } = {}) {
  const on = options.on ?? payout.db;
  const provider = createMockPayoutProvider();
  const idempotencyKey = options.key ?? (await payoutTransferAttemptsForPayout(payout.db, payout.id)).at(-1)!.idempotencyKey;
  const rawBody = JSON.stringify({ eventId: crypto.randomUUID(), status, idempotencyKey, providerReference: reference(idempotencyKey), amount: payout.amount, currency: "NGN", occurredAt: now() });
  await receivePayoutCallback(on, { provider, rawBody, signature: provider.callbackSignature(rawBody) });
  if (options.runOutbox === false) await payout.db.execute("UPDATE outbox_commands SET next_attempt_at = '2999-01-01T00:00:00.000Z' WHERE aggregate_id = $1 AND status = 'pending'", [payout.id]);
  const turn = await deliver(payout, { on });
  assert.equal(turn.inbox?.status, "completed", turn.inbox?.errorMessage ?? "inbox event did not complete");
  if (options.runOutbox === false) await payout.db.execute("UPDATE outbox_commands SET next_attempt_at = created_at WHERE aggregate_id = $1 AND status = 'pending'", [payout.id]);
}

async function chargeback(payout: Payout, status: "opened" | "won" | "lost", options: { on?: AppDatabase; caseId?: string; amount?: number } = {}) {
  const payment = await getPayment(payout.db, payout.paymentId);
  const result = await processPaymentAdjustmentEvent(options.on ?? payout.db, { provider: "mock", event: {
    kind: "adjustment", eventId: `${status}-${crypto.randomUUID()}`, providerReference: payment.providerReference!, providerCaseReference: caseReference(payout, options.caseId),
    adjustmentType: "chargeback", status, amount: options.amount ?? payment.amount, currency: "NGN", occurredAt: now(), rawPayload: { synthetic: true },
  } });
  assert.equal(result.outcome, status === "opened" ? "observed" : "applied");
  return result;
}

function caseReference(payout: Payout, caseId = "case"): string { return `${caseId}-${payout.paymentId}`; }
function reference(idempotencyKey: string): string { return `TRF_${idempotencyKey}`; }
function now(): string { return new Date().toISOString(); }
function admin(payout: Payout) { return { actorType: "admin" as const, actorId: payout.adminId }; }
function ownerOf(payout: Payout) { return { actorType: "user" as const, actorId: payout.userId }; }
async function owedBack(payout: Payout): Promise<number> {
  return (await settlementNegativeBalance(payout.db, { ownerType: payout.ownerType, ownerId: payout.ownerId, currency: "NGN" })).amount;
}
async function count(sql: string, ...values: string[]): Promise<number> { return Number((await db.queryOne<{ count: number }>(sql, values))!.count); }
async function settle<T>(work: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return await work.then((value) => ({ value }), (error: unknown) => ({ error }));
}

/** Reads the payout the way its owner's page does, which applies the normal eligibility rules. */
async function readStatus(payout: Payout): Promise<string> {
  if (payout.ownerType === "merchant") await payoutLedgerForMerchant(payout.db, payout.ownerId);
  else await creatorPayoutForOrder(payout.db, payout.orderId);
  return (await getPayout(payout.db, payout.id)).status;
}

function intercept(target: AppDatabase, statement: RegExp, action: () => Promise<unknown>): AppDatabase {
  let pending = true;
  const reached = async (sql: string) => {
    if (!pending || !statement.test(sql)) return;
    pending = false;
    await action();
  };
  const wrapped: AppDatabase = {
    dialect: target.dialect,
    query: async (sql, params) => { await reached(sql); return await target.query(sql, params); },
    queryOne: async (sql, params) => { await reached(sql); return await target.queryOne(sql, params); },
    execute: async (sql, params) => { await reached(sql); return await target.execute(sql, params); },
    transaction: (work, options) => target.transaction(() => work(wrapped), options),
    withAdvisoryLock: (key, work) => target.withAdvisoryLock(key, work),
    close: () => target.close(),
  };
  return wrapped;
}
function counted(target: AppDatabase, statements: { count: number }): AppDatabase {
  const wrapped: AppDatabase = {
    dialect: target.dialect,
    query: async (sql, params) => { statements.count += 1; return await target.query(sql, params); },
    queryOne: async (sql, params) => { statements.count += 1; return await target.queryOne(sql, params); },
    execute: async (sql, params) => { statements.count += 1; return await target.execute(sql, params); },
    transaction: (work, options) => target.transaction(() => work(wrapped), options),
    withAdvisoryLock: (key, work) => target.withAdvisoryLock(key, work),
    close: () => target.close(),
  };
  return wrapped;
}
function beforeExecute(target: AppDatabase, statement: RegExp, action: () => Promise<unknown>): AppDatabase { return intercept(target, statement, action); }
function failOn(target: AppDatabase, statement: RegExp): AppDatabase { return intercept(target, statement, async () => { throw new Error("forced failure"); }); }

async function isWaitingForPayment(payout: Payout): Promise<boolean> {
  const watcher = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  try {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
      if (await watcher.queryOne("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = (hashtext($1)::bigint & 4294967295)::oid", [`payment-adjustment:${payout.paymentId}`])) return true;
      await new Promise((done) => setTimeout(done, 10));
    }
    return false;
  } finally {
    await watcher.close();
  }
}

async function columns(table: string): Promise<string[]> {
  return (await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND is_nullable = 'NO' ORDER BY ordinal_position", [schema, table])).map((row) => row.column_name);
}
function returnCaseValue(column: string): string {
  return ({ id: `'${crypto.randomUUID()}'`, order_id: "id", buyer_id: "buyer_id", merchant_id: "merchant_id", type: "'damaged'", status: "'opened'", evidence_urls_json: "'[]'" } as Record<string, string>)[column]
    ?? (column.endsWith("_at") ? "updated_at" : "'test'");
}

function webEnv(): RuntimeEnv {
  return {
    APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: postgresUrl, RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, AUTH_SESSION_SECRET: SECRET, PAYOUT_TRANSFERS_ENABLED: true,
  };
}

function uniquePhone(prefix: string): string {
  return `+234${prefix}${crypto.randomUUID().replace(/\D/g, "").padEnd(8, "0").slice(0, 8)}`;
}

type Sale = { db: AppDatabase; buyerId: string; merchantId: string; storeId: string; variantId: string; linkId?: string };

async function payForOrder(sale: Sale, options: { isOpen?: boolean } = {}): Promise<{ orderId: string; paymentId: string }> {
  const actor = { actorType: "user" as const, actorId: sale.buyerId };
  const order = await createOrderFromVariant(sale.db, { buyerId: sale.buyerId, merchantId: sale.merchantId, storeId: sale.storeId, productVariantId: sale.variantId, quantity: 1, actor });
  if (sale.linkId) await attributeOrderToAffiliateLink(sale.db, { actor, affiliateLinkId: sale.linkId, orderId: order.id, buyerId: sale.buyerId });
  const initiated = await initiatePayment(sale.db, { orderId: order.id, actor });
  const confirmed = await processPaymentWebhook(sale.db, { payload: { eventId: `paid-${order.id}`, providerReference: initiated.providerReference, status: "confirmed", confirmedAt: now() } });
  if (!options.isOpen) await complete(order.id, sale.db);
  return { orderId: order.id, paymentId: confirmed.payment.id };
}

/** A completed order whose merchant or creator payout is eligible, with an approved recipient. */
async function executablePayout(ownerType: "merchant" | "creator" = "merchant", on: AppDatabase = db) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const buyer = await createUser(on, { phoneNumber: uniquePhone("80"), roles: ["buyer"] });
  const seller = await createUser(on, { phoneNumber: uniquePhone("81"), roles: ["merchant_owner"] });
  const staff = await createUser(on, { phoneNumber: uniquePhone("82"), roles: ["ops_admin"] });
  const merchant = await createMerchant(on, { ownerUserId: seller.id, businessName: `Payout Store ${suffix}`, category: "home", whatsappNumber: seller.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(on, { merchantId: merchant.id, name: `Payout Store ${suffix}`, slug: `payout-${suffix}` });
  const product = await createProduct(on, { storeId: store.id, title: "Payout Kettle", category: "home", basePrice: 10_000_00 });
  const variant = await createProductVariant(on, { productId: product.id, sku: `PAY-${suffix}`, name: "Default", price: 10_000_00, initialStock: 6 });
  await publishProduct(on, product.id);
  const sale: Sale = { db: on, buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, variantId: variant.id };
  let owner = { id: merchant.id, userId: seller.id };
  if (ownerType === "creator") {
    const user = await createUser(on, { phoneNumber: uniquePhone("83"), roles: ["buyer"] });
    const creator = await createCreatorProfile(on, { actor: { actorType: "user", actorId: user.id }, displayName: "Payout Creator", handle: `payout-${suffix}`, userId: user.id });
    await updateCreatorVerificationStatus(on, { actor: { actorType: "admin", actorId: staff.id }, creatorId: creator.id, status: "verified" });
    const actor = { actorType: "user" as const, actorId: seller.id };
    const campaign = await createAffiliateCampaign(on, { actor, merchantId: merchant.id, title: "Payout campaign", productIds: [product.id], commissionType: "fixed", commissionValue: 1_000_00 });
    sale.linkId = (await createAffiliateLink(on, { actor, campaignId: campaign.id, creatorId: creator.id, code: `payout-${suffix}` })).id;
    owner = { id: creator.id, userId: user.id };
  }
  const { orderId, paymentId } = await payForOrder(sale);
  const payout = ownerType === "merchant" ? (await payoutLedgerForMerchant(on, merchant.id)).items[0]!.payout : (await creatorPayoutForOrder(on, orderId))!;
  assert.equal(payout.status, "eligible");
  const provider = createMockPayoutProvider();
  const verification = { actor: { actorType: "user" as const, actorId: owner.userId }, encryptionSecret: SECRET, ownerId: owner.id, ownerType, provider };
  const { attempt } = await startPayoutVerification(on, { ...verification, callbackUrl: "https://app.example.test/payout-verification", consent: true, source: "web" });
  await refreshPayoutVerification(on, { ...verification, attemptId: attempt.id });
  await reviewPayoutVerification(on, { actor: { actorType: "admin", actorId: staff.id }, attemptId: attempt.id, decision: "approve", notes: "Recipient approved.", ownerId: owner.id, ownerType });
  return { db: on, sale, id: payout.id, amount: payout.amount, ownerType, ownerId: owner.id, userId: owner.userId, buyerId: buyer.id, adminId: staff.id, orderId, paymentId, verificationAttemptId: attempt.id, calls: [] as string[] };
}

for (const owner of ["merchant", "creator"] as const) {
  test(`a second partial loss before the payout write never offers the first balance to the ${owner}`, async () => {
    const payout = await executablePayout(owner);
    await loseHalf(payout);
    const initial = await balanceOf(payout);
    let changed = false;
    await sync(payout, beforeExecute(db, /SELECT status FROM payments WHERE id = \$1 FOR SHARE/, async () => {
      await chargeback(payout, "lost", { on: other, caseId: "second", amount: 1_000_00 });
      changed = true;
    }));
    assert.ok(changed);
    const current = await balanceOf(payout);
    assert.ok(current.available > 0 && current.available < initial.available);
    const stored = await getPayout(db, payout.id);
    assert.ok(stored.status !== "eligible" || stored.amount === current.available);
    await sync(payout, db);
    assert.equal((await getPayout(db, payout.id)).amount, current.available);
  });
}
