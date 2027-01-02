import "./support/block-network";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { attributeOrderToAffiliateLink, createAffiliateCampaign, createAffiliateLink } from "../src/commerce/affiliates";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createCreatorProfile, updateCreatorVerificationStatus } from "../src/commerce/creators";
import { openDatabase, openTestDatabase, testPostgresDatabaseUrl, runMigrations, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError, getOutboxCommand, replayOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { platformClearingBalance, recipientSettlementBalance, reverseJournalTransaction } from "../src/shared/finance/ledger";
import { reconcileFinancialPeriod } from "../src/shared/finance/reconciliation";
import { BuyerOrderRemedyError, createOrderFromVariant, getOrder, requestOrderRefundByBuyer, transitionOrderStatus } from "../src/commerce/orders";
import { getPayment, initiatePayment, mockPaymentProvider, processPaymentWebhook } from "../src/shared/payments";
import { processPaymentAdjustmentEvent, queuePaymentRefund } from "../src/commerce/payment-adjustments";
import { operationsConvergenceCases, runOperationsConvergenceScan } from "../src/shared/operations/convergence-scanner";
import { getPayoutTransferAttempt, queuePayoutTransfer } from "../src/shared/payout-execution";
import { payoutReconciliationOperationsPage, pollPayoutTransferAttempt, refreshPayoutProviderBalance, resolvePayoutTransferManually } from "../src/shared/payout-reconciliation";
import { createMockPayoutProvider, createPaystackPayoutProvider, PayoutTransferRejectedError } from "../src/shared/payout-provider";
import { observePayoutProvider } from "../src/shared/provider-operations";
import { createQueueTelemetryWriter } from "../src/shared/queue-observability";
import { refreshPayoutVerification, reviewPayoutVerification, startPayoutVerification } from "../src/shared/payout-verification";
import { creatorPayoutForOrder, getPayout, payoutLedgerForMerchant } from "../src/commerce/payouts";
import { createRuntimeWorkerHandlers, receivePayoutCallback, reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const SECRET = "payout-execution-test-secret";

test("queues one outbox-only merchant transfer, posts the paid journal, and queues the owner notification", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true, notificationProvider: "mock", traceId: "payout-success" });
    const duplicate = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true, notificationProvider: "mock", traceId: "payout-success-repeat" });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.attempt.id, queued.attempt.id);
    assert.equal((await getPayout(db, fixture.payoutId)).status, "processing");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type = 'payout_transfer'"))?.count, 1);
    const storedPayload = (await db.queryOne<{ canonical_payload_json: string }>("SELECT canonical_payload_json FROM outbox_commands WHERE id = $1", [queued.command.id]))?.canonical_payload_json ?? "";
    assert.doesNotMatch(storedPayload, /recipientReference|RCP_mock/);

    await runDurableWorkerOnce(db, handlers(db, fixture.provider), { workerId: "payout-worker" });
    const paidAttempt = await getPayoutTransferAttempt(db, queued.attempt.id);
    assert.equal(paidAttempt.status, "paid");
    assert.equal(paidAttempt.notificationStatus, "queued");
    assert.equal((await getPayout(db, fixture.payoutId)).status, "paid");
    assert.equal(fixture.provider.transfers.length, 1);
    assert.deepEqual(await recipientSettlementBalance(db, { paymentId: fixture.paymentId, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" }), { held: 0, available: 0, total: 0 });
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer'"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_type = 'payout_owner'"))?.count, 1);
    const notification = await getOutboxCommand<{ message: { body: string } }>(db, paidAttempt.notificationCommandId!);
    assert.match(notification.payload.message.body, /^Payout completed\. ₦/);
    await runDurableWorkerOnce(db, handlers(db, fixture.provider), { workerId: "notification-worker" });
    assert.equal((await getOutboxCommand(db, paidAttempt.notificationCommandId!)).status, "completed");
    await assert.rejects(() => queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true }), /already been paid/);
  });
});

test("provider acceptance alone leaves a payout reconciling with no paid journal", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const provider = createMockPayoutProvider({ transfer: async () => ({ providerReference: "paystack-queued-reference", status: "pending" }) });
    // Preserve the recipient/provider binding created by the fixture while changing
    // only the delivery outcome contract.
    Object.assign(provider, { name: fixture.provider.name });
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider, transfersEnabled: true });
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "payout-pending-worker" });
    const attempt = await getPayoutTransferAttempt(db, queued.attempt.id);
    assert.equal(attempt.status, "reconciling");
    assert.equal(attempt.providerReference, "paystack-queued-reference");
    assert.equal((await getPayout(db, fixture.payoutId)).status, "processing");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer'"))?.count, 0);
    assert.equal((await getOutboxCommand(db, queued.command.id)).status, "completed");
  });
});

test("blocks payout queuing while a critical financial reconciliation case is unresolved", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const clearing = await platformClearingBalance(db, "NGN");
    await reconcileFinancialPeriod(db, {
      actor: { actorType: "system", actorId: "financial-reconciliation-worker" },
      environment: "production-lagos-1",
      provider: "mock-payments",
      currency: "NGN",
      periodStart: "2026-07-15T00:00:00.000Z",
      periodEnd: "2026-07-16T00:00:00.000Z",
      providerOpeningBalance: 0,
      providerMovementTotal: clearing - 1,
      providerClosingBalance: clearing - 1,
      providerReference: "PAYOUT-BLOCK-QUEUE",
      operationsOwnerId: fixture.adminId,
      evidence: { drill: true },
    });
    await assert.rejects(
      () => queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true }),
      /financial reconciliation divergence/i,
    );
    assert.equal(fixture.provider.transfers.length, 0);
  });
});

test("blocks queued payout delivery when a critical divergence opens before the worker runs", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true });
    const clearing = await platformClearingBalance(db, "NGN");
    await reconcileFinancialPeriod(db, {
      actor: { actorType: "system", actorId: "financial-reconciliation-worker" },
      environment: "production-lagos-1",
      provider: "mock-payments",
      currency: "NGN",
      periodStart: "2026-07-15T00:00:00.000Z",
      periodEnd: "2026-07-16T00:00:00.000Z",
      providerOpeningBalance: 0,
      providerMovementTotal: clearing - 1,
      providerClosingBalance: clearing - 1,
      providerReference: "PAYOUT-BLOCK-DELIVERY",
      operationsOwnerId: fixture.adminId,
      evidence: { drill: true },
    });
    const result = await runDurableWorkerOnce(db, handlers(db, fixture.provider), { workerId: "financial-divergence-worker" });
    assert.equal(result.outbox?.status, "dead_letter");
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "failed");
    assert.equal(fixture.provider.transfers.length, 0);
  });
});

