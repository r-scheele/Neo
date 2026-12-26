import { withExecutionTrace } from "../shared/request-correlation";
import { randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "../shared/audit";
import { getMerchant, getUser } from "./commerce";
import { latestReturnCaseForOrder } from "./disputes";
import type { AppDatabase } from "../shared/db";
import { AmbiguousProviderError, enqueueOutboxCommand, getOutboxCommand, type InboxEvent, type OutboxCommand } from "../shared/durable-queue";
import type { Currency, PaymentProviderName } from "../shared/domain";
import { alertStaff, amountText, isChargedTwice, isExtraPayment, orderIsClosed, postExtraPaymentAdjustment } from "../shared/finance/extra-payments";
import {
  platformClearingBalance,
  postPaymentAdjustmentLedger,
  postSettlementReserve,
  releaseSettlementReserve,
  settlementAllocationForPayment,
  type SettlementAdjustmentOwners,
} from "../shared/finance/ledger";
import { getOrder, type OrderRecord } from "./orders";
import { executeOperationalEffect } from "../shared/operations/convergence-scanner";
import { cancelQueuedPayoutTransfers, withOrderPayoutLocks } from "../shared/payout-execution";
import {
  getPayment,
  lockPaymentWithOrder,
  type PaymentAdjustmentWebhookEvent,
  type PaymentProvider,
  type PaymentRecord,
  type PaymentRefundStatusResult,
} from "../shared/payments";

export type PaymentAdjustmentStatus = "queued" | "processing" | "reconciling" | "succeeded" | "failed" | "cancelled";

type AttemptRow = {
  id: string; payment_id: string; order_id: string; outbox_command_id: string | null;
  adjustment_type: "refund" | "reversal" | "chargeback"; status: PaymentAdjustmentStatus; provider: PaymentProviderName;
  provider_reference: string | null; provider_case_reference: string | null; idempotency_key: string; amount: number;
  currency: Currency; owner_allocation_json: string; reason: string; requested_by_type: AuditActor["actorType"];
  requested_by_id: string; failure_reason: string | null; started_at: string | null; completed_at: string | null;
  created_at: string; updated_at: string;
};

export type PaymentAdjustmentAttempt = {
  id: string; paymentId: string; orderId: string; outboxCommandId?: string;
  adjustmentType: "refund" | "reversal" | "chargeback"; status: PaymentAdjustmentStatus; provider: PaymentProviderName;
  providerReference?: string; providerCaseReference?: string; idempotencyKey: string; amount: number;
  currency: Currency; owners: SettlementAdjustmentOwners; reason: string; requestedBy: AuditActor;
  failureReason?: string; startedAt?: string; completedAt?: string; createdAt: string; updatedAt: string;
};

export type PaymentRefundCommandPayload = {
  attemptId: string;
  paymentId: string;
  orderId: string;
  amount: number;
  currency: Currency;
  reason: string;
  callbackUrl?: string;
  notificationProvider?: string;
};

export async function queuePaymentRefund(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    paymentId: string;
    provider: PaymentProvider;
    amount?: number;
    owners?: SettlementAdjustmentOwners;
    reason: string;
    callbackUrl?: string;
    notificationProvider?: string;
    traceId?: string;
    refundsEnabled?: boolean;
  },
): Promise<{ attempt: PaymentAdjustmentAttempt; command: OutboxCommand<PaymentRefundCommandPayload>; duplicate: boolean }> {
  if (!input.refundsEnabled) throw new Error("Payment refunds are disabled by the independent refund kill switch.");
  await assertFinanceAdmin(db, input.actor);
  if (!input.provider.createRefund || !input.provider.getRefundBalance) throw new Error("Configured payment provider does not support reviewed refunds and balance checks.");
  const reason = required(input.reason, "Refund reason");
  const payment = await getPayment(db, input.paymentId);
  const order = await getOrder(db, payment.orderId);
  if (payment.provider !== input.provider.name) throw new Error("Payment belongs to a different provider.");
  if (!["confirmed", "partially_refunded"].includes(payment.status)) throw new Error("Only a captured payment can be refunded.");
  const isExtra = await isExtraPayment(db, payment.id);
  if (!isExtra && !["refund_requested", "disputed"].includes(order.status)) throw new Error("Refund execution requires a buyer refund request or dispute state.");

  const allocation = await adjustmentAllocation(db, order, payment, isExtra);
  const applied = await appliedOwners(db, payment.id);
  const remaining = subtractOwners(allocation.owners, applied);
  const remainingAmount = ownerTotal(remaining);
  const amount = input.amount ?? remainingAmount;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > remainingAmount) throw new Error("Refund amount exceeds the remaining captured allocation.");
  if (amount !== remainingAmount && !input.owners) throw new Error("Partial refunds require an explicit original-owner allocation.");
  const owners = input.owners ?? remaining;
  assertOwnerAllocation(owners, amount, remaining);
  const idempotencyKey = `payment:${payment.id}:refund:${ownerTotal(applied) + amount}:v1`;
  const existing = await attemptByIdempotencyKey(db, idempotencyKey);
  if (existing) {
    if (!existing.outbox_command_id) throw new Error("Existing refund attempt has no outbox command.");
    return { attempt: mapAttempt(existing), command: await getOutboxCommand(db, existing.outbox_command_id), duplicate: true };
  }

  const [providerBalance, platformBalance] = await Promise.all([
    input.provider.getRefundBalance(payment.currency),
    platformClearingBalance(db, payment.currency),
  ]);
  if (providerBalance.currency !== payment.currency || !Number.isSafeInteger(providerBalance.available) || providerBalance.available < amount || platformBalance < amount) {
    await createOperationsAlert(db, {
      type: "insufficient_refund_balance", entityType: "payment", entityId: payment.id, severity: "critical",
      message: "Refund was not queued because provider or platform clearing funds are insufficient.",
      details: { requested: amount, currency: payment.currency, providerAvailable: providerBalance.available, platformAvailable: platformBalance },
    });
    throw new Error("Refund balance is insufficient; no provider command was queued and operations was alerted.");
  }

  return await withOrderPayoutLocks(db, payment.id, order.id, async () => await db.transaction(async (transaction) => {
    const active = await transaction.queryOne<AttemptRow>("SELECT * FROM payment_adjustment_attempts WHERE payment_id = $1 AND status IN ('queued', 'processing', 'reconciling') LIMIT 1", [payment.id]);
    if (active) throw new Error("Another payment adjustment is already active.");
    const attemptId = randomUUID();
    const now = new Date().toISOString();
    await transaction.execute(
      `INSERT INTO payment_adjustment_attempts
       (id, payment_id, order_id, outbox_command_id, adjustment_type, status, provider, provider_reference,
        provider_case_reference, idempotency_key, amount, currency, owner_allocation_json, reason,
        requested_by_type, requested_by_id, failure_reason, started_at, completed_at, created_at, updated_at)
       VALUES ($1, $2, $3, NULL, 'refund', 'queued', $4, NULL, NULL, $5, $6, $7, $8, $9, $10, $11, NULL, NULL, NULL, $12, $13)`,
      [attemptId, payment.id, order.id, input.provider.name, idempotencyKey, amount, payment.currency,
        JSON.stringify(owners), reason, input.actor.actorType, input.actor.actorId, now, now],
    );
    const queued = await enqueueOutboxCommand<PaymentRefundCommandPayload>(transaction, {
      commandType: "payment_refund",
      aggregateType: "payment",
      aggregateId: payment.id,
      actionId: attemptId,
      payload: { attemptId, paymentId: payment.id, orderId: order.id, amount, currency: payment.currency, reason, callbackUrl: input.callbackUrl, notificationProvider: input.notificationProvider },
      idempotencyKey,
      orderingSequence: ownerTotal(applied),
      provider: input.provider.name,
      traceId: input.traceId,
      maxAttempts: 5,
    });
    await transaction.execute("UPDATE payment_adjustment_attempts SET outbox_command_id = $1 WHERE id = $2", [queued.command.id, attemptId]);
    if (!isExtra) await freezeOrderPayouts(transaction, order.id, input.actor, "Refund request is awaiting provider resolution.", now);
    await postSettlementReserve(transaction, {
      paymentId: payment.id, orderId: order.id, providerCaseReference: `refund-attempt:${attemptId}`, currency: payment.currency,
      merchantId: order.merchantId, creatorId: allocation.creatorId, owners, reason, occurredAt: now,
    });
    const attempt = await getPaymentAdjustmentAttempt(transaction, attemptId);
    await insertAuditLogAsync(transaction, { actor: input.actor, action: "payment.refund_queued", entityType: "payment_adjustment_attempt", entityId: attemptId,
      before: null, after: { attempt, balanceEvidence: { provider: input.provider.name, providerAvailable: providerBalance.available, platformAvailable: platformBalance, observedAt: providerBalance.observedAt } } });
    return { attempt, command: await getOutboxCommand<PaymentRefundCommandPayload>(transaction, queued.command.id), duplicate: false };
  }));
}

export async function deliverPaymentRefundCommand(
  db: AppDatabase,
  command: OutboxCommand<PaymentRefundCommandPayload>,
  provider: PaymentProvider,
  refundsEnabled = false,
): Promise<{ providerReference: string; response: unknown }> {
  if (!refundsEnabled) throw new Error("Payment refunds are disabled by the independent refund kill switch.");
  if (!provider.createRefund || !provider.getRefundBalance) throw new Error("Configured payment provider does not support refunds.");
  const createRefund = provider.createRefund.bind(provider);
  const getRefundBalance = provider.getRefundBalance.bind(provider);
  return await db.withAdvisoryLock(`payment-adjustment:${command.payload.paymentId}`, async () => {
    const attempt = await getPaymentAdjustmentAttempt(db, command.payload.attemptId);
    if (attempt.outboxCommandId !== command.id || attempt.paymentId !== command.payload.paymentId) throw new Error("Refund command does not match its attempt.");
    if (attempt.provider !== provider.name || command.provider !== provider.name) throw new Error("Refund command provider mismatch.");
    if (attempt.status === "succeeded" && attempt.providerReference) return { providerReference: attempt.providerReference, response: { recovered: true } };
    if (["failed", "cancelled"].includes(attempt.status)) throw new Error("Terminal refund attempts cannot be delivered.");
    const payment = await getPayment(db, attempt.paymentId);
    const order = await getOrder(db, attempt.orderId);
    if (!["confirmed", "partially_refunded"].includes(payment.status)
      || (!["refund_requested", "disputed"].includes(order.status) && !await isExtraPayment(db, payment.id))) {
      await failAttempt(db, attempt.id, "Payment or order became ineligible before refund delivery.");
      throw new Error("Payment or order became ineligible before refund delivery.");
    }
    const providerBalance = await getRefundBalance(payment.currency);
    const platformBalance = await platformClearingBalance(db, payment.currency);
    if (providerBalance.available < attempt.amount || platformBalance < attempt.amount) {
      await failAttempt(db, attempt.id, "Provider or platform refund balance became insufficient before delivery.");
      await createOperationsAlert(db, { type: "insufficient_refund_balance", entityType: "payment_adjustment_attempt", entityId: attempt.id, severity: "critical",
        message: "Refund delivery stopped because provider or platform clearing funds became insufficient.", details: { requested: attempt.amount, providerAvailable: providerBalance.available, platformAvailable: platformBalance } });
      throw new Error("Refund balance became insufficient before provider delivery.");
    }
    let result;
    try {
      result = await executeOperationalEffect(db, {
        effectType: "payment_refund",
        scopes: [
          { scopeType: "payment", scopeId: payment.id },
          { scopeType: "order", scopeId: order.id },
        ],
      }, async () => {
        await moveAttemptToProcessing(db, attempt.id);
        return await createRefund({
          providerTransactionId: payment.providerTransactionId ?? payment.providerReference,
          providerReference: payment.providerReference,
          amount: attempt.amount,
          currency: attempt.currency,
          reason: attempt.reason,
          idempotencyKey: attempt.idempotencyKey,
          callbackUrl: command.payload.callbackUrl,
          timeoutMs: 10_000,
          traceId: command.traceId,
        });
      });
    } catch (error) {
      if (error instanceof AmbiguousProviderError) {
        await markAttemptReconciling(db, attempt.id, error.message, error.providerReference);
        throw error;
      }
      if (/abort|connection|network|socket|timed?\s*out|timeout/i.test(error instanceof Error ? error.message : String(error))) {
        await markAttemptReconciling(db, attempt.id, error instanceof Error ? error.message : "Refund outcome is unknown.");
        throw new AmbiguousProviderError(error instanceof Error ? error.message : "Refund outcome is unknown.");
      }
      throw error;
    }
    await db.execute("UPDATE payment_adjustment_attempts SET status = 'reconciling', provider_reference = $1, provider_case_reference = $1, started_at = COALESCE(started_at, $2), updated_at = $3 WHERE id = $4 AND status = 'processing'", [result.providerReference, new Date().toISOString(), new Date().toISOString(), attempt.id]);
    if (result.status === "succeeded") {
      await processPaymentAdjustmentEvent(db, {
        provider: provider.name,
        event: { kind: "adjustment", eventId: `refund-response:${result.providerReference}`, providerReference: payment.providerReference,
          providerCaseReference: result.providerReference, adjustmentType: "refund", status: "succeeded", amount: attempt.amount,
          currency: attempt.currency, occurredAt: new Date().toISOString(), rawPayload: result.rawPayload },
      });
    }
    return { providerReference: result.providerReference, response: result.rawPayload };
  });
}