test("recovers provider success after a local worker crash without creating a second transfer", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true, traceId: "payout-crash" });
    const first = await runDurableWorkerOnce(db, handlers(db, fixture.provider), { workerId: "crashing-worker", afterHandler(kind) { if (kind === "outbox") throw new Error("local crash after payout persistence"); } });
    assert.equal(first.outbox?.status, "dead_letter");
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "paid");
    assert.equal(fixture.provider.transfers.length, 1);
    await assert.rejects(() => replayOutboxCommand(db, queued.command.id, { actorType: "admin", actorId: fixture.adminId }), /fresh provider not-found check/);
    const paid = await getPayoutTransferAttempt(db, queued.attempt.id);
    const rawBody = payoutCallback({ eventId: "payout-crash-recovery", status: "succeeded", providerReference: paid.providerReference!, idempotencyKey: paid.idempotencyKey, amount: paid.amount });
    await receivePayoutCallback(db, { provider: fixture.provider, rawBody, signature: fixture.provider.callbackSignature(rawBody) });
    const recovered = await runDurableWorkerOnce(db, handlers(db, fixture.provider), { workerId: "recovery-worker" });
    assert.equal(recovered.inbox?.status, "completed");
    assert.equal((await getOutboxCommand(db, queued.command.id)).status, "completed");
    assert.equal(fixture.provider.transfers.length, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_events WHERE payout_transfer_attempt_id = $1 AND status = 'paid'", [queued.attempt.id]))?.count, 1);
  });
});

test("buyer refund cancels only a provably undelivered payout command under the shared locks", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true });
    await db.execute("UPDATE orders SET status = 'paid', updated_at = $1 WHERE id = $2", [new Date().toISOString(), fixture.orderId]);

    const refund = await requestOrderRefundByBuyer(db, {
      orderId: fixture.orderId,
      buyerId: fixture.buyerId,
      expectedOrderStatus: "paid",
      expectedPaymentId: fixture.paymentId,
      expectedPaymentStatus: "confirmed",
      reason: "Refund before payout delivery",
    });

    assert.equal(refund.order.status, "refund_requested");
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "cancelled");
    assert.equal((await getOutboxCommand(db, queued.command.id)).status, "cancelled");
    const heldPayout = await db.queryOne<{ status: string; amount: number }>("SELECT status, amount FROM payouts WHERE id = $1", [fixture.payoutId]);
    assert.equal(heldPayout?.status, "held");
    assert.equal(heldPayout?.amount, 0);
    assert.equal(fixture.provider.transfers.length, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_events WHERE payout_transfer_attempt_id = $1 AND status = 'cancelled'", [queued.attempt.id]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'payout_transfer_attempt' AND entity_id = $1 AND action = 'payout.transfer_cancelled_for_refund'", [queued.attempt.id]))?.count, 1);
  });
});

test("buyer refund fails closed for claimed, reconciling, and paid payout transfers", async () => {
  for (const state of ["processing", "reconciling", "paid"] as const) {
    await withExecutablePayout(async (db, fixture) => {
      const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true });
      if (state === "paid") {
        await runDurableWorkerOnce(db, handlers(db, fixture.provider), { workerId: "refund-paid-state" });
      } else {
        await db.execute(
          `UPDATE payout_transfer_attempts SET status = $1, provider_reference = $2, started_at = $3, updated_at = $4 WHERE id = $5`,
          [state, state === "reconciling" ? "TRF_ambiguous" : null, new Date().toISOString(), new Date().toISOString(), queued.attempt.id],
        );
        await db.execute(
          `UPDATE outbox_commands SET status = $1, attempts = 1, reconciliation_status = $2, provider_reference = $3, lease_owner = $4, updated_at = $5 WHERE id = $6`,
          [state, state === "reconciling" ? "pending" : "none", state === "reconciling" ? "TRF_ambiguous" : null, state === "processing" ? "payout-worker" : null, new Date().toISOString(), queued.command.id],
        );
      }
      await db.execute("UPDATE orders SET status = 'paid', updated_at = $1 WHERE id = $2", [new Date().toISOString(), fixture.orderId]);
      const before = {
        order: await getOrder(db, fixture.orderId),
        attempt: await getPayoutTransferAttempt(db, queued.attempt.id),
        payout: await getPayout(db, fixture.payoutId),
      };

      await assert.rejects(
        () => requestOrderRefundByBuyer(db, {
          orderId: fixture.orderId,
          buyerId: fixture.buyerId,
          expectedOrderStatus: "paid",
          expectedPaymentId: fixture.paymentId,
          expectedPaymentStatus: "confirmed",
          reason: `Refund during ${state} payout`,
        }),
        (error) => error instanceof BuyerOrderRemedyError && error.code === "state_changed" && /reconciliation|required/i.test(error.message),
      );

      assert.equal((await getOrder(db, fixture.orderId)).status, before.order.status);
      assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, before.attempt.status);
      assert.equal((await getPayout(db, fixture.payoutId)).status, before.payout.status);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'order' AND entity_id = $1 AND action = 'order.refund_requested_by_buyer'", [fixture.orderId]))?.count, 0);
    });
  }
});

test("reconciles an ambiguous timeout through later evidence for the stable key", async () => {
  await withExecutablePayout(async (db, fixture) => {
    let calls = 0;
    const provider = createMockPayoutProvider({ transfer(input) {
      calls += 1;
      throw new AmbiguousProviderError("Provider timeout after accepting transfer.", `TRF_later_${input.idempotencyKey}`);
    } });
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider, transfersEnabled: true, traceId: "payout-ambiguous" });
    const first = await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "ambiguous-worker" });
    assert.equal(first.outbox?.status, "reconciling");
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "reconciling");
    assert.equal((await getPayout(db, fixture.payoutId)).status, "processing");
    await assert.rejects(
      () => reconcileProviderCommandSucceeded(db, queued.command.id, { actor: { actorType: "admin", actorId: fixture.adminId }, providerReference: "TRF_unverified", note: "Unsafe manual claim." }),
      /signed callback and evidence flow in Phase 3B\.5/,
    );
    await assert.rejects(() => replayOutboxCommand(db, queued.command.id, { actorType: "admin", actorId: fixture.adminId }), /fresh provider not-found check/);
    const poll = await pollPayoutTransferAttempt(db, { actor: { actorType: "admin", actorId: fixture.adminId }, attemptId: queued.attempt.id, provider, note: "Provider stable-key lookup returned no transfer." });
    assert.equal(poll.evidence.providerStatus, "not_found");
    const callback = payoutCallback({ eventId: "payout-later-success", status: "succeeded", providerReference: `TRF_later_${queued.attempt.idempotencyKey}`, idempotencyKey: queued.attempt.idempotencyKey, amount: queued.attempt.amount });
    await receivePayoutCallback(db, { provider, rawBody: callback, signature: provider.callbackSignature(callback) });
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "later-success-worker" });
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "paid");
    assert.equal(calls, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer'"))?.count, 1);
    await assert.rejects(() => replayOutboxCommand(db, queued.command.id, { actorType: "admin", actorId: fixture.adminId }), /fresh provider not-found check/);
  });
});