export async function processPaymentAdjustmentInboxEvent(db: AppDatabase, inbox: InboxEvent<PaymentAdjustmentWebhookEvent>, notificationProvider?: string) {
  return await processPaymentAdjustmentEvent(db, { provider: inbox.provider as PaymentProviderName, event: inbox.payload, inboxEventId: inbox.id, notificationProvider });
}

export async function processPaymentAdjustmentEvent(
  db: AppDatabase,
  input: { provider: PaymentProviderName; event: PaymentAdjustmentWebhookEvent; inboxEventId?: string; notificationProvider?: string; actor?: AuditActor },
): Promise<{ outcome: "applied" | "observed" | "duplicate" | "conflict" | "unmatched"; payment?: PaymentRecord; order?: OrderRecord }> {
  const existing = await db.queryOne<{ outcome: "applied" | "observed" | "duplicate" | "conflict" | "unmatched"; payment_id: string | null }>(
    "SELECT outcome, payment_id FROM payment_adjustment_evidence WHERE provider = $1 AND provider_event_id = $2",
    [input.provider, input.event.eventId],
  );
  if (existing) {
    if (!existing.payment_id) return { outcome: "duplicate" };
    const payment = await getPayment(db, existing.payment_id);
    return { outcome: "duplicate", payment, order: await getOrder(db, payment.orderId) };
  }
  const paymentRow = await db.queryOne<{ id: string; order_id: string }>("SELECT id, order_id FROM payments WHERE provider = $1 AND provider_reference = $2", [input.provider, input.event.providerReference]);
  if (!paymentRow) {
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO payment_adjustment_evidence
       (id, payment_adjustment_attempt_id, inbox_event_id, payment_id, provider, provider_event_id, provider_case_reference,
        adjustment_type, provider_status, amount, currency, owner_allocation_json, outcome, note, actor_type, actor_id, occurred_at, created_at)
       VALUES ($1, NULL, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10, 'unmatched', $11, $12, $13, $14, $15)
       ON CONFLICT (provider, provider_event_id) DO NOTHING`,
      [randomUUID(), input.inboxEventId ?? null, input.provider, input.event.eventId, input.event.providerCaseReference,
        input.event.adjustmentType, input.event.status, input.event.amount, input.event.currency, JSON.stringify(zeroOwners()),
        "Signed provider adjustment did not match a local payment.", "provider", input.provider, input.event.occurredAt, now],
    );
    await createOperationsAlert(db, { type: "unmatched_payment_adjustment", entityType: "provider_event", entityId: input.event.eventId,
      severity: "critical", message: "A signed refund, reversal, or chargeback did not match a local payment.", details: { provider: input.provider, providerReference: input.event.providerReference, providerCaseReference: input.event.providerCaseReference } });
    return { outcome: "unmatched" };
  }
  return await withOrderPayoutLocks(db, paymentRow.id, paymentRow.order_id, async () => await db.transaction(async (transaction) => {
    const lockedDuplicate = await transaction.queryOne<{ payment_id: string }>(
      "SELECT payment_id FROM payment_adjustment_evidence WHERE provider = $1 AND provider_event_id = $2",
      [input.provider, input.event.eventId],
    );
    if (lockedDuplicate) {
      const duplicatePayment = await getPayment(transaction, lockedDuplicate.payment_id);
      return { outcome: "duplicate" as const, payment: duplicatePayment, order: await getOrder(transaction, duplicatePayment.orderId) };
    }
    const payment = await lockPaymentWithOrder(transaction, { id: paymentRow.id }) ?? await getPayment(transaction, paymentRow.id);
    const order = await getOrder(transaction, payment.orderId);
    if (payment.currency !== input.event.currency) return await recordConflict(transaction, input, payment, order, "Adjustment currency does not match the payment.");
    if (!["confirmed", "partially_refunded", "refunded"].includes(payment.status)) return await recordBeforePayment(transaction, input, payment, order);
    // An extra payment never paid for the order, so nothing below may change the order, its payout or the seller's balance.
    const isExtra = await isExtraPayment(transaction, payment.id);
    const allocation = await adjustmentAllocation(transaction, order, payment, isExtra);
    let attempt = await findAttempt(transaction, payment.id, input.event.providerCaseReference);
    if (["succeeded", "lost"].includes(input.event.status) && !isRefundNeoSent(attempt, input.event) && await isChargedTwice(transaction, payment.id)) {
      return await holdForStaff(transaction, input, payment, order);
    }
    let owners: SettlementAdjustmentOwners;
    if (attempt) {
      if (attempt.amount !== input.event.amount) return await recordConflict(transaction, input, payment, order, "Adjustment amount does not match the queued refund attempt.", attempt);
      owners = attempt.owners;
    } else {
      const applied = await appliedOwners(transaction, payment.id);
      const remaining = subtractOwners(allocation.owners, applied);
      if (input.event.amount > ownerTotal(remaining)) return await recordConflict(transaction, input, payment, order, "Adjustment exceeds the remaining captured allocation.");
      owners = proportionalOwners(remaining, input.event.amount);
    }
    const actor: AuditActor = { actorType: "provider", actorId: input.provider };
    if (input.event.status === "pending" || input.event.status === "not_found") {
      if (attempt) await markAttemptReconciling(transaction, attempt.id, input.event.status === "not_found" ? "Provider did not find the refund; operations evidence is required and no replay was issued." : "Provider reports the refund is pending.", input.event.providerCaseReference);
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "observed", input.event.status === "not_found" ? "Provider did not find the refund; no replay was issued." : "Provider adjustment remains pending.");
      return { outcome: "observed", payment, order };
    }
    if (input.event.status === "failed") {
      if (attempt) await failAttempt(transaction, attempt.id, "Provider reported the refund failed.", input.event.providerCaseReference);
      await releaseSettlementReserve(transaction, { providerCaseReference: attempt ? `refund-attempt:${attempt.id}` : input.event.providerCaseReference, occurredAt: input.event.occurredAt });
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "applied", "Provider failure released the reserved settlement without moving money.");
      return { outcome: "applied", payment: await getPayment(transaction, payment.id), order: await getOrder(transaction, order.id) };
    }
    if (input.event.status === "opened") {
      await postSettlementReserve(transaction, { paymentId: payment.id, orderId: order.id, providerCaseReference: input.event.providerCaseReference,
        currency: payment.currency, merchantId: order.merchantId, creatorId: allocation.creatorId, owners, reason: "Provider chargeback opened.", occurredAt: input.event.occurredAt });
      if (!isExtra) {
        await markOrderDisputed(transaction, order, actor, input.event.providerCaseReference);
        await freezeOrderPayouts(transaction, order.id, actor, "Provider chargeback opened; settlement is reserved.", input.event.occurredAt);
      }
      await createOperationsAlert(transaction, { type: "provider_chargeback_opened", entityType: "payment", entityId: payment.id, severity: "warning",
        message: isExtra ? `A provider chargeback opened on extra payment ${payment.id} for order ${order.orderNumber}. The order and the seller's payout did not change.`
          : "A provider chargeback opened and the affected settlement was reserved.", details: { provider: input.provider, providerCaseReference: input.event.providerCaseReference, amount: input.event.amount, currency: input.event.currency } });
      if (input.notificationProvider && !isExtra) await queueChargebackOpenedNotification(transaction, { order, payment, event: input.event, provider: input.notificationProvider, traceId: `payment-adjustment:${input.event.eventId}` });
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "observed", isExtra ? "Provider chargeback opened on an extra payment." : "Provider chargeback opened and settlement was reserved.");
      return { outcome: "observed", payment, order: await getOrder(transaction, order.id) };
    }
    if (input.event.status === "won") {
      await releaseSettlementReserve(transaction, { providerCaseReference: input.event.providerCaseReference, occurredAt: input.event.occurredAt });
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "applied", isExtra ? "Chargeback on an extra payment was won; the money is still held for the buyer."
        : "Chargeback was won and its reserve was released; the payout goes through the normal checks again.");
      if (!isExtra) await restoreOrderAfterWonChargeback(transaction, payment.id, actor);
      return { outcome: "applied", payment, order: await getOrder(transaction, order.id) };
    }

    const appliedBefore = await appliedOwners(transaction, payment.id);
    const remainingBefore = subtractOwners(allocation.owners, appliedBefore);
    assertOwnerAllocation(owners, input.event.amount, remainingBefore);
    const ledgerCaseReference = attempt ? `refund-attempt:${attempt.id}` : input.event.providerCaseReference;
    const cumulative = ownerTotal(appliedBefore) + input.event.amount;
    const ledger = isExtra ? {
      transaction: await postExtraPaymentAdjustment(transaction, { payment, amount: input.event.amount, adjustmentType: input.event.adjustmentType,
        sourceEventId: `${input.provider}:${input.event.eventId}`, occurredAt: input.event.occurredAt, fullyReturned: cumulative === payment.amount }),
      negativeBalances: [],
    } : await postPaymentAdjustmentLedger(transaction, {
      paymentId: payment.id, order, currency: payment.currency, owners,
      adjustmentType: input.event.adjustmentType, sourceEventId: `${input.provider}:${input.event.eventId}`,
      providerCaseReference: ledgerCaseReference, occurredAt: input.event.occurredAt, creatorId: allocation.creatorId,
    });
    const nextPaymentStatus = cumulative === payment.amount ? "refunded" : "partially_refunded";
    await transaction.execute("UPDATE payments SET status = $1, updated_at = $2 WHERE id = $3 AND status IN ('confirmed', 'partially_refunded')", [nextPaymentStatus, input.event.occurredAt, payment.id]);
    if (cumulative === payment.amount && !isExtra) await transaction.execute("UPDATE orders SET status = 'refunded', updated_at = $1 WHERE id = $2 AND status IN ('paid', 'completed', 'delivered', 'disputed', 'refund_requested')", [input.event.occurredAt, order.id]);
    if (!isExtra) await freezeOrderPayouts(transaction, order.id, actor, `Payment ${input.event.adjustmentType} reduced the funded settlement.`, input.event.occurredAt);
    if (attempt) {
      await transaction.execute("UPDATE payment_adjustment_attempts SET status = 'succeeded', provider_reference = COALESCE(provider_reference, $1), provider_case_reference = $2, failure_reason = NULL, completed_at = $3, updated_at = $4 WHERE id = $5 AND status IN ('queued', 'processing', 'reconciling')", [input.event.providerCaseReference, input.event.providerCaseReference, input.event.occurredAt, new Date().toISOString(), attempt.id]);
    }
    await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "applied", "Provider adjustment posted once against the original settlement allocation.");
    if (ledger.negativeBalances.length > 0) await createOperationsAlert(transaction, {
      type: "negative_settlement_balance", entityType: "payment", entityId: payment.id, severity: "critical",
      message: "A provider adjustment exceeded unpaid settlement and created a visible owner recovery balance.",
      details: { provider: input.provider, providerCaseReference: input.event.providerCaseReference, negativeBalances: ledger.negativeBalances },
    });
    const refundCommand = attempt?.outboxCommandId
      ? await getOutboxCommand<PaymentRefundCommandPayload>(transaction, attempt.outboxCommandId) : undefined;
    const notificationProvider = refundCommand?.payload.notificationProvider ?? input.notificationProvider;
    if (notificationProvider) {
      const queue = () => queueAdjustmentNotifications(transaction, {
        order, payment, event: input.event, isFullyRefunded: cumulative === payment.amount, isExtra, provider: notificationProvider,
      });
      if (refundCommand) await withExecutionTrace("outbox", refundCommand, queue);
      else await queue();
    }
    await insertAuditLogAsync(transaction, { actor, action: `payment.${input.event.adjustmentType}_applied`, entityType: "payment", entityId: payment.id,
      before: { payment, order }, after: { payment: await getPayment(transaction, payment.id), order: await getOrder(transaction, order.id), owners, journalTransactionId: ledger.transaction.id, negativeBalances: ledger.negativeBalances } });
    return { outcome: "applied", payment: await getPayment(transaction, payment.id), order: await getOrder(transaction, order.id) };
  }));
}