test("durably receives signed payout callbacks and converges duplicate, late, conflicting, and unmatched events", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const provider = createMockPayoutProvider({ transfer() { throw new AmbiguousProviderError("Provider timeout after accepting transfer.", "TRF_callback_1"); } });
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider, transfersEnabled: true });
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "callback-ambiguous-worker" });
    const event = { eventId: "callback-success-1", status: "succeeded" as const, providerReference: "TRF_callback_1", idempotencyKey: queued.attempt.idempotencyKey, amount: queued.attempt.amount };
    const rawBody = payoutCallback(event);

    await assert.rejects(() => receivePayoutCallback(db, { provider, rawBody, signature: "invalid" }), /Invalid payout webhook signature/);
    const received = await receivePayoutCallback(db, { provider, rawBody, signature: provider.callbackSignature(rawBody) });
    const duplicate = await receivePayoutCallback(db, { provider, rawBody, signature: provider.callbackSignature(rawBody) });
    assert.equal(received.duplicate, false);
    assert.equal(duplicate.duplicate, true);
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "reconciling");
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "callback-success-worker" });
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "paid");
    assert.equal((await getOutboxCommand(db, queued.command.id)).status, "completed");

    const lateFailure = payoutCallback({ ...event, eventId: "callback-late-failure", status: "failed", occurredAt: "2026-07-15T09:00:00.000Z" });
    await receivePayoutCallback(db, { provider, rawBody: lateFailure, signature: provider.callbackSignature(lateFailure) });
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "callback-late-worker" });
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "paid");

    const unknown = payoutCallback({ eventId: "callback-unknown", status: "pending", providerReference: "TRF_unknown", idempotencyKey: "payout:unknown:transfer:v1", amount: queued.attempt.amount });
    await receivePayoutCallback(db, { provider, rawBody: unknown, signature: provider.callbackSignature(unknown) });
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "callback-unmatched-worker" });
    const operations = await payoutReconciliationOperationsPage(db);
    assert.equal(operations.evidence.some((item) => item.providerEventId === "callback-success-1" && item.outcome === "applied"), true);
    assert.equal(operations.evidence.some((item) => item.providerEventId === "callback-late-failure" && item.outcome === "conflict"), true);
    assert.equal(operations.evidence.some((item) => item.providerEventId === "callback-unknown" && item.outcome === "unmatched"), true);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer'"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE action IN ('payout.transfer_paid', 'payout.reconciliation_evidence_recorded')"))!.count >= 4, true);
  });
});

test("requires operations evidence for manual resolution and records immutable provider balances", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const provider = createMockPayoutProvider({ transfer() { throw new AmbiguousProviderError("Unknown provider outcome."); }, balance: { currency: "NGN", available: 42_000_00, pending: 3_000_00, providerReference: "BAL_42", observedAt: "2026-07-15T12:00:00.000Z" } });
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider, transfersEnabled: true });
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "manual-ambiguous-worker" });
    await assert.rejects(() => resolvePayoutTransferManually(db, { actor: { actorType: "user", actorId: fixture.ownerId }, attemptId: queued.attempt.id, outcome: "failed", note: "Owner cannot resolve." }), /Ops admin access/);
    await assert.rejects(() => resolvePayoutTransferManually(db, { actor: { actorType: "admin", actorId: fixture.adminId }, attemptId: queued.attempt.id, outcome: "paid", note: "No provider evidence." }), /Provider reference or an explicitly audited manual exception/);
    await assert.rejects(() => resolvePayoutTransferManually(db, { actor: { actorType: "admin", actorId: fixture.adminId }, attemptId: queued.attempt.id, outcome: "paid", note: "Exception requested.", manualException: true }), /Super admin access/);
    await resolvePayoutTransferManually(db, { actor: { actorType: "admin", actorId: fixture.adminId }, attemptId: queued.attempt.id, outcome: "failed", note: "Provider support confirmed terminal rejection.", providerReference: "TRF_rejected" });
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "failed");
    const balance = await refreshPayoutProviderBalance(db, { actor: { actorType: "admin", actorId: fixture.adminId }, provider });
    assert.equal(balance.available, 42_000_00);
    assert.equal((await payoutReconciliationOperationsPage(db)).balances[0]?.providerReference, "BAL_42");
    const evidence = await db.queryOne<{ id: string }>("SELECT id FROM payout_reconciliation_evidence WHERE payout_transfer_attempt_id = $1", [queued.attempt.id]);
    const event = await db.queryOne<{ id: string }>("SELECT id FROM payout_transfer_events WHERE payout_transfer_attempt_id = $1 LIMIT 1", [queued.attempt.id]);
    await assert.rejects(() => db.execute("UPDATE payout_provider_balance_snapshots SET available = 0 WHERE id = $1", [balance.id]), /immutable/);
    await assert.rejects(() => db.execute("DELETE FROM payout_reconciliation_evidence WHERE id = $1", [evidence!.id]), /immutable/);
    await assert.rejects(() => db.execute("UPDATE payout_transfer_events SET reason = 'changed' WHERE id = $1", [event!.id]), /immutable/);
  });
});