export async function getPaymentAdjustmentAttempt(db: AppDatabase, id: string): Promise<PaymentAdjustmentAttempt> {
  const row = await db.queryOne<AttemptRow>("SELECT * FROM payment_adjustment_attempts WHERE id = $1", [id]);
  if (!row) throw new Error(`Payment adjustment attempt not found: ${id}`);
  return mapAttempt(row);
}

export async function pollPaymentAdjustmentAttempt(
  db: AppDatabase,
  input: { actor: AuditActor; attemptId: string; provider: PaymentProvider; note: string },
): Promise<PaymentAdjustmentAttempt> {
  await assertFinanceAdmin(db, input.actor);
  const note = required(input.note, "Refund polling note");
  const attempt = await getPaymentAdjustmentAttempt(db, input.attemptId);
  if (attempt.provider !== input.provider.name) throw new Error("Refund attempt belongs to a different provider.");
  if (!attempt.providerReference) throw new Error("Refund attempt has no provider reference to poll.");
  if (!input.provider.getRefundStatus) throw new Error("Configured payment provider does not support refund status polling.");
  const result: PaymentRefundStatusResult = await input.provider.getRefundStatus({ providerReference: attempt.providerReference, idempotencyKey: attempt.idempotencyKey, timeoutMs: 10_000 });
  if (result.providerReference !== attempt.providerReference) throw new Error("Provider refund status reference does not match the local attempt.");
  if (result.amount !== undefined && result.amount !== attempt.amount) throw new Error("Provider refund status amount does not match the local attempt.");
  if (result.currency !== undefined && result.currency !== attempt.currency) throw new Error("Provider refund status currency does not match the local attempt.");
  const payment = await getPayment(db, attempt.paymentId);
  await processPaymentAdjustmentEvent(db, {
    provider: input.provider.name,
    actor: input.actor,
    event: { kind: "adjustment", eventId: `refund-poll:${attempt.id}:${result.observedAt}:${result.status}`,
      providerReference: payment.providerReference, providerCaseReference: attempt.providerReference,
      adjustmentType: "refund", status: result.status, amount: attempt.amount, currency: attempt.currency,
      occurredAt: result.observedAt, rawPayload: { providerResult: result.rawPayload, operationsNote: note } },
  });
  return await getPaymentAdjustmentAttempt(db, attempt.id);
}