test("fails closed for the kill switch, missing fee evidence, recipient replacement, and terminal provider rejection", async () => {
  await withExecutablePayout(async (db, fixture) => {
    const release = await db.queryOne<{ id: string }>("SELECT id FROM financial_journal_transactions WHERE source_id = $1 AND transaction_type = 'payable_release'", [fixture.paymentId]);
    await reverseJournalTransaction(db, {
      transactionId: release!.id,
      sourceType: "payment",
      sourceId: fixture.paymentId,
      sourceEventId: `payout-held:${fixture.paymentId}`,
      idempotencyKey: `payout-held:${fixture.paymentId}:reversal`,
      description: "Test payout hold before provider execution.",
      occurredAt: "2026-07-15T10:01:00.000Z",
    });
    assert.equal((await recipientSettlementBalance(db, { paymentId: fixture.paymentId, recipientType: "merchant", recipientId: fixture.merchantId, currency: "NGN" })).held > 0, true);
    await assert.rejects(
      () => queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true }),
      /exact funded, unheld ledger balance/,
    );
  });

  await withExecutablePayout(async (db, fixture) => {
    await assert.rejects(() => queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: false }), /kill switch/);
    await db.execute("UPDATE payments SET provider_fee = NULL WHERE id = $1", [fixture.paymentId]);
    await assert.rejects(() => queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true }), /missing_psp_charge/);
    await db.execute("UPDATE payments SET provider_fee = 0 WHERE id = $1", [fixture.paymentId]);
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true });
    await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: fixture.adminId }, attemptId: fixture.verificationAttemptId, decision: "revoke", notes: "Recipient replaced after transfer queueing.", ownerId: fixture.merchantId, ownerType: "merchant" });
    const replaced = await runDurableWorkerOnce(db, handlers(db, fixture.provider), { workerId: "replacement-worker" });
    assert.equal(replaced.outbox?.status, "dead_letter");
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "failed");
    assert.equal(fixture.provider.transfers.length, 0);
  });

  await withExecutablePayout(async (db, fixture) => {
    const rejection = "Provider rejected the recipient after its verification timed out.";
    const rejectedProvider = createMockPayoutProvider({ transfer() { throw new PayoutTransferRejectedError(rejection); } });
    const queued = await queuePayoutTransfer(db, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: rejectedProvider, transfersEnabled: true });
    const result = await runDurableWorkerOnce(db, handlers(db, rejectedProvider), { workerId: "rejection-worker" });
    assert.equal(result.outbox?.status, "dead_letter");
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).status, "failed");
    assert.equal((await getPayoutTransferAttempt(db, queued.attempt.id)).failureReason, rejection);
    assert.equal((await getPayout(db, fixture.payoutId)).status, "failed");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer'"))?.count, 0);
  });
});

for (const terminal of [false, true]) {
  test(terminal ? "Paystack terminal payout rejection is final in saved telemetry"
    : "Paystack payout HTTP 429 stays unknown and marked recovery does not call the provider again", async () => {
    await withExecutablePayout(async (db, fixture) => {
      const paths: Array<string | undefined> = [];
      let reference: string | undefined;
      const fake = createServer(async (request, response) => {
        paths.push(request.url);
        if (request.url === "/transfer" && request.method === "POST") {
          let body = "";
          for await (const chunk of request) body += String(chunk);
          reference = JSON.parse(body).reference;
          response.writeHead(terminal ? 200 : 429, { "content-type": "application/json" })
            .end(JSON.stringify(terminal ? { status: true, data: { reference, status: "failed" } }
              : { status: false, message: "Rate limit" }));
        } else if (reference && request.url === `/transfer/verify/${reference}`) {
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            status: true, data: { reference, status: "success", amount: queuedAmount, currency: "NGN" },
          }));
        } else {
          response.writeHead(404).end();
        }
      });
      let queuedAmount: number;
      await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
      const writer = createQueueTelemetryWriter(db, () => undefined);
      try {
        const address = fake.address();
        assert.ok(address && typeof address !== "string");
        const transport = createPaystackPayoutProvider({ baseUrl: `http://127.0.0.1:${address.port}`, secretKey: "synthetic" });
        const provider = {
          ...fixture.provider,
          ...observePayoutProvider({ ...fixture.provider, createTransfer: transport.createTransfer, getTransferStatus: transport.getTransferStatus }),
        };
        const queued = await queuePayoutTransfer(db, {
          actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider, transfersEnabled: true,
        });
        queuedAmount = queued.attempt.amount;
        const run = (now?: string) => writer.observePass("test",
          () => runDurableWorkerOnce(db, handlers(db, provider), { now }), (pass) => pass.outbox);
        const first = await run();
        const attempt = await getPayoutTransferAttempt(db, queued.attempt.id);
        assert.ok(attempt.startedAt);
        assert.equal(first.outbox?.status, terminal ? "dead_letter" : "reconciling");
        assert.equal(attempt.status, terminal ? "failed" : "reconciling");
        assert.equal((await getPayout(db, fixture.payoutId)).status, terminal ? "failed" : "processing");
        const paidJournals = () => db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer'");
        assert.equal((await paidJournals())?.count, 0);
        assert.equal((await run()).outbox, undefined);
        if (!terminal) {
          const expired = new Date(Date.now() - 60_000).toISOString();
          for (const status of ["retry", "processing"]) {
            await db.execute("UPDATE payout_transfer_attempts SET status = 'processing' WHERE id = $1", [attempt.id]);
            await db.execute("UPDATE outbox_commands SET status = $1, next_attempt_at = $2, lease_expires_at = $2 WHERE id = $3",
              [status, expired, queued.command.id]);
            assert.equal((await run()).outbox?.status, "reconciling");
            const recovered = await getPayoutTransferAttempt(db, attempt.id);
            assert.equal(recovered.status, "reconciling");
            assert.equal(recovered.startedAt, attempt.startedAt);
          }
        }
        assert.deepEqual(paths, ["/transfer"]);
        const deadline = performance.now() + 6_000;
        const samples = () => db.query("SELECT outcome, attempts FROM neo_provider_attempt_minutes");
        let rows = await samples();
        while (rows.length === 0 && performance.now() < deadline) {
          await delay(30);
          rows = await samples();
        }
        assert.deepEqual(rows, [{ outcome: terminal ? "final_failure" : "unknown", attempts: 1 }]);
        if (!terminal) {
          const poll = await pollPayoutTransferAttempt(db, {
            actor: { actorType: "admin", actorId: fixture.adminId }, attemptId: attempt.id, provider, note: "Read the original transfer reference.",
          });
          assert.equal(poll.evidence.providerStatus, "succeeded");
          assert.deepEqual(paths, ["/transfer", `/transfer/verify/${reference}`]);
          assert.equal((await getPayoutTransferAttempt(db, attempt.id)).status, "paid");
          assert.equal((await getOutboxCommand(db, queued.command.id)).status, "completed");
          assert.equal((await paidJournals())?.count, 1);
        }
      } finally {
        await writer.close();
        await new Promise<void>((resolve, reject) => fake.close((error) => error ? reject(error) : resolve()));
      }
    });
  });
}