export async function paymentAdjustmentOperationsPage(db: AppDatabase) {
  return {
    attempts: (await db.query<AttemptRow>("SELECT * FROM payment_adjustment_attempts ORDER BY created_at DESC, id DESC LIMIT 200")).map(mapAttempt),
    evidence: await db.query("SELECT * FROM payment_adjustment_evidence ORDER BY created_at DESC, id DESC LIMIT 300"),
    reserves: await db.query("SELECT * FROM settlement_reserve_lots ORDER BY created_at DESC, id DESC LIMIT 200"),
    negativeBalances: await db.query("SELECT * FROM settlement_negative_balances WHERE amount > 0 ORDER BY amount DESC, owner_type, owner_id"),
    alerts: await db.query("SELECT * FROM financial_operations_alerts WHERE status = 'open' ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, created_at, id"),
  };
}

async function adjustmentAllocation(db: AppDatabase, order: OrderRecord, payment: PaymentRecord, isExtra: boolean): Promise<{ owners: SettlementAdjustmentOwners; creatorId?: string }> {
  // Neo holds all of an extra payment for the buyer; no seller, creator or courier owns a part of it.
  if (isExtra) return { owners: { ...zeroOwners(), neo: payment.amount } };
  const result = await settlementAllocationForPayment(db, { order, payment });
  return { owners: result.allocation.capturedOwners, creatorId: result.creatorId };
}

async function appliedOwners(db: AppDatabase, paymentId: string): Promise<SettlementAdjustmentOwners> {
  const rows = await db.query<{ owner_allocation_json: string }>(
    `SELECT owner_allocation_json FROM payment_adjustment_evidence
     WHERE payment_id = $1 AND outcome = 'applied' AND provider_status IN ('succeeded', 'lost')`,
    [paymentId],
  );
  return rows.reduce((sum, row) => addOwners(sum, JSON.parse(row.owner_allocation_json) as SettlementAdjustmentOwners), zeroOwners());
}

async function findAttempt(db: AppDatabase, paymentId: string, providerCaseReference: string): Promise<PaymentAdjustmentAttempt | undefined> {
  const row = await db.queryOne<AttemptRow>(
    `SELECT * FROM payment_adjustment_attempts WHERE payment_id = $1
     AND (provider_reference = $2 OR provider_case_reference = $2 OR status IN ('queued', 'processing', 'reconciling'))
     ORDER BY CASE WHEN provider_reference = $2 OR provider_case_reference = $2 THEN 0 ELSE 1 END, created_at ASC LIMIT 1`,
    [paymentId, providerCaseReference],
  );
  return row ? mapAttempt(row) : undefined;
}

async function insertEvidence(db: AppDatabase, input: { provider: PaymentProviderName; event: PaymentAdjustmentWebhookEvent; inboxEventId?: string; actor?: AuditActor }, paymentId: string, attemptId: string | undefined, owners: SettlementAdjustmentOwners, outcome: string, note: string) {
  const actor = input.actor ?? { actorType: "provider" as const, actorId: input.provider };
  const id = randomUUID();
  const inserted = await db.execute(
    `INSERT INTO payment_adjustment_evidence
     (id, payment_adjustment_attempt_id, inbox_event_id, payment_id, provider, provider_event_id, provider_case_reference,
      adjustment_type, provider_status, amount, currency, owner_allocation_json, outcome, note, actor_type, actor_id, occurred_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     ON CONFLICT (provider, provider_event_id) DO NOTHING`,
    [id, attemptId ?? null, input.inboxEventId ?? null, paymentId, input.provider, input.event.eventId,
      input.event.providerCaseReference, input.event.adjustmentType, input.event.status, input.event.amount, input.event.currency,
      JSON.stringify(owners), outcome, note, actor.actorType, actor.actorId, input.event.occurredAt, new Date().toISOString()],
  );
  if (inserted.changes === 1) await insertAuditLogAsync(db, { actor, action: "payment.adjustment_evidence_recorded", entityType: "payment_adjustment_evidence", entityId: id, before: null,
    after: { paymentId, attemptId: attemptId ?? null, provider: input.provider, providerEventId: input.event.eventId, providerCaseReference: input.event.providerCaseReference, adjustmentType: input.event.adjustmentType, providerStatus: input.event.status, amount: input.event.amount, currency: input.event.currency, owners, outcome, note } });
}