test("executes a funded creator commission and queues a creator-specific owner notification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-creator-payout-execution-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const fixture = await createExecutableCreatorPayout(db);
    const queued = await queuePayoutTransfer(db, {
      actor: { actorType: "user", actorId: fixture.creatorUserId },
      payoutId: fixture.payoutId,
      provider: fixture.provider,
      transfersEnabled: true,
      notificationProvider: "mock",
      traceId: "creator-payout-success",
    });

    await runDurableWorkerOnce(db, handlers(db, fixture.provider), { workerId: "creator-payout-worker" });
    const paidAttempt = await getPayoutTransferAttempt(db, queued.attempt.id);
    const notification = await getOutboxCommand<{ message: { body: string; toPhoneNumber: string } }>(db, paidAttempt.notificationCommandId!);

    assert.equal(paidAttempt.ownerType, "creator");
    assert.equal(paidAttempt.ownerId, fixture.creatorId);
    assert.equal(paidAttempt.status, "paid");
    assert.match(notification.payload.message.body, /creator payout/i);
    assert.equal(notification.payload.message.toPhoneNumber, fixture.creatorPhoneNumber);
    assert.deepEqual(await recipientSettlementBalance(db, { paymentId: fixture.paymentId, recipientType: "creator", recipientId: fixture.creatorId, currency: "NGN" }), { held: 0, available: 0, total: 0 });
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const postgresUrl = testPostgresDatabaseUrl();
test("Postgres creates and claims one transfer across concurrent queue and worker connections", async () => {
  const schema = `neo_payout_execution_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  let second: AppDatabase | undefined;
  try {
    await runMigrations(first);
    second = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
    const fixture = await createExecutableMerchantPayout(first);
    const input = { actor: { actorType: "user" as const, actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true };
    const [left, right] = await Promise.all([
      queuePayoutTransfer(first, input),
      queuePayoutTransfer(second, input),
    ]);
    assert.equal(left.attempt.id, right.attempt.id);
    assert.deepEqual([left.duplicate, right.duplicate].sort(), [false, true]);

    const [workerOne, workerTwo] = await Promise.all([
      runDurableWorkerOnce(first, handlers(first, fixture.provider), { workerId: "payout-race-one" }),
      runDurableWorkerOnce(second, handlers(second, fixture.provider), { workerId: "payout-race-two" }),
    ]);

    assert.equal([workerOne.outbox, workerTwo.outbox].filter(Boolean).length, 1);
    assert.equal(fixture.provider.transfers.length, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts WHERE payout_id = $1", [fixture.payoutId]))?.count, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer'"))?.count, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_events WHERE payout_transfer_attempt_id = $1 AND status = 'paid'", [left.attempt.id]))?.count, 1);
    const paid = await getPayoutTransferAttempt(first, left.attempt.id);
    const callback = payoutCallback({ eventId: "postgres-duplicate-payout-callback", status: "succeeded", providerReference: paid.providerReference!, idempotencyKey: paid.idempotencyKey, amount: paid.amount });
    const [receiptOne, receiptTwo] = await Promise.all([
      receivePayoutCallback(first, { provider: fixture.provider, rawBody: callback, signature: fixture.provider.callbackSignature(callback) }),
      receivePayoutCallback(second, { provider: fixture.provider, rawBody: callback, signature: fixture.provider.callbackSignature(callback) }),
    ]);
    assert.equal(receiptOne.event.id, receiptTwo.event.id);
    assert.deepEqual([receiptOne.duplicate, receiptTwo.duplicate].sort(), [false, true]);
    await Promise.all([
      runDurableWorkerOnce(first, handlers(first, fixture.provider), { workerId: "callback-race-one" }),
      runDurableWorkerOnce(second, handlers(second, fixture.provider), { workerId: "callback-race-two" }),
    ]);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_reconciliation_evidence WHERE provider_event_id = 'postgres-duplicate-payout-callback'"))?.count, 1);
  } finally {
    await first.close();
    await second?.close();
  }
});

test("Postgres serializes payout delivery against a provider dispute", async () => {
  const schema = `neo_payout_dispute_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  let second: AppDatabase | undefined;
  try {
    await runMigrations(first);
    const fixture = await createExecutableMerchantPayout(first);
    const queued = await queuePayoutTransfer(first, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      payoutId: fixture.payoutId,
      provider: fixture.provider,
      transfersEnabled: true,
    });
    const payment = await getPayment(first, fixture.paymentId);
    second = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });

    await Promise.allSettled([
      runDurableWorkerOnce(first, handlers(first, fixture.provider), { workerId: "payout-dispute-delivery" }),
      processPaymentAdjustmentEvent(second, {
        provider: "mock",
        event: {
          kind: "adjustment",
          eventId: `payout-dispute-${payment.id}`,
          providerReference: payment.providerReference,
          providerCaseReference: `case-${payment.id}`,
          adjustmentType: "chargeback",
          status: "opened",
          amount: payment.amount,
          currency: payment.currency,
          occurredAt: new Date().toISOString(),
          rawPayload: { race: true },
        },
      }),
    ]);

    const attempt = await getPayoutTransferAttempt(first, queued.attempt.id);
    assert.equal(["paid", "failed"].includes(attempt.status), true);
    assert.equal(fixture.provider.transfers.length, attempt.status === "paid" ? 1 : 0);
    assert.equal((await first.queryOne<{ status: string }>("SELECT status FROM orders WHERE id = $1", [payment.orderId]))?.status, "disputed");
    assert.equal((await first.queryOne<{ status: string }>("SELECT status FROM settlement_reserve_lots WHERE payment_id = $1 AND provider_case_reference = $2 LIMIT 1", [payment.id, `case-${payment.id}`]))?.status, "active");
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM financial_journal_transactions WHERE transaction_type = 'payout_transfer' AND source_id = $1", [payment.id]))?.count, fixture.provider.transfers.length);
  } finally {
    await first.close();
    await second?.close();
  }
});

// Only a completed order can queue a payout, and only a paid or disputed order can be refunded, so no normal route
// leaves a queued payout on a refundable order. The race sets the order back to paid by hand to reach the code that keeps them apart.
test("Postgres lets a buyer refund or a payout move the money, never both", async (t) => {
  const schema = `neo_payout_refund_${crypto.randomUUID().replaceAll("-", "")}`;
  const workerDb = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
  let buyerDb: AppDatabase | undefined;
  try {
    await runMigrations(workerDb);
    buyerDb = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
    const connections = { workerDb, buyerDb };

    await t.test("refund confirmed before the worker claims: the payout is cancelled", async () => {
      const race = await startRefundPayoutRace(connections);
      await race.setOrderPaid();
      assert.equal((await race.requestRefund()).order.status, "refund_requested");
      assert.equal((await race.deliver()).outbox, undefined);
      await assertRaceState(race, { attempt: "cancelled", command: "cancelled", payout: "held", order: "refund_requested", transfers: 0 });
      await finishWithRefund(race);
    });

    await t.test("refund requested after the claim and before delivery: both stop, and the buyer can ask again", async () => {
      const race = await stopRefundAndPayout(connections);
      assert.equal((await race.requestRefund()).order.status, "refund_requested");
      await finishWithRefund(race);
    });

    await t.test("both stop and the buyer does not ask again: operations can close the payout after an outside transfer", async () => {
      const race = await stopRefundAndPayout(connections);
      const { adminId, orderId, paymentId, payoutId } = race.fixture;
      await completeOrder(workerDb, orderId);
      await resolvePayoutTransferManually(workerDb, { attemptId: race.queued.attempt.id, actor: { actorType: "admin", actorId: adminId }, outcome: "paid", providerReference: `TRF_outside_${payoutId}`, note: "Paid outside Neo after the transfer stopped." });
      await assertRaceState(race, { attempt: "paid", command: "completed", payout: "paid", order: "completed", transfers: 0 });
      await assertRefundRefusedAfterPayout(race);
      assert.deepEqual(await moneyMovements(workerDb, paymentId), ["payout_transfer"]);
    });

    await t.test("the worker claims while the refund is being confirmed: the refund rolls back", async () => {
      const race = await startRefundPayoutRace(connections);
      await race.setOrderPaid();
      let delivery: ReturnType<typeof race.deliver> | undefined;
      const refund = await settle(race.requestRefund(beforeExecute(connections.buyerDb, /UPDATE outbox_commands SET status = 'cancelled'/, async () => {
        await new Promise<void>((claimed, notClaimed) => {
          delivery = race.deliver({ afterClaim: async () => claimed() });
          delivery.then(() => notClaimed(new Error("The worker finished without claiming the payout.")), notClaimed);
        });
      })));
      assertRefundRefused(refund, /payout command was claimed while the refund was being confirmed/);
      assert.equal((await delivery)?.outbox?.id, race.queued.command.id);
      await assertRaceState(race, { attempt: "failed", command: "dead_letter", payout: "failed", order: "paid", transfers: 0 });
      assert.equal((await race.requestRefund()).order.status, "refund_requested");
      await finishWithRefund(race);
    });

    await t.test("refund requested while a delivery is failing: it waits, then succeeds", async () => {
      const race = await startRefundPayoutRace(connections);
      await race.setOrderPaid();
      let refund: ReturnType<typeof settle<Awaited<ReturnType<typeof race.requestRefund>>>> | undefined;
      let waited = false;
      await race.deliver({ db: beforeExecute(workerDb, /UPDATE payout_transfer_attempts SET status = 'failed'/, async () => {
        refund = settle(race.requestRefund());
        waited = await waitsForDeliveryLock(workerDb, race.fixture.paymentId);
      }) });
      assert.equal(waited, true, "the refund must wait until the delivery releases the payment");
      assert.equal((await refund)?.value?.order.status, "refund_requested");
      await assertRaceState(race, { attempt: "failed", command: "dead_letter", payout: "held", order: "refund_requested", transfers: 0 });
      await finishWithRefund(race);
    });

    await t.test("refund requested while the provider is paying: it waits, then is refused", async () => {
      const race = await startRefundPayoutRace(connections);
      const { paymentId, provider } = race.fixture;
      let refund: ReturnType<typeof settle> | undefined;
      let waited = false;
      await race.deliver({ provider: { ...provider, async createTransfer(input) {
        await race.setOrderPaid();
        refund = settle(race.requestRefund());
        waited = await waitsForDeliveryLock(workerDb, paymentId);
        return await provider.createTransfer(input);
      } } });
      assert.equal(waited, true, "the refund must wait until the delivery releases the payment");
      assertRefundRefused((await refund)!, /payout is already paid/);
      await assertRaceState(race, { attempt: "paid", command: "completed", payout: "paid", order: "paid", transfers: 1 });
      assert.equal((await race.deliver()).outbox, undefined);
      await assertRefundRefusedAfterPayout(race);
      assert.equal(provider.transfers.length, 1);
      assert.deepEqual(await moneyMovements(workerDb, paymentId), ["payout_transfer"]);
    });
  } finally {
    await buyerDb?.close();
    await workerDb.close();
  }
});

type RefundPayoutRace = Awaited<ReturnType<typeof startRefundPayoutRace>>;

async function startRefundPayoutRace(connections: { workerDb: AppDatabase; buyerDb: AppDatabase }) {
  const { workerDb, buyerDb } = connections;
  const fixture = await createExecutableMerchantPayout(workerDb);
  const queued = await queuePayoutTransfer(workerDb, { actor: { actorType: "user", actorId: fixture.ownerId }, payoutId: fixture.payoutId, provider: fixture.provider, transfersEnabled: true });
  return {
    workerDb,
    fixture,
    queued,
    setOrderPaid: async () => { await workerDb.execute("UPDATE orders SET status = 'paid', updated_at = $1 WHERE id = $2", [new Date().toISOString(), fixture.orderId]); },
    requestRefund: async (db: AppDatabase = buyerDb) => await requestOrderRefundByBuyer(db, { orderId: fixture.orderId, buyerId: fixture.buyerId, expectedOrderStatus: "paid", expectedPaymentId: fixture.paymentId, expectedPaymentStatus: "confirmed", reason: "Concurrent refund and payout delivery" }),
    deliver: async (options: { db?: AppDatabase; provider?: typeof fixture.provider; afterClaim?: () => Promise<void> } = {}) => {
      const db = options.db ?? workerDb;
      const runtime = handlers(db, options.provider ?? fixture.provider);
      return await runDurableWorkerOnce(db, { ...runtime, async outbox(command) {
        await options.afterClaim?.();
        return await runtime.outbox(command);
      } }, { workerId: "payout-refund-delivery" });
    },
  };
}