async function recordConflict(db: AppDatabase, input: { provider: PaymentProviderName; event: PaymentAdjustmentWebhookEvent; inboxEventId?: string; actor?: AuditActor }, payment: PaymentRecord, order: OrderRecord, note: string, attempt?: PaymentAdjustmentAttempt) {
  const owners = attempt?.owners ?? zeroOwners();
  await insertEvidence(db, input, payment.id, attempt?.id, owners, "conflict", note);
  await createOperationsAlert(db, { type: "payment_adjustment_conflict", entityType: "payment", entityId: payment.id, severity: "critical", message: note, details: { provider: input.provider, eventId: input.event.eventId } });
  return { outcome: "conflict" as const, payment, order };
}

const BEFORE_PAYMENT_NOTE = "Reported before Neo saw the payment arrive; applied when the payment is confirmed.";
const BEFORE_PAYMENT_ALERT = "payment_adjustment_before_payment";

/** Neo has not seen this payment arrive, so there is no money, order or payout to change yet. */
async function recordBeforePayment(db: AppDatabase, input: Parameters<typeof insertEvidence>[1], payment: PaymentRecord, order: OrderRecord) {
  const { event } = input;
  await insertEvidence(db, input, payment.id, undefined, zeroOwners(), "observed", BEFORE_PAYMENT_NOTE);
  await alertStaff(db, { type: BEFORE_PAYMENT_ALERT, entityId: `${payment.id}:${event.eventId}`, order, payment, now: new Date().toISOString(),
    message: `The provider reported a ${event.adjustmentType} (${event.status}) of ${amountText(event)} on payment ${payment.id} for order ${order.orderNumber}, but Neo has not seen that payment arrive: it is ${payment.status}. Neo changed nothing. If the payment is confirmed later, Neo applies this by itself and closes this alert. Check the payment with the provider and do not refund it again.` });
  return { outcome: "observed" as const, payment, order };
}

/** What the provider reported for a payment before its confirmation. Earlier versions applied it at once. */
export async function adjustmentsBeforePayment(db: AppDatabase, paymentId: string): Promise<{ waiting: boolean; applied: boolean }> {
  const rows = await db.query<{ note: string; outcome: string; provider_status: string }>("SELECT note, outcome, provider_status FROM payment_adjustment_evidence WHERE payment_id = $1", [paymentId]);
  return { waiting: rows.some((row) => row.note === BEFORE_PAYMENT_NOTE),
    applied: rows.some((row) => row.outcome === "applied" && ["succeeded", "lost"].includes(row.provider_status)) };
}

export async function reportPaymentAfterRefund(db: AppDatabase, { order, payment }: { order: OrderRecord; payment: PaymentRecord }): Promise<void> {
  await alertStaff(db, { type: "payment_confirmed_after_refund", entityId: payment.id, order, payment, now: new Date().toISOString(),
    message: `The provider confirmed payment ${payment.id} of ${amountText(payment)} for order ${order.orderNumber} after its refund was already recorded. Neo did not hold the money or tell the buyer. The old refund may have changed the order and the seller's balance by mistake, so a developer must check the records. Do not refund this payment again.` });
}

/** Applies what was reported before the payment was confirmed. Safe to repeat. Call it without holding the payment's row lock. */
export async function applyAdjustmentsBeforePayment(db: AppDatabase, payment: PaymentRecord, notificationProvider?: string): Promise<boolean> {
  const rows = await db.query<{ provider_event_id: string; provider_case_reference: string; adjustment_type: PaymentAdjustmentWebhookEvent["adjustmentType"]; provider_status: PaymentAdjustmentWebhookEvent["status"]; amount: number; currency: Currency; occurred_at: string }>(
    "SELECT * FROM payment_adjustment_evidence WHERE payment_id = $1 AND note = $2 ORDER BY created_at, id", [payment.id, BEFORE_PAYMENT_NOTE]);
  for (const row of rows) {
    await processPaymentAdjustmentEvent(db, { provider: payment.provider, notificationProvider, event: { kind: "adjustment", eventId: `${row.provider_event_id}:after-payment`,
      providerReference: payment.providerReference, providerCaseReference: row.provider_case_reference, adjustmentType: row.adjustment_type, status: row.provider_status,
      amount: row.amount, currency: row.currency, occurredAt: row.occurred_at, rawPayload: {} } });
    await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE alert_type = $2 AND entity_type = 'payment' AND entity_id = $3 AND status = 'open'",
      [new Date().toISOString(), BEFORE_PAYMENT_ALERT, `${payment.id}:${row.provider_event_id}`]);
  }
  return rows.length > 0;
}

/** A queued refund has not reached the provider yet, and one with another reference is not this one. */
function isRefundNeoSent(attempt: PaymentAdjustmentAttempt | undefined, event: PaymentAdjustmentWebhookEvent): boolean {
  if (!attempt) return false;
  return attempt.providerReference ? attempt.providerReference === event.providerCaseReference : attempt.status !== "queued";
}

/** The provider names only the link, not which of its two charges went back, so a person must look. */
async function holdForStaff(db: AppDatabase, input: Parameters<typeof insertEvidence>[1], payment: PaymentRecord, order: OrderRecord) {
  const { event } = input;
  await insertEvidence(db, input, payment.id, undefined, zeroOwners(), "conflict", "Payment was charged twice and Neo did not start this; not applied.");
  await alertStaff(db, { type: "payment_adjustment_held", entityId: `${payment.id}:${event.providerCaseReference}`, order, payment, now: new Date().toISOString(),
    message: `The provider reported a ${event.adjustmentType} of ${amountText(event)} on payment ${payment.id} for order ${order.orderNumber}. This payment was charged twice and Neo did not start this ${event.adjustmentType}, so Neo did not apply it to the order or the seller's payout. Check with the provider which transaction was returned. If it was the second charge, nothing more is needed. If it was the order's own payment, a developer must correct the records.` });
  return { outcome: "conflict" as const, payment, order };
}