// The claim makes the refund stop, and the paid order makes the payout stop, so neither side moves money.
async function stopRefundAndPayout(connections: { workerDb: AppDatabase; buyerDb: AppDatabase }): Promise<RefundPayoutRace> {
  const race = await startRefundPayoutRace(connections);
  const { workerDb, fixture, queued } = race;
  await race.setOrderPaid();
  let refund: Awaited<ReturnType<typeof settle>> | undefined;
  await race.deliver({ afterClaim: async () => { refund = await settle(race.requestRefund()); } });
  assertRefundRefused(refund!, /no longer provably undelivered/);
  await assertRaceState(race, { attempt: "failed", command: "dead_letter", payout: "failed", order: "paid", transfers: 0 });
  assert.deepEqual(await moneyMovements(workerDb, fixture.paymentId), []);

  const listed = (await payoutReconciliationOperationsPage(workerDb)).attempts.find((attempt) => attempt.id === queued.attempt.id);
  assert.equal(listed?.failureReason, "Payment or order became ineligible before payout delivery.");
  await runOperationsConvergenceScan(workerDb, { idempotencyKey: `refund-race-${queued.command.id}`, ownerAdminId: fixture.adminId, now: new Date(Date.now() + 48 * 60 * 60_000).toISOString() });
  const raised = (await operationsConvergenceCases(workerDb, { status: "open" })).find((item) => item.sourceId === queued.command.id);
  assert.equal(raised?.severity, "critical");
  return race;
}

async function finishWithRefund(race: RefundPayoutRace): Promise<void> {
  const { workerDb, fixture, queued } = race;
  const actor = { actorType: "admin" as const, actorId: fixture.adminId };
  await assert.rejects(() => resolvePayoutTransferManually(workerDb, { attemptId: queued.attempt.id, actor, outcome: "paid", providerReference: "TRF_after_refund", note: "Late payout evidence" }), /is not awaiting provider/);

  const refund = await queuePaymentRefund(workerDb, { actor, paymentId: fixture.paymentId, provider: mockPaymentProvider, reason: "Approved after the race", refundsEnabled: true });
  const delivered = await runDurableWorkerOnce(workerDb, handlers(workerDb, fixture.provider, true), { workerId: "refund-delivery" });
  assert.equal(delivered.outbox?.id, refund.command.id);
  assert.equal(delivered.outbox?.status, "completed");
  const payment = await getPayment(workerDb, fixture.paymentId);
  await processPaymentAdjustmentEvent(workerDb, { provider: "mock", event: {
    kind: "adjustment", eventId: `refund-confirmed-${payment.id}`, providerReference: payment.providerReference, providerCaseReference: delivered.outbox!.providerReference!,
    adjustmentType: "refund", status: "succeeded", amount: payment.amount, currency: payment.currency, occurredAt: new Date().toISOString(), rawPayload: { synthetic: true },
  } });

  assert.equal((await getOrder(workerDb, fixture.orderId)).status, "refunded");
  assert.equal((await getPayment(workerDb, fixture.paymentId)).status, "refunded");
  assert.equal((await race.deliver()).outbox, undefined);
  assert.equal(fixture.provider.transfers.length, 0);
  assert.deepEqual(await moneyMovements(workerDb, fixture.paymentId), ["payment_refund"]);
}

async function assertRefundRefusedAfterPayout(race: RefundPayoutRace): Promise<void> {
  const { workerDb, fixture } = race;
  assertRefundRefused(await settle(race.requestRefund()), /payout is already paid/);
  await assert.rejects(() => queuePaymentRefund(workerDb, { actor: { actorType: "admin", actorId: fixture.adminId }, paymentId: fixture.paymentId, provider: mockPaymentProvider, reason: "Refund after payout", refundsEnabled: true }), /requires a buyer refund request or dispute/);
}

function assertRefundRefused(outcome: { error?: unknown }, message: RegExp): void {
  assert.ok(outcome.error instanceof BuyerOrderRemedyError, `expected a refused refund, got ${String(outcome.error)}`);
  assert.equal(outcome.error.code, "state_changed");
  assert.match(outcome.error.message, message);
}

async function assertRaceState(race: RefundPayoutRace, expected: { attempt: string; command: string; payout: string; order: string; transfers: number }): Promise<void> {
  const { workerDb, fixture, queued } = race;
  assert.deepEqual({
    attempt: (await getPayoutTransferAttempt(workerDb, queued.attempt.id)).status,
    command: (await getOutboxCommand(workerDb, queued.command.id)).status,
    payout: (await getPayout(workerDb, fixture.payoutId)).status,
    order: (await getOrder(workerDb, fixture.orderId)).status,
    transfers: fixture.provider.transfers.length,
  }, expected);
}

async function moneyMovements(db: AppDatabase, paymentId: string): Promise<string[]> {
  return (await db.query<{ transaction_type: string }>("SELECT transaction_type FROM financial_journal_transactions WHERE source_id = $1 AND transaction_type IN ('payout_transfer', 'payment_refund')", [paymentId])).map((row) => row.transaction_type);
}

async function settle<T>(work: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return await work.then((value) => ({ value }), (error: unknown) => ({ error }));
}

function beforeExecute(db: AppDatabase, statement: RegExp, action: () => Promise<void>): AppDatabase {
  let pending = true;
  const wrapped: AppDatabase = {
    dialect: db.dialect,
    query: (sql, params) => db.query(sql, params),
    queryOne: (sql, params) => db.queryOne(sql, params),
    async execute(sql, params) {
      if (pending && statement.test(sql)) {
        pending = false;
        await action();
      }
      return await db.execute(sql, params);
    },
    transaction: (work, options) => db.transaction(() => work(wrapped), options),
    withAdvisoryLock: (key, work) => db.withAdvisoryLock(key, work),
    close: () => db.close(),
  };
  return wrapped;
}

async function waitsForDeliveryLock(db: AppDatabase, paymentId: string): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await db.queryOne("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = (hashtext($1)::bigint & 4294967295)::oid", [`payment-adjustment:${paymentId}`])) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

function handlers(db: AppDatabase, provider: ReturnType<typeof createMockPayoutProvider>, paymentRefundsEnabled = false) {
  return createRuntimeWorkerHandlers(db, {
    whatsappProvider: mockWhatsAppProvider,
    paymentProvider: mockPaymentProvider,
    logisticsProvider: mockLogisticsProvider,
    conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "outbox",
    paymentDeliveryMode: "outbox",
    paymentRefundsEnabled,
    logisticsDeliveryMode: "outbox",
    payoutProvider: provider,
    payoutTransfersEnabled: true,
    payoutEncryptionSecret: SECRET,
    automatedCommerceWritesEnabled: true,
  });
}