const CHARGEBACK_ORDER_STATUSES = ["paid", "delivered", "completed", "refund_requested"];

async function markOrderDisputed(db: AppDatabase, order: OrderRecord, actor: AuditActor, providerCaseReference: string) {
  if (order.status === "disputed") return;
  if (!CHARGEBACK_ORDER_STATUSES.includes(order.status)) throw new Error(`Order in ${order.status} cannot enter provider dispute state.`);
  await db.execute("UPDATE orders SET status = 'disputed', updated_at = $1 WHERE id = $2", [new Date().toISOString(), order.id]);
  await insertAuditLogAsync(db, { actor, action: "order.provider_chargeback_opened", entityType: "order", entityId: order.id, before: order, after: { order: await getOrder(db, order.id), providerCaseReference } });
}

/**
 * Returns a disputed order to the status it had before the chargeback, once every chargeback has ended with a win.
 * This moves no money. The payout's normal eligibility checks read the order again. Call it under the payment lock.
 */
export async function restoreOrderAfterWonChargeback(db: AppDatabase, paymentId: string, actor: AuditActor): Promise<boolean> {
  const payment = await getPayment(db, paymentId);
  const order = await getOrder(db, payment.orderId);
  if (payment.status !== "confirmed" || order.status !== "disputed" || await latestReturnCaseForOrder(db, order.id)) return false;
  const cases = await db.queryOne<{ won: number; open: number; refunds: number }>(
    `SELECT
       (SELECT COUNT(*) FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_status = 'won' AND outcome = 'applied') AS won,
       (SELECT COUNT(*) FROM payment_adjustment_evidence opened WHERE opened.payment_id = $1 AND opened.provider_status = 'opened'
          AND NOT EXISTS (SELECT 1 FROM payment_adjustment_evidence ended WHERE ended.payment_id = $1 AND ended.outcome = 'applied'
            AND ended.provider_status IN ('won', 'lost') AND ended.provider_case_reference = opened.provider_case_reference)) AS open,
       (SELECT COUNT(*) FROM payment_adjustment_attempts WHERE payment_id = $1 AND status IN ('queued', 'processing', 'reconciling')) AS refunds`,
    [paymentId],
  );
  if (!cases || Number(cases.won) === 0 || Number(cases.open) > 0 || Number(cases.refunds) > 0) return false;
  // Only the chargeback's own change is undone. If the order changed again for another reason, it stays disputed.
  const lastChange = await db.queryOne<{ action: string; before_snapshot: string | null }>(
    `SELECT action, before_snapshot FROM audit_logs WHERE entity_type = 'order' AND entity_id = $1
       AND action IN ('order.provider_chargeback_opened', 'order.provider_chargeback_won', 'order.status_changed', 'order.refund_requested_by_buyer')
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [order.id],
  );
  if (lastChange?.action !== "order.provider_chargeback_opened" || !lastChange.before_snapshot) return false;
  const { status } = JSON.parse(lastChange.before_snapshot) as { status?: string };
  if (!status || !CHARGEBACK_ORDER_STATUSES.includes(status)) return false;
  await db.execute("UPDATE orders SET status = $1, updated_at = $2 WHERE id = $3 AND status = 'disputed'", [status, new Date().toISOString(), order.id]);
  await insertAuditLogAsync(db, { actor, action: "order.provider_chargeback_won", entityType: "order", entityId: order.id, before: order, after: { order: await getOrder(db, order.id) } });
  return true;
}

/** Call inside a transaction that holds the payment and payout locks, so attempt, command and payout change together. */
async function freezeOrderPayouts(db: AppDatabase, orderId: string, actor: AuditActor, reason: string, now: string) {
  await db.execute("UPDATE payouts SET status = 'held', amount = 0, reason = $1, updated_at = $2 WHERE order_id = $3 AND status IN ('pending', 'eligible', 'held', 'dispute_held')", [reason, now, orderId]);
  await cancelQueuedPayoutTransfers(db, { orderId, actor, reason, now });
}

async function moveAttemptToProcessing(db: AppDatabase, id: string) {
  const now = new Date().toISOString();
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'processing', started_at = COALESCE(started_at, $1), failure_reason = NULL, updated_at = $2 WHERE id = $3 AND status IN ('queued', 'reconciling')", [now, now, id]);
}

async function markAttemptReconciling(db: AppDatabase, id: string, reason: string, providerReference?: string) {
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'reconciling', provider_reference = COALESCE($1, provider_reference), provider_case_reference = COALESCE($1, provider_case_reference), failure_reason = $2, updated_at = $3 WHERE id = $4 AND status IN ('queued', 'processing', 'reconciling')", [providerReference ?? null, reason, new Date().toISOString(), id]);
}

async function failAttempt(db: AppDatabase, id: string, reason: string, providerReference?: string) {
  const now = new Date().toISOString();
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'failed', provider_reference = COALESCE($1, provider_reference), failure_reason = $2, completed_at = $3, updated_at = $4 WHERE id = $5 AND status IN ('queued', 'processing', 'reconciling')", [providerReference ?? null, reason, now, now, id]);
}

async function createOperationsAlert(db: AppDatabase, input: { type: string; entityType: string; entityId: string; severity: "warning" | "critical"; message: string; details: unknown }) {
  await db.execute(
    `INSERT INTO financial_operations_alerts
     (id, alert_type, entity_type, entity_id, severity, message, details_json, status, created_at, resolved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', $8, NULL)
     ON CONFLICT (alert_type, entity_type, entity_id, status) DO NOTHING`,
    [randomUUID(), input.type, input.entityType, input.entityId, input.severity, input.message, JSON.stringify(input.details), new Date().toISOString()],
  );
}

async function queueAdjustmentNotifications(
  db: AppDatabase,
  input: { order: OrderRecord; payment: PaymentRecord; event: PaymentAdjustmentWebhookEvent; isFullyRefunded: boolean; isExtra: boolean; provider: string },
) {
  const buyer = await getUser(db, input.order.buyerId);
  const merchant = await getMerchant(db, input.order.merchantId);
  const owner = await getUser(db, merchant.ownerUserId);
  const amount = `${input.event.currency} ${(input.event.amount / 100).toFixed(2)}`;
  const full = input.isFullyRefunded;
  const buyerBody = input.isExtra
    ? `A ${amount} refund was confirmed for an extra payment on order ${input.order.orderNumber}.${orderIsClosed(input.order) ? "" : " Your order has not changed."} Your bank or card provider controls when it appears in your account.`
    : full
    ? `A ${amount} refund was confirmed for order ${input.order.orderNumber}; the payment is now fully refunded. Your bank or card provider controls when it appears in your account.`
    : `A partial ${amount} refund for order ${input.order.orderNumber} was confirmed by the payment provider. The remaining payment is still recorded on the order.`;
  const sellerBody = `A ${amount} ${input.event.adjustmentType} was confirmed for order ${input.order.orderNumber}; the payment is ${full ? "now fully refunded" : "partially refunded"}. The affected payout value is held or reversed; check your payout ledger for any recovery balance.`;
  // The seller was never credited for an extra payment, so there is nothing to tell them.
  const notices = input.isExtra ? [[buyer.phoneNumber, buyerBody]] as const : [[buyer.phoneNumber, buyerBody], [owner.phoneNumber, sellerBody]] as const;
  for (const [recipient, body] of notices) {
    await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send",
      aggregateType: "payment_adjustment_notice",
      aggregateId: input.payment.id,
      payload: { message: { toPhoneNumber: recipient, messageType: "text", body } },
      idempotencyKey: `payment-adjustment:${input.event.eventId}:notice:${recipient}`,
      orderingSequence: recipient === buyer.phoneNumber ? 0 : 1,
      provider: input.provider,
    });
  }
}

async function queueChargebackOpenedNotification(
  db: AppDatabase,
  input: { order: OrderRecord; payment: PaymentRecord; event: PaymentAdjustmentWebhookEvent; provider: string; traceId: string },
) {
  const merchant = await getMerchant(db, input.order.merchantId);
  const owner = await getUser(db, merchant.ownerUserId);
  const amount = `${input.event.currency} ${(input.event.amount / 100).toFixed(2)}`;
  await enqueueOutboxCommand(db, {
    commandType: "whatsapp_send", aggregateType: "payment_adjustment_notice", aggregateId: input.payment.id,
    payload: { message: { toPhoneNumber: owner.phoneNumber, messageType: "text", body: `A ${amount} provider chargeback opened for order ${input.order.orderNumber}. The affected payout value is reserved while the case is reviewed; no final loss has been posted yet.` } },
    idempotencyKey: `payment-adjustment:${input.event.eventId}:chargeback-open:${owner.phoneNumber}`,
    orderingSequence: 0, provider: input.provider, traceId: input.traceId,
  });
}

async function assertFinanceAdmin(db: AppDatabase, actor: AuditActor) {
  if (actor.actorType !== "user" && actor.actorType !== "admin") throw new Error("Finance operations requires an authenticated admin.");
  const user = await getUser(db, actor.actorId);
  if (!user.roles.some((role) => ["ops_admin", "super_admin"].includes(role))) throw new Error("Finance operations admin access is required.");
  return user;
}

async function attemptByIdempotencyKey(db: AppDatabase, idempotencyKey: string) {
  return await db.queryOne<AttemptRow>("SELECT * FROM payment_adjustment_attempts WHERE idempotency_key = $1", [idempotencyKey]);
}

function mapAttempt(row: AttemptRow): PaymentAdjustmentAttempt {
  return { id: row.id, paymentId: row.payment_id, orderId: row.order_id, outboxCommandId: row.outbox_command_id ?? undefined,
    adjustmentType: row.adjustment_type, status: row.status, provider: row.provider, providerReference: row.provider_reference ?? undefined,
    providerCaseReference: row.provider_case_reference ?? undefined, idempotencyKey: row.idempotency_key, amount: row.amount,
    currency: row.currency, owners: JSON.parse(row.owner_allocation_json), reason: row.reason,
    requestedBy: { actorType: row.requested_by_type, actorId: row.requested_by_id }, failureReason: row.failure_reason ?? undefined,
    startedAt: row.started_at ?? undefined, completedAt: row.completed_at ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at };
}

function zeroOwners(): SettlementAdjustmentOwners { return { merchant: 0, creator: 0, courier: 0, neo: 0 }; }
function ownerTotal(owners: SettlementAdjustmentOwners): number { return owners.merchant + owners.creator + owners.courier + owners.neo; }
function addOwners(left: SettlementAdjustmentOwners, right: SettlementAdjustmentOwners): SettlementAdjustmentOwners {
  return { merchant: left.merchant + right.merchant, creator: left.creator + right.creator, courier: left.courier + right.courier, neo: left.neo + right.neo };
}
function subtractOwners(left: SettlementAdjustmentOwners, right: SettlementAdjustmentOwners): SettlementAdjustmentOwners {
  const result = { merchant: left.merchant - right.merchant, creator: left.creator - right.creator, courier: left.courier - right.courier, neo: left.neo - right.neo };
  if (Object.values(result).some((value) => value < 0)) throw new Error("Applied adjustments exceed the original settlement allocation.");
  return result;
}
function assertOwnerAllocation(owners: SettlementAdjustmentOwners, amount: number, remaining: SettlementAdjustmentOwners) {
  if (ownerTotal(owners) !== amount || Object.values(owners).some((value) => !Number.isSafeInteger(value) || value < 0)) throw new Error("Adjustment owner allocation must exactly equal the refund amount in minor units.");
  for (const owner of Object.keys(owners) as Array<keyof SettlementAdjustmentOwners>) if (owners[owner] > remaining[owner]) throw new Error(`Adjustment exceeds remaining ${owner} allocation.`);
}
function proportionalOwners(remaining: SettlementAdjustmentOwners, amount: number): SettlementAdjustmentOwners {
  const total = ownerTotal(remaining);
  if (amount === total) return { ...remaining };
  const owners = zeroOwners();
  for (const owner of ["creator", "courier", "neo"] as const) owners[owner] = Math.floor(amount * remaining[owner] / total);
  owners.merchant = amount - owners.creator - owners.courier - owners.neo;
  if (owners.merchant > remaining.merchant) {
    let excess = owners.merchant - remaining.merchant;
    owners.merchant = remaining.merchant;
    for (const owner of ["creator", "courier", "neo"] as const) {
      const capacity = remaining[owner] - owners[owner];
      const move = Math.min(excess, capacity);
      owners[owner] += move;
      excess -= move;
    }
  }
  assertOwnerAllocation(owners, amount, remaining);
  return owners;
}
function required(value: string, label: string) { const text = value.trim(); if (!text) throw new Error(`${label} is required.`); return text; }