async function withExecutablePayout(fn: (db: AppDatabase, fixture: { adminId: string; buyerId: string; merchantId: string; orderId: string; ownerId: string; paymentId: string; payoutId: string; provider: ReturnType<typeof createMockPayoutProvider>; verificationAttemptId: string }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-payout-execution-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db, await createExecutableMerchantPayout(db));
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function createExecutableMerchantPayout(db: AppDatabase) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const buyer = await createUser(db, { phoneNumber: uniquePhone("80"), roles: ["buyer"] });
  const owner = await createUser(db, { phoneNumber: uniquePhone("81"), roles: ["merchant_owner"] });
  const admin = await createUser(db, { phoneNumber: uniquePhone("82"), roles: ["ops_admin"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: `Execution Store ${suffix}`, category: "home", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: `Execution Store ${suffix}`, slug: `execution-${suffix}` });
  const product = await createProduct(db, { storeId: store.id, title: "Execution Kettle", category: "home", basePrice: 10_000_00 });
  const variant = await createProductVariant(db, { productId: product.id, sku: `EXEC-${suffix}`, name: "Default", price: 10_000_00, initialStock: 3 });
  await publishProduct(db, product.id);
  const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
  const initiated = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
  const confirmed = await processPaymentWebhook(db, { payload: { eventId: `payout-execution-${suffix}`, providerReference: initiated.providerReference, status: "confirmed", confirmedAt: "2026-07-15T10:00:00.000Z" } });
  await completeOrder(db, order.id);
  const payout = (await payoutLedgerForMerchant(db, merchant.id)).items[0]!.payout;
  const provider = createMockPayoutProvider();
  const verification = await startPayoutVerification(db, { actor: { actorType: "user", actorId: owner.id }, callbackUrl: "https://app.example.test/seller/payout-verification", consent: true, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider, source: "web" });
  await refreshPayoutVerification(db, { actor: { actorType: "user", actorId: owner.id }, attemptId: verification.attempt.id, encryptionSecret: SECRET, ownerId: merchant.id, ownerType: "merchant", provider });
  await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: verification.attempt.id, decision: "approve", notes: "Execution recipient approved.", ownerId: merchant.id, ownerType: "merchant" });
  assert.equal((await getPayment(db, confirmed.payment.id)).providerFee, 0);
  return { adminId: admin.id, buyerId: buyer.id, merchantId: merchant.id, orderId: order.id, ownerId: owner.id, paymentId: confirmed.payment.id, payoutId: payout.id, provider, verificationAttemptId: verification.attempt.id };
}

async function createExecutableCreatorPayout(db: AppDatabase) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const buyer = await createUser(db, { phoneNumber: uniquePhone("83"), roles: ["buyer"] });
  const merchantOwner = await createUser(db, { phoneNumber: uniquePhone("84"), roles: ["merchant_owner"] });
  const creatorUser = await createUser(db, { phoneNumber: uniquePhone("85"), roles: ["buyer"] });
  const admin = await createUser(db, { phoneNumber: uniquePhone("86"), roles: ["ops_admin"] });
  const merchant = await createMerchant(db, { ownerUserId: merchantOwner.id, businessName: `Creator Execution Store ${suffix}`, category: "beauty", whatsappNumber: merchantOwner.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: `Creator Execution Store ${suffix}`, slug: `creator-execution-${suffix}` });
  const product = await createProduct(db, { storeId: store.id, title: "Creator Execution Wig", category: "beauty", basePrice: 10_000_00 });
  const variant = await createProductVariant(db, { productId: product.id, sku: `CREX-${suffix}`, name: "Default", price: 10_000_00, initialStock: 3 });
  await publishProduct(db, product.id);
  const creator = await createCreatorProfile(db, { actor: { actorType: "user", actorId: creatorUser.id }, displayName: "Execution Creator", handle: `execution-creator-${suffix}`, userId: creatorUser.id });
  await updateCreatorVerificationStatus(db, { actor: { actorType: "admin", actorId: admin.id }, creatorId: creator.id, status: "verified" });
  const campaign = await createAffiliateCampaign(db, { actor: { actorType: "user", actorId: merchantOwner.id }, merchantId: merchant.id, title: "Execution campaign", productIds: [product.id], commissionType: "fixed", commissionValue: 1_000_00 });
  const link = await createAffiliateLink(db, { actor: { actorType: "user", actorId: merchantOwner.id }, campaignId: campaign.id, creatorId: creator.id, code: `execution-${suffix}` });
  const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
  await attributeOrderToAffiliateLink(db, { actor: { actorType: "user", actorId: buyer.id }, affiliateLinkId: link.id, orderId: order.id, buyerId: buyer.id });
  const initiated = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
  const confirmed = await processPaymentWebhook(db, { payload: { eventId: `creator-payout-execution-${suffix}`, providerReference: initiated.providerReference, status: "confirmed", confirmedAt: "2026-07-15T10:00:00.000Z" } });
  await completeOrder(db, order.id);
  const payout = await creatorPayoutForOrder(db, order.id);
  assert.equal(payout?.status, "eligible");
  const provider = createMockPayoutProvider();
  const verification = await startPayoutVerification(db, { actor: { actorType: "user", actorId: creatorUser.id }, callbackUrl: "https://app.example.test/creator/payout-verification", consent: true, encryptionSecret: SECRET, ownerId: creator.id, ownerType: "creator", provider, source: "web" });
  await refreshPayoutVerification(db, { actor: { actorType: "user", actorId: creatorUser.id }, attemptId: verification.attempt.id, encryptionSecret: SECRET, ownerId: creator.id, ownerType: "creator", provider });
  await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: verification.attempt.id, decision: "approve", notes: "Creator execution recipient approved.", ownerId: creator.id, ownerType: "creator" });
  return { creatorId: creator.id, creatorPhoneNumber: creatorUser.phoneNumber, creatorUserId: creatorUser.id, paymentId: confirmed.payment.id, payoutId: payout!.id, provider };
}

async function completeOrder(db: AppDatabase, orderId: string): Promise<void> {
  for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const) {
    await transitionOrderStatus(db, orderId, status, { actorType: "system", actorId: "payout-execution-test" });
  }
}

function uniquePhone(prefix: string): string {
  const digits = crypto.randomUUID().replace(/\D/g, "").padEnd(8, "0").slice(0, 8);
  return `+234${prefix}${digits}`;
}

function payoutCallback(input: { eventId: string; status: "pending" | "succeeded" | "failed"; providerReference?: string; idempotencyKey?: string; amount: number; occurredAt?: string }): string {
  return JSON.stringify({ ...input, currency: "NGN", occurredAt: input.occurredAt ?? "2026-07-15T12:00:00.000Z" });
}
