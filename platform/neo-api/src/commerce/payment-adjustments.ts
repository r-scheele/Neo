import { withExecutionTrace } from "../shared/request-correlation";
import { randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "../shared/audit";
import { getMerchant, getUser } from "./commerce";
import { latestReturnCaseForOrder } from "./disputes";
import type { AppDatabase } from "../shared/db";
import { AmbiguousProviderError, DeferredCommandError, enqueueOutboxCommand, getOutboxCommand, keepRefundClaim, type InboxEvent, type OutboxCommand } from "../shared/durable-queue";
import { isErasedPhone, type Currency, type PaymentProviderName } from "../shared/domain";
import { alertStaff, amountText, CHARGED_TWICE_ALERT, isExtraPayment, mayBeSecondCharge, orderIsClosed, postExtraPaymentAdjustment } from "../shared/finance/extra-payments";
import {
  chargebackLosses,
  isCaseReserved,
  isPartlyLost,
  platformClearingBalance,
  postPaymentAdjustmentLedger,
  postSettlementReserve,
  releaseSettlementReserve,
  returnUnusedReserves,
  settlementAllocationForPayment,
  whyMoneyIsUnsure,
  type SettlementAdjustmentOwners,
} from "../shared/finance/ledger";
import { getOrder, type OrderRecord } from "./orders";
import { executeOperationalEffect } from "../shared/operations/convergence-scanner";
import { cancelQueuedPayoutTransfers, withOrderPayoutLocks } from "../shared/payout-execution";
import {
  getPayment,
  hasUnreadAdjustment,
  lockPaymentWithOrder,
  NO_REFUND_REFERENCE,
  type PaymentAdjustmentWebhookEvent,
  type PaymentProvider,
  type PaymentRecord,
  type PaymentRefundResult,
  RefundMismatchError,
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

/**
 * Workers from before the checks that `deliverPaymentRefundCommand` makes just before it sends would send a refund without them,
 * and again after a lost answer. They do not know this version, so they refuse the command and send nothing.
 */
export const REFUND_COMMAND_CONTRACT = "neo-commerce-refund-commands-v2";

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
  if (!isExtra && !await orderAllowsRefund(db, order, payment)) throw new Error("Refund execution requires a buyer refund request or dispute state.");

  const allocation = await adjustmentAllocation(db, order, payment, isExtra);
  const applied = await appliedOwners(db, payment.id);
  const remaining = subtractOwners(allocation.owners, applied);
  const remainingAmount = ownerTotal(remaining);
  const amount = input.amount ?? remainingAmount;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > remainingAmount) throw new Error("Refund amount exceeds the remaining captured allocation.");
  if (amount !== remainingAmount && !input.owners) throw new Error("Partial refunds require an explicit original-owner allocation.");
  const owners = input.owners ?? remaining;
  assertOwnerAllocation(owners, amount, remaining);
  // A second click finds the refund that still runs. One that failed is over, and asking again makes a new one.
  const running = await db.queryOne<AttemptRow>("SELECT * FROM payment_adjustment_attempts WHERE payment_id = $1 AND status IN ('queued', 'processing', 'reconciling') LIMIT 1", [payment.id]);
  if (running) return await sameRefund(db, running, owners);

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
    if (active) return await sameRefund(transaction, active, owners);
    // An earlier refund that staff ended as not made can be counted while the balances were read. Then this one would pay it again.
    if (ownerTotal(await appliedOwners(transaction, payment.id)) !== ownerTotal(applied)) throw new Error("Another refund or chargeback on this payment was counted just now. No refund was queued. Look at the payment again first.");
    const attemptId = randomUUID();
    const now = new Date().toISOString();
    await closeEndedRefundCommands(transaction, payment.id, now);
    const key = `payment:${payment.id}:refund:${ownerTotal(applied) + amount}:v`;
    const earlier = await transaction.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payment_adjustment_attempts WHERE payment_id = $1 AND starts_with(idempotency_key, $2)", [payment.id, key]);
    const idempotencyKey = `${key}${Number(earlier?.count ?? 0) + 1}`;
    await transaction.execute(
      `INSERT INTO payment_adjustment_attempts
       (id, payment_id, order_id, outbox_command_id, adjustment_type, status, provider, provider_reference,
        provider_case_reference, idempotency_key, amount, currency, owner_allocation_json, reason,
        requested_by_type, requested_by_id, failure_reason, started_at, completed_at, created_at, updated_at)
       VALUES ($1, $2, $3, NULL, 'refund', 'queued', $4, NULL, NULL, $5, $6, $7, $8, $9, $10, $11, $12, NULL, NULL, $13, $14)`,
      [attemptId, payment.id, order.id, input.provider.name, idempotencyKey, amount, payment.currency,
        JSON.stringify(owners), reason, input.actor.actorType, input.actor.actorId, await refundWaitsFor(transaction, payment.id) ?? null, now, now],
    );
    const queued = await enqueueOutboxCommand<PaymentRefundCommandPayload>(transaction, {
      commandType: "payment_refund",
      commandContractVersion: REFUND_COMMAND_CONTRACT,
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

/** An order that came back after a chargeback was lost for a part was disputed before, so its rest can be refunded in any status. */
async function orderAllowsRefund(db: AppDatabase, order: OrderRecord, payment: PaymentRecord): Promise<boolean> {
  return ["refund_requested", "disputed"].includes(order.status) || await isPartlyLost(db, payment);
}

/** The refund that has not ended yet, if staff ask for the same one. Another one must wait for it. */
async function sameRefund(db: AppDatabase, active: AttemptRow, owners: SettlementAdjustmentOwners) {
  const attempt = mapAttempt(active);
  if (!active.outbox_command_id || !fitsOwners(owners, attempt.owners) || !fitsOwners(attempt.owners, owners)) throw new Error("Another payment adjustment is already active.");
  return { attempt, command: await getOutboxCommand<PaymentRefundCommandPayload>(db, active.outbox_command_id), duplicate: true };
}

/** The queue sends nothing more for a payment while an earlier command of it is unfinished, also when its refund ended. */
async function closeEndedRefundCommands(db: AppDatabase, paymentId: string, now: string): Promise<void> {
  const ended = await db.query<{ id: string; status: string; refund: PaymentAdjustmentStatus }>(
    `SELECT command.id, command.status, attempt.status AS refund FROM outbox_commands command JOIN payment_adjustment_attempts attempt ON attempt.outbox_command_id = command.id
     WHERE attempt.payment_id = $1 AND attempt.status IN ('succeeded', 'failed', 'cancelled') AND command.status NOT IN ('completed', 'cancelled') FOR UPDATE OF command`, [paymentId]);
  if (ended.some((command) => command.status === "processing")) throw new Error("An earlier refund of this payment is still closing. Try again shortly.");
  for (const { id, refund } of ended) {
    await db.execute("UPDATE outbox_commands SET status = $1, updated_at = $2 WHERE id = $3", [refund === "succeeded" ? "completed" : "cancelled", now, id]);
  }
}

/** Why a refund may not be sent yet: a chargeback can still take the same money back, and then the buyer would get it twice. */
async function refundWaitsFor(db: AppDatabase, paymentId: string, except?: string): Promise<string | undefined> {
  if ((await openedOnOrder(db, paymentId)).length) return "Waiting: a chargeback on this payment is open. Neo sends the refund when the chargeback has ended, if the money is still there.";
  if (await hasUnreadAdjustment(db, await getPayment(db, paymentId))) return "Waiting: Neo did not process another refund or chargeback message about this payment yet. If that message failed, staff must replay it first.";
  const unsure = await whyMoneyIsUnsure(db, paymentId, except);
  return unsure && `Waiting: first ${unsure === "question" ? "answer the open question about this payment" : 'check the amount on this payment that Neo could not count, and close its alert "payment_adjustment_conflict"'} under Open operations alerts. Neo sends the refund after that, if the money is still there.`;
}

const REFUND_WAIT_MS = 15 * 60_000;
/** How long Neo tries again when it could not send a refund, before it ends as failed and staff can repeat it. */
const REFUND_RETRY_MS = 2 * 60 * 60_000;
/** How long Neo looks for a refund at the provider when the answer never arrived. After that only the provider's event or staff can end it. */
const REFUND_SEARCH_MS = 24 * 60 * 60_000;
/** How long a repeat waits when Neo cannot search for the refund that staff ended before it. */
const REFUND_CHECK_MS = 60 * 60_000;
/** How soon Neo tries again when even the error could not be saved, for example because the database restarts. */
const REFUND_ERROR_MS = 60_000;
/** A search that gave no sign for this long has stopped. Each look at the provider ends after ten seconds. */
const REFUND_SIGN_MS = 2 * 60_000;

/** The refund ended, so its command has nothing left to do. */
class RefundEndedError extends Error {}
/** The errors that say what becomes of the command. Any other error only interrupted the work. */
const isDecided = (error: unknown) => error instanceof RefundEndedError || error instanceof DeferredCommandError || error instanceof AmbiguousProviderError;
/** False only for a refund that Neo certainly never asked the provider for: it is marked before the call. */
const mayBeSent = (attempt: PaymentAdjustmentAttempt) => attempt.status !== "queued" || attempt.startedAt !== undefined;
const isOpenRefund = (attempt: PaymentAdjustmentAttempt) => ["queued", "processing", "reconciling"].includes(attempt.status);
const retryingSince = (command: OutboxCommand) => (command.response as { retryingSince?: string } | undefined)?.retryingSince ?? new Date().toISOString();
const errorCause = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/[.\s]+$/, "");

async function stopRefund(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord } & RefundProblem): Promise<never> {
  await endUnsentRefund(db, input);
  throw new RefundEndedError(input.reason);
}

/** Ends a refund that was never sent. It gives back what it held, so the order and the payout go on. */
async function endUnsentRefund(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord } & RefundProblem): Promise<void> {
  const { attempt, order, reason } = input;
  await withOrderPayoutLocks(db, attempt.paymentId, order.id, async () => await db.transaction(async (transaction) => {
    await lockPaymentWithOrder(transaction, { id: attempt.paymentId });
    await failAttempt(transaction, attempt.id, reason);
    await closeUnknownRefund(transaction, attempt.id);
    await giveBackAfterRefund(transaction, attempt, { actorType: "system", actorId: "refund-worker" }, new Date().toISOString());
    await reopenReportedRefund(transaction, attempt.paymentId);
    await createOperationsAlert(transaction, { type: input.alert?.type ?? "refund_not_sent", entityType: "payment_adjustment_attempt", entityId: attempt.id, severity: "critical",
      message: `Neo did not send the refund of ${amountText(attempt)} on payment ${attempt.paymentId} for order ${order.orderNumber}: ${reason.replace(/[.\s]+$/, "")}. ${input.advice
        ?? "Nothing went back to the buyer. If the buyer should still get money back, queue a new refund."}`,
      details: input.alert?.details ?? { requested: attempt.amount, currency: attempt.currency } });
  }));
}

/** Nothing reached the provider, so this refund can be sent later. */
async function sendRefundLater(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord; command: OutboxCommand; run: RefundRun; error: unknown }): Promise<never> {
  const { attempt, order, command } = input;
  const cause = errorCause(input.error);
  const since = retryingSince(command);
  if (Date.now() - Date.parse(since) >= REFUND_RETRY_MS) return await stopRefund(db, { attempt, order, reason: `${cause}. Neo tried again for two hours` });
  const reason = `Not sent yet: ${cause}. Neo tries again every 15 minutes.`;
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'queued', started_at = NULL, failure_reason = $1, updated_at = $2 WHERE id = $3 AND status IN ('queued', 'processing')", [reason, new Date().toISOString(), attempt.id]);
  throw new DeferredCommandError(new Date(Date.now() + REFUND_WAIT_MS).toISOString(), reason, { retryingSince: since, searchingSince: input.run.searchingSince });
}

const REFUND_UNKNOWN_ALERT = "refund_outcome_unknown";
const REFUND_STUCK_ALERT = "refund_stuck";

/**
 * The provider may have made this refund, and asking again could pay the buyer twice. So Neo never asks again: it keeps the
 * hold, tells staff once, and only looks for the refund at a provider that can be searched.
 */
async function waitForRefundOutcome(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord; provider: PaymentProvider; reason: string; providerReference?: string }): Promise<never> {
  const { attempt, order, providerReference } = input;
  const reason = input.reason.replace(/[.\s]+$/, "");
  const canSearch = !providerReference && input.provider.findRefund !== undefined && input.provider.name === attempt.provider;
  // A later search changes nothing here, so the time of the last change says how long this one waits, here and in the check for refunds without a result.
  const isNew = attempt.status !== "reconciling" || (providerReference !== undefined && !attempt.providerReference);
  if (isNew) await db.transaction(async (transaction) => {
    await markAttemptReconciling(transaction, attempt.id, reason, providerReference);
    await createOperationsAlert(transaction, { type: REFUND_UNKNOWN_ALERT, entityType: "payment_adjustment_attempt", entityId: attempt.id, severity: "critical",
      message: `Neo asked the provider for the refund of ${amountText(attempt)} on payment ${attempt.paymentId} for order ${order.orderNumber}, and does not know if it was made: ${reason}. Neo does not ask again, because the buyer could get the money twice. ${canSearch
        ? "Neo looks for it at the provider for one day. " : ""}Check there if this refund exists${providerReference ? ` (${providerReference})` : `. Its note is ${attempt.idempotencyKey}`}. The seller's payout stays on hold until the result is known.`,
      details: { requested: attempt.amount, currency: attempt.currency, idempotencyKey: attempt.idempotencyKey, providerReference } });
  });
  if (canSearch && (isNew || Date.now() - Date.parse(attempt.updatedAt) < REFUND_SEARCH_MS)) throw new DeferredCommandError(new Date(Date.now() + REFUND_WAIT_MS).toISOString(), reason, {});
  throw new AmbiguousProviderError(reason, providerReference);
}

/** Looks for a refund whose answer never arrived, and takes over the provider's reference and result. Call it without a lock: events and staff go on meanwhile. */
async function findSentRefund(db: AppDatabase, attempt: PaymentAdjustmentAttempt, payment: PaymentRecord, provider: PaymentProvider): Promise<PaymentRefundStatusResult | undefined> {
  // A search that fails says nothing. The next one can still find it.
  const found = await provider.findRefund?.({ idempotencyKey: attempt.idempotencyKey, amount: attempt.amount, currency: attempt.currency, startedAt: attempt.startedAt ?? attempt.createdAt }).catch(() => undefined);
  if (!found) return undefined;
  // The reference and the result are saved together, so after an error the next search does both.
  return await withOrderPayoutLocks(db, attempt.paymentId, attempt.orderId, async () => await db.transaction(async (transaction) => {
    const now = await getPaymentAdjustmentAttempt(transaction, attempt.id);
    if (now.providerReference || !isOpenRefund(now)) return undefined;
    await markAttemptReconciling(transaction, attempt.id, "Neo found this refund at the provider and waits for its result.", found.providerReference);
    await keepCaseReference(transaction, attempt.id, found);
    await closeUnknownRefund(transaction, attempt.id);
    await recordFoundResult(transaction, { attempt, payment, found });
    return found;
  }));
}

/** The result of a refund that was found at the provider goes the same way as one from a poll. A pending one is waited for. */
async function recordFoundResult(db: AppDatabase, { attempt, payment, found, actor }: { attempt: PaymentAdjustmentAttempt; payment: PaymentRecord; found: PaymentRefundStatusResult; actor?: AuditActor }): Promise<void> {
  if (found.status === "succeeded" || found.status === "failed") await processPaymentAdjustmentEvent(db, {
    provider: attempt.provider, attemptId: attempt.id, actor,
    event: { kind: "adjustment", eventId: `refund-poll:${attempt.id}:${found.observedAt}:${found.status}`, providerReference: payment.providerReference, providerCaseReference: found.providerReference,
      adjustmentType: "refund", status: found.status, amount: attempt.amount, currency: attempt.currency, occurredAt: found.observedAt, rawPayload: found.rawPayload },
  });
}

/** How staff end the wait for a refund without a result: they found it at the provider, or the provider has no such refund. */
export type MaybeSentRefundAnswer = "found" | "absent";
export type MaybeSentRefund = { attempt: PaymentAdjustmentAttempt; isExtra: boolean; /** From when staff may say that the provider has no such refund. */ absentFrom: string; /** Why staff cannot give a reference. */ noReference?: string };

/** The failure reason of a refund that staff ended because the provider does not have it. Neo recognises such a refund by it. */
const NOT_AT_PROVIDER = "Staff checked with the provider: it has no such refund.";
/** The reason of such a refund while it is open again, because the provider reported it as pending after that. */
const BACK_AT_PROVIDER = "The provider has this refund after all, although staff had recorded that it does not. Neo waits for its result.";
/** The reason of a refund whose reference the provider does not know. */
const UNKNOWN_REFERENCE = "Provider did not find the refund; operations evidence is required and no replay was issued.";
const REFUND_AFTER_ALL_ALERT = "refund_made_after_all";
/** A refund can show up late at the provider, so staff may not say before this time after the last sign of it that it is not there. */
const REFUND_ABSENT_MS = 24 * 60 * 60_000;

/**
 * Flutterwave says to match a refund to its payment by the payment's `flw_ref`, which Neo does not compare yet, and not by the refund's
 * `tx_id`. So Neo cannot check a reference there, and taking one unchecked could count the refund of another payment.
 */
const noReferenceReason = (attempt: PaymentAdjustmentAttempt) => attempt.providerReference ? `Neo already has a reference for this refund (${attempt.providerReference}). Poll it under "Adjustment attempts" first`
  : attempt.provider !== "flutterwave" ? undefined
  : "\"The refund is at the provider\" cannot be used for Flutterwave yet, whatever reference you have: Neo cannot tell from Flutterwave's answer which payment a refund belongs to, and could count the wrong one";

/**
 * Neo asked the provider for this refund and does not know if it was made. A reference that an event gave it can be of another refund, and
 * the provider can say that it does not know the reference. While a worker still asks, the payment lock is taken.
 */
const isMaybeSent = (attempt: PaymentAdjustmentAttempt) => attempt.adjustmentType === "refund" && ["processing", "reconciling"].includes(attempt.status)
  && (!attempt.providerReference || isBackAtProvider(attempt) || attempt.failureReason === UNKNOWN_REFERENCE);

/** One day after the last sign of this refund: when Neo asked for it, when it was opened again, or when the provider last reported it as pending. */
async function absentFrom(db: AppDatabase, attempt: PaymentAdjustmentAttempt): Promise<string> {
  const pending = await db.queryOne<{ at: string | null }>("SELECT MAX(created_at) AS at FROM payment_adjustment_evidence WHERE payment_adjustment_attempt_id = $1 AND provider_status = 'pending'", [attempt.id]);
  return new Date(Math.max(Date.parse(openSince(attempt)), pending?.at ? Date.parse(pending.at) : 0) + REFUND_ABSENT_MS).toISOString();
}
/** When Neo asked for this refund, or when it was opened again. */
const openSince = (attempt: PaymentAdjustmentAttempt) => isBackAtProvider(attempt) ? attempt.updatedAt : attempt.startedAt ?? attempt.createdAt;

/** The refunds that staff can settle now, oldest first. One whose call can still be running is left out. */
async function maybeSentRefunds(db: AppDatabase): Promise<MaybeSentRefund[]> {
  const rows = await db.query<AttemptRow>(
    `SELECT * FROM payment_adjustment_attempts WHERE adjustment_type = 'refund'
       AND (status = 'reconciling' OR (status = 'processing' AND updated_at < $1)) ORDER BY created_at, id`, [new Date(Date.now() - 60_000).toISOString()]);
  return await Promise.all(rows.map(mapAttempt).filter(isMaybeSent).map(async (attempt) => ({ attempt, isExtra: await isExtraPayment(db, attempt.paymentId), absentFrom: await absentFrom(db, attempt), noReference: noReferenceReason(attempt) })));
}

/** The refund, if it still waits without a result. It does not matter if its command still runs, waits or is dead. */
async function waitingRefund(db: AppDatabase, attemptId: string): Promise<PaymentAdjustmentAttempt> {
  const attempt = await getPaymentAdjustmentAttempt(db, attemptId);
  if (!isMaybeSent(attempt)) throw new Error(`This refund no longer waits for an answer: it is ${attempt.status}${attempt.providerReference ? `, and its reference at the provider is ${attempt.providerReference}` : ""}. Nothing was changed.`);
  return attempt;
}

/** Staff settle a refund that waits without a result. Neo asks the provider first, and never sends the refund again. */
export async function settleMaybeSentRefund(db: AppDatabase, input: { actor: AuditActor; attemptId: string; provider: PaymentProvider; answer: MaybeSentRefundAnswer; reference?: string; note: string }): Promise<void> {
  await assertFinanceAdmin(db, input.actor);
  const { provider, actor } = input;
  const note = required(input.note, "Note about what the provider showed");
  const reference = input.answer === "found" ? required(input.reference ?? "", "The provider's reference of the refund") : undefined;
  const asked = await waitingRefund(db, input.attemptId);
  if (asked.provider !== provider.name) throw new Error("Refund attempt belongs to a different provider.");
  const noReference = reference && noReferenceReason(asked);
  if (noReference) throw new Error(`${noReference}. Nothing was changed.`);
  const check = async (on: AppDatabase, answer?: PaymentRefundStatusResult) => {
    if (!reference) return await assertCanBeAbsent(on, asked);
    // The provider can have two references for one refund, and Neo can have counted it for another one under the reference that staff did not type.
    for (const one of referencesOf(reference, answer)) await assertReferenceIsFree(on, asked, one, answer);
  };
  await check(db);
  // The provider can take ten seconds to answer, so no lock is held here. The worker and events go on meanwhile.
  const found = reference ? await refundByReference(db, { attempt: asked, provider, reference }) : await assertNotAtProvider(db, asked, provider);
  // Under the locks that the worker and events take as well, everything is read again. Any change since then makes the answer old.
  await withOrderPayoutLocks(db, asked.paymentId, asked.orderId, async () => await db.transaction(async (transaction) => {
    const payment = await lockPaymentWithOrder(transaction, { id: asked.paymentId }) ?? await getPayment(transaction, asked.paymentId);
    const attempt = await waitingRefund(transaction, asked.id);
    if (JSON.stringify(attempt) !== JSON.stringify(asked)) throw new Error("This refund changed while Neo asked the provider. Nothing was changed. Load the page again and look at it first.");
    await check(transaction, found);
    await closeUnknownRefund(transaction, attempt.id);
    if (found) {
      // Two refunds cannot hold one reference, so one that staff ended gives it back.
      await transaction.execute("UPDATE payment_adjustment_attempts SET provider_reference = NULL, provider_case_reference = NULL WHERE payment_id = $1 AND id <> $2 AND status = 'failed' AND failure_reason = $3 AND (provider_reference = ANY($4) OR provider_case_reference = ANY($4))",
        [attempt.paymentId, attempt.id, NOT_AT_PROVIDER, referencesOf(found.providerReference, found)]);
      await markAttemptReconciling(transaction, attempt.id, "Staff found this refund at the provider. Neo waits for its result.", found.providerReference);
      await keepCaseReference(transaction, attempt.id, found);
      await recordFoundResult(transaction, { attempt, payment, found, actor });
    } else {
      const now = new Date().toISOString();
      await failAttempt(transaction, attempt.id, NOT_AT_PROVIDER);
      await giveBackAfterRefund(transaction, attempt, actor, now);
      await reopenReportedRefund(transaction, attempt.paymentId);
      // Nothing is left to look for. A worker that has the command already sees that the refund ended.
      await transaction.execute("UPDATE outbox_commands SET status = 'cancelled', updated_at = $1 WHERE id = $2 AND status NOT IN ('completed', 'cancelled', 'processing')", [now, attempt.outboxCommandId ?? null]);
    }
    await insertAuditLogAsync(transaction, { actor, action: found ? "payment.refund_found_by_staff" : "payment.refund_not_at_provider", entityType: "payment_adjustment_attempt", entityId: attempt.id,
      before: { attempt }, after: { attempt: await getPaymentAdjustmentAttempt(transaction, attempt.id), note, ...(found && { reference: found.providerReference, providerStatus: found.status }) } });
  }));
}

const referencesOf = (reference: string, answer?: PaymentRefundStatusResult) => [...new Set([reference, answer?.caseReference].filter(Boolean).map(String))];

const refuseReference = (reference: string, reason: string): never => { throw new Error(`Neo did not take the reference ${reference}: ${reason}. Nothing was changed.`); };

/**
 * Refuses a reference that Neo has for another refund. An event that did not say which refund it was about can have left it at no
 * refund, at one that staff ended, or in an alert that is not counted. Then it is taken only if the provider's answer has the note of this refund.
 */
async function assertReferenceIsFree(db: AppDatabase, attempt: PaymentAdjustmentAttempt, reference: string, found?: PaymentRefundStatusResult): Promise<void> {
  const others = await db.query<{ is_loose: boolean }>(
    `WITH ended AS (SELECT id FROM payment_adjustment_attempts WHERE payment_id = $4 AND status = 'failed' AND failure_reason = $5)
     SELECT id IN (SELECT id FROM ended) AS is_loose FROM payment_adjustment_attempts WHERE provider = $1 AND id <> $2 AND $3 IN (provider_reference, provider_case_reference)
     UNION ALL SELECT payment_id = $4 AND (provider_status IN ('pending', 'failed') OR outcome = 'conflict') AND (payment_adjustment_attempt_id IS NULL OR payment_adjustment_attempt_id IN (SELECT id FROM ended))
     FROM payment_adjustment_evidence WHERE provider = $1 AND provider_case_reference = $3 AND adjustment_type <> 'chargeback' AND payment_adjustment_attempt_id IS DISTINCT FROM $2`,
    [attempt.provider, attempt.id, reference, attempt.paymentId, NOT_AT_PROVIDER]);
  if (others.some((other) => !other.is_loose)) refuseReference(reference, `Neo already has it for another refund. If the provider shows it with the note of this one (${attempt.idempotencyKey}), its money is already counted there, so end this one with "The provider has no such refund"`);
  if (others.length && found && found.details?.note !== attempt.idempotencyKey) refuseReference(reference, "an event on this payment had it before, and the provider does not say that it is for this refund");
}

/** Asks the provider about the reference that staff typed, and refuses one that is not this refund. */
async function refundByReference(db: AppDatabase, { attempt, provider, reference }: { attempt: PaymentAdjustmentAttempt; provider: PaymentProvider; reference: string }): Promise<PaymentRefundStatusResult> {
  const refuse = (reason: string): never => refuseReference(reference, reason);
  // A provider that cannot be asked reports the result by its event, which must have the right amount as well.
  if (!provider.getRefundStatus) return { providerReference: reference, status: "pending", observedAt: new Date().toISOString(), rawPayload: {} };
  let found: PaymentRefundStatusResult;
  try { found = await provider.getRefundStatus({ providerReference: reference, idempotencyKey: attempt.idempotencyKey, timeoutMs: 10_000 }); }
  catch (error) { return refuse(`Neo could not check it with the provider now (${errorCause(error)})`); }
  const { details } = found, payment = await getPayment(db, attempt.paymentId), amount = found.amount ?? details?.amount;
  if (found.status === "not_found") refuse("the provider does not know it");
  if (found.providerReference !== reference) refuse(`the provider answered with another refund (${found.providerReference})`);
  if (!details?.note) refuse("the refund there has no note, and Neo sends one with every refund, so somebody else made it");
  if (details!.note !== attempt.idempotencyKey) refuse("the refund there does not have the note of this one, so it is another refund");
  if (amount === undefined) refuse("the provider did not say its amount");
  if (amount !== attempt.amount) refuse(`the refund there is for ${amountText({ amount: amount!, currency: found.currency ?? attempt.currency })}, and this one is for ${amountText(attempt)}`);
  const currency = details!.currency ?? found.currency;
  if (currency && currency !== attempt.currency) refuse(`the refund there is in ${currency}, and this one is in ${attempt.currency}`);
  const isThisPayment = details?.transactionId && payment.providerTransactionId ? details.transactionId === payment.providerTransactionId
    : details?.paymentReference ? details.paymentReference === payment.providerReference : undefined;
  if (isThisPayment === false) refuse("the refund there is for another payment");
  if (isThisPayment === undefined) refuse("the provider did not say which payment it is for");
  return found;
}

/** Refuses while the last sign of this refund is less than a day old. */
async function assertCanBeAbsent(db: AppDatabase, attempt: PaymentAdjustmentAttempt): Promise<void> {
  const from = await absentFrom(db, attempt);
  if (Date.now() < Date.parse(from)) throw new Error(`It is too early to say that the provider has no such refund, because it can still show up there. You can do this from ${from}. Nothing was changed.`);
}

/** An event that did not say which refund it was about can have counted this one as another of the same amount. Its money may not count again. */
async function isCountedForAnother(db: AppDatabase, attempt: PaymentAdjustmentAttempt, found: PaymentRefundStatusResult): Promise<boolean> {
  return (await db.query(`SELECT id FROM payment_adjustment_attempts WHERE payment_id = $1 AND id <> $2 AND status = 'succeeded' AND (provider_reference = ANY($3) OR provider_case_reference = ANY($3)) LIMIT 1`,
    [attempt.paymentId, attempt.id, referencesOf(found.providerReference, found)])).length > 0;
}

/** The last search before staff end a refund. */
async function assertNotAtProvider(db: AppDatabase, attempt: PaymentAdjustmentAttempt, provider: PaymentProvider): Promise<undefined> {
  let found: PaymentRefundStatusResult | undefined;
  try { found = await provider.findRefund?.({ idempotencyKey: attempt.idempotencyKey, amount: attempt.amount, currency: attempt.currency, startedAt: attempt.startedAt ?? attempt.createdAt }); }
  catch (error) { throw new Error(`Neo looked for this refund at the provider once more, and that search failed: ${errorCause(error)}. Nothing was changed. Try again later. If it fails again, look for the note ${attempt.idempotencyKey} at the provider yourself: if the refund is there, enter its reference here. If it is not there, ask a developer. The money stays on hold until then.`); }
  if (found && !await isCountedForAnother(db, attempt, found)) throw new Error(`Neo looked once more, and the provider does have this refund: its reference is ${found.providerReference}. Nothing was changed. Say that the refund is at the provider and enter this reference.`);
  if (!attempt.providerReference || !provider.getRefundStatus) return undefined;
  let known: PaymentRefundStatusResult;
  try { known = await provider.getRefundStatus({ providerReference: attempt.providerReference, idempotencyKey: attempt.idempotencyKey, timeoutMs: 10_000 }); }
  catch (error) { throw new Error(`Neo asked the provider about the reference ${attempt.providerReference} once more, and that failed: ${errorCause(error)}. Nothing was changed. Try again later.`); }
  // The note of another refund proves that an event gave this one the wrong reference.
  if (known.status !== "not_found" && (known.details?.note ?? attempt.idempotencyKey) === attempt.idempotencyKey) throw new Error(`The provider does know the reference ${attempt.providerReference} of this refund. Nothing was changed. Poll it under "Adjustment attempts".`);
  return undefined;
}

/** The provider names a refund that staff had ended because it was not there. A repeat may be on its way, so staff must look at once. */
async function alertRefundAfterAll(db: AppDatabase, input: { ended: PaymentAdjustmentAttempt; order: OrderRecord; event: PaymentAdjustmentWebhookEvent; isUnclear?: boolean }): Promise<void> {
  const { ended, order, event } = input;
  const repeats = await db.query<{ status: PaymentAdjustmentStatus; amount: number }>(
    "SELECT status, amount FROM payment_adjustment_attempts WHERE payment_id = $1 AND id <> $2 AND created_at >= $3 AND status IN ('queued', 'processing', 'reconciling', 'succeeded') ORDER BY created_at DESC", [ended.paymentId, ended.id, ended.completedAt ?? ended.createdAt]);
  const sent = repeats.find((repeat) => repeat.status !== "queued"), what = `refund of ${amountText(ended)} on payment ${ended.paymentId} for order ${order.orderNumber}`;
  const result = event.status === "succeeded" ? "It succeeded, and Neo counted it once."
    : event.status === "failed" ? "It then failed, so the buyer did not get this money, and Neo holds nothing for it any more."
    : "Its result is not known yet. Until it is, Neo counts this refund as open again: the seller's payout and new refunds of this payment wait.";
  const next = event.status === "failed" ? "If the buyer should still get money back, queue a new refund." : "Do not refund it again.";
  const message = input.isUnclear
    ? `The provider reported a ${what} as succeeded, and did not say which one (${event.providerCaseReference}). Neo counted it once, as the refund that it sent last. Staff had recorded that the provider has no such refund as an earlier one of the same amount, and it can also be that one. Check with the provider that the buyer did not get both.`
    : `The provider has the ${what} after all (${event.providerCaseReference}), although staff had recorded that it does not. ${result} ${sent
      ? `Neo also asked for a refund of ${amountText({ amount: sent.amount, currency: ended.currency })} after that, so the buyer can get the money twice. Check both with the provider at once.`
      : repeats.length ? "The repeat that waits is not sent." : next}`;
  await createOperationsAlert(db, { type: REFUND_AFTER_ALL_ALERT, entityType: "payment_adjustment_attempt", entityId: `${ended.id}:${input.isUnclear ? event.eventId : event.status}`, severity: "critical", message,
    details: { provider: ended.provider, eventId: event.eventId, amount: event.amount, currency: event.currency } });
}

/**
 * The provider shows something about earlier refunds that only a person can judge. Each gets an alert that keeps the payout and new refunds of the
 * payment waiting, whatever becomes of the refund that Neo was about to send. It names no event, so staff can only close it. Once closed, it does
 * not come back for the same command.
 */
async function holdForStaff(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>, unclear: UnclearRefund[]): Promise<void> {
  const { attemptId, paymentId, orderId } = command.payload;
  for (const { attemptId: endedId, reason } of unclear) {
    const entityId = `${paymentId}:unclear:${endedId}:${attemptId}`;
    if (await db.queryOne("SELECT id FROM financial_operations_alerts WHERE alert_type = $1 AND entity_type = 'payment' AND entity_id = $2 LIMIT 1", [CONFLICT_ALERT, entityId])) continue;
    await createOperationsAlert(db, { type: CONFLICT_ALERT, entityType: "payment", entityId, severity: "critical",
      message: `${unclearProblem([{ attemptId: endedId, reason }]).reason}. This is payment ${paymentId} for order ${(await getOrder(db, orderId)).orderNumber}. The buyer may already have that money, and Neo did not count it. Look at all refunds of this payment at the provider, the paid and the pending ones. Close this alert only if none is pending and Neo has counted all that are paid. If one is pending, wait for its result. If Neo did not count a paid one, leave this alert open and tell a developer. ${waitsText(await isExtraPayment(db, paymentId))}`,
      details: { attemptId: endedId, repeatId: attemptId } });
  }
}

/**
 * The alert that keeps the payout waiting while Neo looks for earlier refunds. It is saved before the first call to the provider, because an event
 * can end the refund that waits during a slow search, and the database can be gone when the answer comes. It closes when Neo knows the answer.
 */
const searchAlertId = ({ payload }: OutboxCommand<PaymentRefundCommandPayload>) => `${payload.paymentId}:search:${payload.attemptId}`;

/** The open alert of the last search before this refund, and until when that search can still run. */
async function lastSearch(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>): Promise<{ runsUntil: number } | undefined> {
  const search = await db.queryOne<{ created_at: string }>(
    "SELECT created_at FROM financial_operations_alerts WHERE alert_type = $1 AND entity_type = 'payment' AND starts_with(entity_id, $2) AND status = 'open' ORDER BY created_at DESC LIMIT 1", [CONFLICT_ALERT, searchAlertId(command)]);
  return search && { runsUntil: Date.parse(search.created_at) + REFUND_SIGN_MS };
}

/** Each search has an alert of its own, so the end of one, or an answer that staff give to an old page, never closes the alert of another. */
async function startSearch(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>, order: OrderRecord, run: RefundRun): Promise<void> {
  const { attemptId, paymentId } = command.payload, entityId = `${searchAlertId(command)}:${randomUUID()}`;
  await createOperationsAlert(db, { type: CONFLICT_ALERT, entityType: "payment", entityId, severity: "critical",
    message: `Before a new refund, Neo looks at the provider for earlier refunds on payment ${paymentId} for order ${order.orderNumber}, which staff had recorded as not made. It has not finished. This alert closes by itself when it has. If it stays open for more than an hour, look at all refunds of this payment at the provider, the paid and the pending ones. Close it only if none is pending and Neo has counted all that are paid. If one is pending, wait for its result. If Neo did not count a paid one, leave this alert open and tell a developer. ${waitsText(await isExtraPayment(db, paymentId))}`,
    details: { repeatId: attemptId } });
  run.search = entityId;
  // Only now, so that one is always open. The earlier search has ended without an answer.
  await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE alert_type = $2 AND entity_type = 'payment' AND starts_with(entity_id, $3) AND entity_id <> $4 AND status = 'open'",
    [new Date().toISOString(), CONFLICT_ALERT, searchAlertId(command), entityId]);
}

/** Before each look at the provider. Without this sign another worker takes the refund, and then this one stops. */
async function keepSearching(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>, run: RefundRun): Promise<void> {
  if (!await keepRefundClaim(db, command)) throw new DeferredCommandError(new Date(Date.now() + REFUND_ERROR_MS).toISOString(), "Another worker has this refund now.");
  const { changes } = await db.execute("UPDATE financial_operations_alerts SET created_at = $1 WHERE alert_type = $2 AND entity_type = 'payment' AND entity_id = $3 AND status = 'open'", [new Date().toISOString(), CONFLICT_ALERT, run.search]);
  if (Number(changes) !== 1) throw new DeferredCommandError(new Date(Date.now() + REFUND_ERROR_MS).toISOString(), "Staff closed the alert of this search after it had stopped. Neo searches again if the refund still waits.");
}

/** Closes the alert of this run's own search. Another one can belong to another worker that still searches. */
async function finishSearch(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>, run: RefundRun): Promise<void> {
  if (!run.search || !await db.queryOne("SELECT id FROM financial_operations_alerts WHERE alert_type = $1 AND entity_type = 'payment' AND entity_id = $2 AND status = 'open'", [CONFLICT_ALERT, run.search])) return;
  const { paymentId, orderId } = command.payload;
  await withOrderPayoutLocks(db, paymentId, orderId, async () => await db.transaction(async (transaction) => {
    const payment = await lockPaymentWithOrder(transaction, { id: paymentId }) ?? await getPayment(transaction, paymentId);
    await transaction.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE alert_type = $2 AND entity_type = 'payment' AND entity_id = $3 AND status = 'open'",
      [new Date().toISOString(), CONFLICT_ALERT, run.search]);
    // As in closeConflict: what ended during the search could not give the order back.
    if (payment.status === "partially_refunded" && !await isExtraPayment(transaction, paymentId)) await restoreOrderAfterChargeback(transaction, paymentId, { actorType: "system", actorId: "refund-worker" });
  }));
}

/** What an earlier run found, or this one before an error. After this the alert about the search itself is not needed. */
async function saveUnclear(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>, run: RefundRun): Promise<void> {
  if (!run.unclear) return;
  await holdForStaff(db, command, run.unclear);
  await finishSearch(db, command, run);
}

const waitsText = (isExtra: boolean) => isExtra ? "Refunds of this extra payment wait while this alert is open." : "The seller's payout and refunds of this payment wait while this alert is open.";

const unclearProblem = (unclear: UnclearRefund[]): RefundProblem => ({ reason: `Neo first looked for the earlier refund on this payment, which staff had recorded as not made: ${unclear.map(({ reason }) => reason).join(". ")}`,
  advice: "The buyer may already have that money. Check it at the provider before anybody sends money again. Neo stops each new refund of this payment while the provider shows this." });

async function closeUnknownRefund(db: AppDatabase, attemptId: string): Promise<void> {
  await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE alert_type IN ($2, $3) AND entity_type = 'payment_adjustment_attempt' AND entity_id = $4 AND status = 'open'",
    [new Date().toISOString(), REFUND_UNKNOWN_ALERT, REFUND_STUCK_ALERT, attemptId]);
}

/** A refund that failed holds nothing any more. A chargeback that ended meanwhile could not return the order, so that happens now. */
async function giveBackAfterRefund(db: AppDatabase, attempt: PaymentAdjustmentAttempt, actor: AuditActor, occurredAt: string): Promise<void> {
  await releaseSettlementReserve(db, { paymentId: attempt.paymentId, providerCaseReference: `refund-attempt:${attempt.id}`, occurredAt });
  if (!await isExtraPayment(db, attempt.paymentId)) await restoreOrderAfterChargeback(db, attempt.paymentId, actor);
}

/**
 * A refund that staff ended as not made is open again once the provider reports it as pending: the payout and new refunds wait for its
 * result, and what is left of its money is held. Only one refund of a payment can be open. So a repeat that was not sent ends first, and
 * after one that may be sent already this runs again when it has ended. Call it under the payment lock, whenever a refund ends.
 */
async function reopenReportedRefund(db: AppDatabase, paymentId: string): Promise<void> {
  // What was reported before staff ended it, or before it failed, opens nothing.
  const row = await db.queryOne<AttemptRow>(
    `SELECT ended.* FROM payment_adjustment_attempts ended JOIN payment_adjustment_evidence reported ON reported.payment_adjustment_attempt_id = ended.id
     WHERE ended.payment_id = $1 AND ended.status = 'failed' AND ended.failure_reason = $2 AND reported.provider_status = 'pending' AND reported.outcome = 'observed'
       AND reported.created_at > ended.completed_at
       AND NOT EXISTS (SELECT 1 FROM payment_adjustment_evidence failed WHERE failed.payment_adjustment_attempt_id = ended.id AND failed.provider_status = 'failed' AND failed.created_at >= reported.created_at)
     ORDER BY ended.created_at, ended.id LIMIT 1`, [paymentId, NOT_AT_PROVIDER]);
  if (!row) return;
  const attempt = mapAttempt(row), payment = await getPayment(db, paymentId), order = await getOrder(db, attempt.orderId);
  const active = await db.queryOne<AttemptRow>("SELECT * FROM payment_adjustment_attempts WHERE payment_id = $1 AND status IN ('queued', 'processing', 'reconciling') LIMIT 1", [paymentId]);
  if (active) {
    const repeat = mapAttempt(active);
    if (mayBeSent(repeat)) return;
    return await endUnsentRefund(db, { attempt: repeat, order, reason: `an earlier refund of ${amountText(attempt)} on this payment, which staff had recorded as not made, is at the provider after all`,
      advice: "Wait for the result of that earlier refund. Queue a new one only if it fails." });
  }
  const isExtra = await isExtraPayment(db, paymentId), now = new Date().toISOString(), reason = "The provider reported a refund as pending that staff had recorded as not made.";
  const allocation = await adjustmentAllocation(db, order, payment, isExtra);
  const remaining = subtractOwners(allocation.owners, await appliedOwners(db, paymentId));
  const owners = fitsOwners(attempt.owners, remaining) ? attempt.owners : proportionalOwners(remaining, Math.min(attempt.amount, ownerTotal(remaining)));
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'reconciling', failure_reason = $1, completed_at = NULL, updated_at = $2 WHERE id = $3", [BACK_AT_PROVIDER, now, attempt.id]);
  if (!isExtra) await freezeOrderPayouts(db, order.id, { actorType: "provider", actorId: attempt.provider }, reason, now);
  await postSettlementReserve(db, { paymentId, orderId: order.id, providerCaseReference: `refund-attempt:${attempt.id}`, currency: payment.currency,
    merchantId: order.merchantId, creatorId: allocation.creatorId, owners, reason, occurredAt: now });
  await insertAuditLogAsync(db, { actor: { actorType: "provider", actorId: attempt.provider }, action: "payment.refund_open_again", entityType: "payment_adjustment_attempt", entityId: attempt.id,
    before: { attempt }, after: { attempt: await getPaymentAdjustmentAttempt(db, attempt.id), held: owners } });
}

type RefundProblem = { reason: string; isWaiting?: boolean; advice?: string; alert?: { type: string; details: unknown } };

/** Why this refund is not sent now, read under the payment lock just before it would be. */
async function refundProblem(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord; payment: PaymentRecord; provider: PaymentProvider; refundsEnabled: boolean; ownAlertId: string }): Promise<RefundProblem | undefined> {
  const { attempt, order, payment } = input;
  if (!input.refundsEnabled) return { reason: "Payment refunds are disabled by the independent refund kill switch." };
  const misfit = await refundNoLongerFits(db, attempt, order, payment);
  if (misfit) return { reason: misfit };
  // Only one refund runs at a time, so an earlier one that was counted after this one was queued had failed before.
  const earlier = await db.queryOne<{ amount: number; by_staff: boolean }>(
    `SELECT earlier.amount, EXISTS (SELECT 1 FROM financial_operations_alerts WHERE alert_type = $4 AND entity_id LIKE earlier.id || ':%') AS by_staff
     FROM payment_adjustment_attempts earlier JOIN payment_adjustment_evidence counted ON counted.payment_adjustment_attempt_id = earlier.id
     WHERE earlier.payment_id = $1 AND earlier.id <> $2 AND earlier.created_at <= $3 AND counted.created_at >= $3
       AND counted.provider_status = 'succeeded' AND counted.outcome = 'applied' LIMIT 1`, [payment.id, attempt.id, attempt.createdAt, REFUND_AFTER_ALL_ALERT]);
  if (earlier) return { reason: `an earlier refund of ${amountText({ amount: earlier.amount, currency: payment.currency })} on this payment, which ${earlier.by_staff ? "staff had recorded as not made" : "the provider had reported as failed"}, succeeded after all`,
    advice: "The buyer has the money of that earlier refund. Queue a new refund only if the buyer should get more." };
  const waiting = await refundWaitsFor(db, payment.id, input.ownAlertId);
  if (waiting) return { reason: waiting, isWaiting: true };
  const providerBalance = await input.provider.getRefundBalance!(payment.currency);
  const platformBalance = await platformClearingBalance(db, payment.currency);
  if (providerBalance.available < attempt.amount || platformBalance < attempt.amount) return { reason: "Refund balance became insufficient before provider delivery.",
    alert: { type: "insufficient_refund_balance", details: { requested: attempt.amount, providerAvailable: providerBalance.available, platformAvailable: platformBalance } } };
  return undefined;
}

/** Why this refund can never be sent as it is. */
async function refundNoLongerFits(db: AppDatabase, attempt: PaymentAdjustmentAttempt, order: OrderRecord, payment: PaymentRecord): Promise<string | undefined> {
  const isExtra = await isExtraPayment(db, payment.id);
  const remaining = ["confirmed", "partially_refunded", "refunded"].includes(payment.status)
    ? subtractOwners((await adjustmentAllocation(db, order, payment, isExtra)).owners, await appliedOwners(db, payment.id)) : zeroOwners();
  const left = ownerTotal(remaining);
  if (attempt.amount > left) return `only ${amountText({ amount: left, currency: payment.currency })} of the payment is left`;
  if (!fitsOwners(attempt.owners, remaining)) return "what is left of the payment no longer covers the split that was chosen";
  return isExtra || await orderAllowsRefund(db, order, payment) ? undefined : "Payment or order became ineligible before refund delivery";
}

type RefundDelivery = { providerReference: string; response: unknown };
/** What this run knows and the database may not: the mark it set while nothing was sent yet, or what the provider answered. */
type RefundRun = { unsentMark?: string; result?: PaymentRefundResult; providerReference?: string;
  /** Neo looked for the earlier refunds that staff ended. */ hasChecked?: boolean; /** Since when that search fails. */ searchingSince?: string; /** What the search found about these refunds, that only a person can judge. */ unclear?: UnclearRefund[]; /** The id of the alert about its search. */ search?: string };
type UnclearRefund = { attemptId: string; reason: string };
/** What an earlier run saved when it ended. */
const storedRun = ({ response }: OutboxCommand): RefundRun => { const { searchingSince, unclear, search } = (response ?? {}) as RefundRun; return { searchingSince, unclear, search }; };

/**
 * Sends a refund once. An error at any point, also of the database, never ends it silently: before the call it is sent later, and
 * from the call on Neo only looks for it. If the error cannot be saved either, the next run decides from what is stored.
 */
export async function deliverPaymentRefundCommand(
  db: AppDatabase,
  command: OutboxCommand<PaymentRefundCommandPayload>,
  provider: PaymentProvider,
  refundsEnabled = false,
): Promise<RefundDelivery> {
  const run = storedRun(command);
  try {
    await saveUnclear(db, command, run);
    let next = await sendRefund(db, command, provider, refundsEnabled, run);
    if ("checkFirst" in next) {
      await lookForEndedRefunds(db, command, { ended: next.checkFirst, payment: next.payment, provider, run });
      run.hasChecked = true;
      next = await sendRefund(db, command, provider, refundsEnabled, run);
    }
    if ("checkFirst" in next) throw new Error("Neo had already looked for the earlier refunds");
    if (!("lookFor" in next)) return next;
    const found = await findSentRefund(db, next.lookFor, next.payment, provider);
    if (found) return { providerReference: found.providerReference, response: found.rawPayload };
    return await settleRefundRun(db, command, provider, run, next.lookFor.failureReason ?? "The worker stopped before the provider's answer was saved");
  } catch (error) {
    if (isDecided(error)) throw error;
    try { return await settleRefundRun(db, command, provider, run, error); }
    catch (again) {
      if (isDecided(again)) throw again;
      const since = retryingSince(command);
      if (Date.now() - Date.parse(since) >= REFUND_RETRY_MS) await alertStuckRefund(db, command.payload.attemptId, again).catch(() => undefined);
      throw new DeferredCommandError(new Date(Date.now() + REFUND_ERROR_MS).toISOString(), errorCause(again), { retryingSince: since, searchingSince: run.searchingSince, unclear: run.unclear, search: run.search });
    }
  }
}

/**
 * Before a repeat is sent: a refund that staff ended can be at the provider by now. If it is, its result is taken over, and that stops the
 * repeat. So does a finding that only a person can judge. Call it without a lock. When the search itself fails, the repeat is tried again
 * later, but for an hour at most: staff looked before.
 */
async function lookForEndedRefunds(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>, { ended: all, payment, provider, run }: { ended: PaymentAdjustmentAttempt[]; payment: PaymentRecord; provider: PaymentProvider; run: RefundRun }): Promise<void> {
  let failure: unknown;
  for (const ended of all) {
    await keepSearching(db, command, run);
    let found: PaymentRefundStatusResult | undefined;
    try { found = await provider.findRefund?.({ idempotencyKey: ended.idempotencyKey, amount: ended.amount, currency: ended.currency, startedAt: ended.startedAt ?? ended.createdAt }); }
    catch (error) {
      if (error instanceof RefundMismatchError) {
        (run.unclear ??= []).push({ attemptId: ended.id, reason: errorCause(error) });
        await holdForStaff(db, command, run.unclear);
      } else failure ??= error;
      continue;
    }
    if (found) await recordEndedRefund(db, ended, payment, found);
  }
  if (failure === undefined || run.unclear) return await finishSearch(db, command, run);
  run.searchingSince ??= new Date().toISOString();
  if (Date.now() - Date.parse(run.searchingSince) >= REFUND_CHECK_MS) return;
  throw new Error(`Neo first looks for the earlier refund that staff ended, and that search failed: ${errorCause(failure)}`);
}

async function recordEndedRefund(db: AppDatabase, ended: PaymentAdjustmentAttempt, payment: PaymentRecord, found: PaymentRefundStatusResult): Promise<void> {
  if (!["pending", "succeeded"].includes(found.status) || await isCountedForAnother(db, ended, found)) return;
  const { providerReference, status, observedAt, rawPayload } = found;
  await withOrderPayoutLocks(db, ended.paymentId, ended.orderId, async () => await db.transaction(async (transaction) => {
    await transaction.execute("UPDATE payment_adjustment_attempts SET provider_reference = $1, provider_case_reference = COALESCE(provider_case_reference, $1) WHERE id = $2 AND status = 'failed' AND provider_reference IS NULL", [providerReference, ended.id]);
    await keepCaseReference(transaction, ended.id, found);
    await processPaymentAdjustmentEvent(transaction, { provider: ended.provider, attemptId: ended.id, event: { kind: "adjustment", eventId: `refund-poll:${ended.id}:${observedAt}:${status}`,
      providerReference: payment.providerReference, providerCaseReference: providerReference, adjustmentType: "refund", status, amount: ended.amount, currency: ended.currency, occurredAt: observedAt, rawPayload } });
  }));
}

/** The refund of this command, or its answer when there is nothing left to do. */
async function refundOfCommand(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>): Promise<{ attempt: PaymentAdjustmentAttempt; done?: RefundDelivery }> {
  const attempt = await getPaymentAdjustmentAttempt(db, command.payload.attemptId);
  if (attempt.outboxCommandId !== command.id || attempt.paymentId !== command.payload.paymentId) throw new Error("Refund command does not match its attempt.");
  if (["failed", "cancelled"].includes(attempt.status)) throw new RefundEndedError("Terminal refund attempts cannot be delivered.");
  // The provider already knows this refund, so at most its result is missing.
  const isKnown = ["succeeded", "reconciling"].includes(attempt.status) && attempt.providerReference;
  return { attempt, done: isKnown ? { providerReference: attempt.providerReference!, response: { recovered: true } } : undefined };
}

/** After an error or a search: what is stored now, and what this run knows, say if the refund can be sent later or may exist already. */
async function settleRefundRun(db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>, provider: PaymentProvider, run: RefundRun, error: unknown): Promise<RefundDelivery> {
  return await db.withAdvisoryLock(`payment-adjustment:${command.payload.paymentId}`, async () => {
    // First of all, because something else can have ended this refund meanwhile.
    await saveUnclear(db, command, run);
    const { attempt, done } = await refundOfCommand(db, command);
    if (done) {
      if (run.result && attempt.status === "reconciling") await recordRefundAnswer(db, attempt, run.result);
      return done;
    }
    const order = await getOrder(db, attempt.orderId);
    if (run.unclear && !mayBeSent(attempt)) return await stopRefund(db, { attempt, order, ...unclearProblem(run.unclear) });
    // Another worker can have sent it meanwhile. Only this run's own mark proves that it did not.
    if (!mayBeSent(attempt) || (run.unsentMark && attempt.startedAt === run.unsentMark)) return await sendRefundLater(db, { attempt, order, command, run, error });
    return await waitForRefundOutcome(db, { attempt, order, provider, reason: errorCause(error), providerReference: run.providerReference });
  });
}

async function alertStuckRefund(db: AppDatabase, attemptId: string, error: unknown): Promise<void> {
  const what = mayBeSent(await getPaymentAdjustmentAttempt(db, attemptId)) ? "Do not send the money again before a developer has looked at it: the provider may have made this refund."
    : "Neo had not sent it when this happened, so the buyer had no money from it. Do not send the money in another way, because Neo tries again by itself and can still send this refund.";
  await createOperationsAlert(db, { type: REFUND_STUCK_ALERT, entityType: "payment_adjustment_attempt", entityId: attemptId, severity: "critical",
    message: `Neo cannot go on with refund ${attemptId}: ${errorCause(error)}. ${what} The seller's payout stays on hold.`, details: {} });
}

/**
 * Takes up old refunds whose command ended without a result and without telling anybody. It never sends one: a refund that was
 * certainly never sent ends, so that staff can repeat it, and any other goes back to the worker, which looks for it and tells staff.
 * Only a few at a time, so that many old ones do not reach staff at once. One that met an error comes again the next time, after the others.
 */
export async function recoverStuckRefunds(db: AppDatabase, limit = 5): Promise<number> {
  const stuck = await db.query<{ id: string; payment_id: string; order_id: string }>(
    `SELECT attempt.id, attempt.payment_id, attempt.order_id FROM payment_adjustment_attempts attempt JOIN outbox_commands command ON command.id = attempt.outbox_command_id
     WHERE attempt.status IN ('queued', 'processing', 'reconciling') AND attempt.provider_reference IS NULL AND command.status IN ('dead_letter', 'reconciling')
       AND NOT EXISTS (SELECT 1 FROM financial_operations_alerts alert WHERE alert.alert_type = $1 AND alert.entity_type = 'payment_adjustment_attempt' AND alert.entity_id = attempt.id)
     ORDER BY EXISTS (SELECT 1 FROM financial_operations_alerts alert WHERE alert.alert_type = $2 AND alert.entity_type = 'payment_adjustment_attempt' AND alert.entity_id = attempt.id),
       attempt.created_at, attempt.id LIMIT $3`, [REFUND_UNKNOWN_ALERT, REFUND_STUCK_ALERT, limit]);
  for (const { id, payment_id: paymentId, order_id: orderId } of stuck) {
    try {
      await withOrderPayoutLocks(db, paymentId, orderId, async () => await db.transaction(async (transaction) => {
        const attempt = await getPaymentAdjustmentAttempt(transaction, id);
        if (!attempt.outboxCommandId || attempt.providerReference || !isOpenRefund(attempt)) return;
        const command = await getOutboxCommand(transaction, attempt.outboxCommandId);
        if (!["dead_letter", "reconciling"].includes(command.status)) return;
        await saveUnclear(transaction, command as OutboxCommand<PaymentRefundCommandPayload>, storedRun(command));
        if (!mayBeSent(attempt)) return await endUnsentRefund(transaction, { attempt, order: await getOrder(transaction, orderId),
          reason: `an error had stopped it before it was sent${command.errorMessage ? ` (${errorCause(command.errorMessage)})` : ""}` });
        const now = new Date().toISOString();
        await transaction.execute("UPDATE payment_adjustment_attempts SET status = 'processing', started_at = COALESCE(started_at, created_at), updated_at = $1 WHERE id = $2", [now, id]);
        await transaction.execute("UPDATE outbox_commands SET status = 'pending', next_attempt_at = $1, updated_at = $1 WHERE id = $2 AND status IN ('dead_letter', 'reconciling')", [now, command.id]);
      }));
    } catch (error) { await alertStuckRefund(db, id, error); }
  }
  return stuck.length;
}

/** Keeps both names of a refund when the provider's answer has two, and counts a refund that the provider made at once. */
async function recordRefundAnswer(db: AppDatabase, attempt: PaymentAdjustmentAttempt, result: PaymentRefundResult): Promise<void> {
  await keepReportedNames(db, attempt.paymentId, attempt.provider, [result.providerReference, result.refundId]);
  if (result.status !== "succeeded") return;
  const { providerReference } = await getPayment(db, attempt.paymentId);
  await processPaymentAdjustmentEvent(db, {
    provider: attempt.provider, attemptId: attempt.id,
    event: { kind: "adjustment", eventId: `refund-response:${result.providerReference}`, providerReference,
      providerCaseReference: result.providerReference, adjustmentType: "refund", status: "succeeded", amount: attempt.amount,
      currency: attempt.currency, occurredAt: new Date().toISOString(), rawPayload: result.rawPayload },
  });
}

/** Sends the refund if it is certain that nobody did. If it may be at the provider, or an earlier one that staff ended, it says what to look for there. */
async function sendRefund(
  db: AppDatabase, command: OutboxCommand<PaymentRefundCommandPayload>, provider: PaymentProvider, refundsEnabled: boolean, run: RefundRun,
): Promise<RefundDelivery | { lookFor: PaymentAdjustmentAttempt; payment: PaymentRecord } | { checkFirst: PaymentAdjustmentAttempt[]; payment: PaymentRecord }> {
  return await db.withAdvisoryLock(`payment-adjustment:${command.payload.paymentId}`, async () => {
    const { attempt, done } = await refundOfCommand(db, command);
    if (done) return done;
    if (attempt.provider !== provider.name || command.provider !== provider.name) throw new Error("Refund command provider mismatch.");
    if (!provider.createRefund || !provider.getRefundBalance) throw new Error("Configured payment provider does not support refunds.");
    const createRefund = provider.createRefund.bind(provider);
    const payment = await getPayment(db, attempt.paymentId);
    const order = await getOrder(db, attempt.orderId);
    if (mayBeSent(attempt)) return { lookFor: attempt, payment };
    // Before any other reason to stop or to wait, because staff must read this one.
    if (run.unclear) return await stopRefund(db, { attempt, order, ...unclearProblem(run.unclear) });
    const ended = provider.findRefund && !run.hasChecked ? (await db.query<AttemptRow>("SELECT * FROM payment_adjustment_attempts WHERE payment_id = $1 AND status = 'failed' AND failure_reason = $2 ORDER BY created_at, id", [payment.id, NOT_AT_PROVIDER])).map(mapAttempt) : [];
    const last = ended.length ? await lastSearch(db, command) : undefined;
    // Two searches at once could give two answers. So this one waits until the other has ended, or has stopped.
    if (last && last.runsUntil > Date.now()) throw new DeferredCommandError(new Date(last.runsUntil).toISOString(), "Another worker still looks for the earlier refunds.");
    // An earlier run began the search and could not save what it found. So look again before anything else can end this refund.
    if (last) {
      await startSearch(db, command, order, run);
      return { checkFirst: ended, payment };
    }
    let problem: RefundProblem | undefined;
    try { problem = await refundProblem(db, { attempt, order, payment, provider, refundsEnabled, ownAlertId: searchAlertId(command) }); }
    catch (error) { return await sendRefundLater(db, { attempt, order, command, run, error }); }
    if (problem?.isWaiting) {
      await db.execute("UPDATE payment_adjustment_attempts SET failure_reason = $1, updated_at = $2 WHERE id = $3", [problem.reason, new Date().toISOString(), attempt.id]);
      throw new DeferredCommandError(new Date(Date.now() + REFUND_WAIT_MS).toISOString(), problem.reason, {});
    }
    if (problem) return await stopRefund(db, { attempt, order, ...problem });
    if (ended.length) {
      await startSearch(db, command, order, run);
      return { checkFirst: ended, payment };
    }
    // Still open only when the search failed for an hour. From here on the refund itself holds the payout.
    await finishSearch(db, command, run);
    // This one hung, and another worker took over and still searches. Only that one may send the refund then.
    if (run.hasChecked && await lastSearch(db, command)) throw new DeferredCommandError(new Date(Date.now() + REFUND_ERROR_MS).toISOString(), "Another worker still looks for the earlier refunds.");
    let result: PaymentRefundResult | undefined;
    const mark = new Date().toISOString();
    run.unsentMark = mark;
    try {
      result = await executeOperationalEffect(db, {
        effectType: "payment_refund",
        scopes: [
          { scopeType: "payment", scopeId: payment.id },
          { scopeType: "order", scopeId: order.id },
        ],
      }, async () => {
        await moveAttemptToProcessing(db, attempt.id, mark);
        run.unsentMark = undefined;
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
      run.result = result;
      run.providerReference = result.providerReference;
      await db.execute("UPDATE payment_adjustment_attempts SET status = 'reconciling', provider_reference = $1, provider_case_reference = $1, started_at = COALESCE(started_at, $2), updated_at = $3 WHERE id = $4 AND status = 'processing'", [result.providerReference, new Date().toISOString(), new Date().toISOString(), attempt.id]);
    } catch (error) {
      if (run.unsentMark) throw error;
      if (error instanceof AmbiguousProviderError) run.providerReference = error.providerReference;
      const reason = error instanceof Error ? error.message : String(error);
      // Only a clear refusal by the provider proves that there is no refund. The words of a message prove nothing.
      const status = error instanceof AmbiguousProviderError || result ? 0 : (error as { status?: number } | undefined)?.status ?? 0;
      if (status === 429) return await sendRefundLater(db, { attempt, order, command, run, error });
      if (status >= 400 && status < 500 && ![408, 409].includes(status)) return await stopRefund(db, { attempt, order, reason });
      return await waitForRefundOutcome(db, { attempt: await getPaymentAdjustmentAttempt(db, attempt.id), order, provider, reason, providerReference: run.providerReference });
    }
    await recordRefundAnswer(db, attempt, result);
    return { providerReference: result.providerReference, response: result.rawPayload };
  });
}

export async function processPaymentAdjustmentInboxEvent(db: AppDatabase, inbox: InboxEvent<PaymentAdjustmentWebhookEvent>, notificationProvider?: string) {
  return await processPaymentAdjustmentEvent(db, { provider: inbox.provider as PaymentProviderName, event: inbox.payload, inboxEventId: inbox.id, notificationProvider });
}

export async function processPaymentAdjustmentEvent(
  db: AppDatabase,
  input: { provider: PaymentProviderName; event: PaymentAdjustmentWebhookEvent; inboxEventId?: string; notificationProvider?: string; actor?: AuditActor; attemptId?: string; countedByStaff?: boolean; isStaffResult?: boolean; /** The event that staff count now. They can count less than it said. */ reportedEventId?: string },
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
    // Only a success proves which names belong together. Neo can take a pending event of another refund for its own.
    if (input.event.adjustmentType === "refund" && input.event.status === "succeeded") await keepReportedNames(transaction, payment.id, input.provider, [input.event.providerCaseReference, input.event.providerRefundId]);
    // An extra payment never paid for the order, so nothing below may change the order, its payout or the seller's balance.
    const isExtra = await isExtraPayment(transaction, payment.id);
    const allocation = await adjustmentAllocation(transaction, order, payment, isExtra);
    const { lost: lostBefore, hasEnded, hasOpened, isOpen } = await caseSoFar(transaction, payment.id, input.event);
    // Staff who say how a chargeback ended know the earlier losses, so this is not one of those again.
    const lost = input.isStaffResult ? [] : lostBefore;
    const tellStaff = async (type: string, message: string, severity: "warning" | "critical" = "warning", about = input.event.eventId) => await createOperationsAlert(transaction, { type, entityType: "payment", entityId: `${payment.id}:${about}`, severity,
      message: `${input.event.adjustmentType[0]!.toUpperCase()}${input.event.adjustmentType.slice(1)} ${input.event.providerCaseReference} on payment ${payment.id} for order ${order.orderNumber}: ${message}`,
      details: { provider: input.provider, eventId: input.event.eventId, amount: input.event.amount, currency: input.event.currency } });
    // Every case opens before it ends. An "opened" that Neo sees for the first time after the result is that one, and it comes late.
    if (input.event.status === "opened" && hasEnded && !hasOpened) {
      await insertEvidence(transaction, input, payment.id, undefined, zeroOwners(), "observed", NOTHING_NOTE);
      await tellStaff("provider_chargeback_opened_late", "the provider reported that it opened, but Neo already had its result. Neo took it as a late message and held nothing. Check with the provider that it is not open now.");
      return { outcome: "observed", payment, order };
    }
    // Nothing else shows that the buyer may not have money that Neo counted as paid back. It is said before Neo looks which open refund this event ends. This changes no balance.
    // There is one open alert for each counted refund, however often and under whatever name the provider reports it. "Needs attention" also comes as failed.
    if (input.event.status === "failed") for (const { refund, amount } of await countedUnderNamesOf(transaction, payment.id, input.event)) await tellStaff("refund_failed_after_count",
      `the provider reported that this refund of ${amountText(input.event)} failed or needs attention, but Neo had already counted ${amountText({ amount: Number(amount), currency: payment.currency })} for it as paid back. That stays counted. Check with the provider what happened. If the buyer does not get the money, they are still owed it, and a developer must correct Neo's records of this payment.`, "critical", refund);
    // Staff who count a refund were told about Neo's own one and say that this is another.
    // A refund that staff ended as not made is the exception: the money that they count now can only be that one.
    const own = input.countedByStaff ? await findEndedRefund(transaction, payment.id, input.reportedEventId) : await findOwnRefund(transaction, payment.id, input.event, input.attemptId);
    const attempt = own?.attempt;
    if (!input.countedByStaff && !own?.isCertain) {
      const kept = await keepApart(transaction, input, payment, order, own);
      if (kept) return kept;
      if (own?.isUnclear) return await askWhichRefund(transaction, input, payment, order, own.attempt);
    }
    if (input.event.status === "won" && lost.length && !isOpen && !isExtra) {
      return await recordConflict(transaction, input, payment, order, "The provider reported a chargeback as won after Neo counted it as lost.");
    }
    if (input.event.status === "lost" && payment.status === "partially_refunded" && !isOpen && lost.includes(input.event.amount)) {
      await insertEvidence(transaction, input, payment.id, undefined, zeroOwners(), "observed", NOTHING_NOTE);
      await tellStaff("provider_chargeback_loss_repeated", `the provider reported a loss of ${amountText(input.event)} again. Neo counted it once. Check with the provider that it took the money only once.`);
      return { outcome: "observed", payment, order };
    }
    let owners: SettlementAdjustmentOwners;
    let excess = 0;
    if (attempt) {
      const isOtherAmount = attempt.amount !== input.event.amount && !input.countedByStaff;
      // The provider named this refund by its id, so staff can count the other amount as its result.
      if (isOtherAmount && own?.isCertain && attempt.providerReference) await keepEventReference(transaction, attempt.id, input);
      if (isOtherAmount) return await recordConflict(transaction, input, payment, order, "Adjustment amount does not match the queued refund attempt.", attempt);
      owners = attempt.owners;
      await keepEventReference(transaction, attempt.id, input);
      if (own?.mayAlsoBe && input.event.status === "succeeded") await alertRefundAfterAll(transaction, { ended: own.mayAlsoBe, order, event: input.event, isUnclear: true });
      else if (isBackAtProvider(attempt) ? input.event.status !== "not_found" : isEndedByStaff(attempt) && ["succeeded", "pending"].includes(input.event.status)) await alertRefundAfterAll(transaction, { ended: attempt, order, event: input.event });
      if (own?.isCounted) {
        await insertEvidence(transaction, input, payment.id, attempt.id, owners, "observed", "Neo already counted this refund; nothing to change.");
        return { outcome: "observed", payment, order };
      }
      const remaining = subtractOwners(allocation.owners, await appliedOwners(transaction, payment.id));
      if (input.event.status === "succeeded" && (!fitsOwners(owners, remaining) || attempt.amount !== input.event.amount)) {
        // A chargeback took money while this refund was at the provider. The buyer has both, so it is recorded as it happened.
        excess = Math.max(0, input.event.amount - ownerTotal(remaining));
        owners = proportionalOwners(remaining, input.event.amount - excess);
      }
    } else {
      const applied = await appliedOwners(transaction, payment.id);
      const remaining = subtractOwners(allocation.owners, applied);
      // These take no money, and a provider can name the whole payment although a part of it is already gone.
      const amount = ["opened", "won", "failed"].includes(input.event.status) ? Math.min(input.event.amount, ownerTotal(remaining)) : input.event.amount;
      // Late news of a refund that Neo already counted takes no money. If it is a new refund after all, its success still reaches staff.
      if (input.event.adjustmentType === "refund" && input.event.status === "pending" && amount > ownerTotal(remaining) && await hasCountedRefund(transaction, payment.id, amount)) {
        await insertEvidence(transaction, input, payment.id, undefined, zeroOwners(), "observed", NOTHING_NOTE);
        return { outcome: "observed", payment, order };
      }
      // A chargeback that was won and a refund that failed can also end when nothing is left.
      // A loss when nothing is left ends the chargeback too. Its reserve holds no money any more, and staff still get the alert.
      if (input.event.status === "lost" && !ownerTotal(remaining)) await releaseSettlementReserve(transaction, { paymentId: payment.id, providerCaseReference: input.event.providerCaseReference, occurredAt: input.event.occurredAt });
      if ((!amount && !["won", "failed"].includes(input.event.status)) || amount > ownerTotal(remaining)) return await recordConflict(transaction, input, payment, order, "It does not fit what is left of the payment.");
      owners = proportionalOwners(remaining, amount);
    }
    const actor: AuditActor = { actorType: "provider", actorId: input.provider };
    if (input.event.status === "pending" || input.event.status === "not_found") {
      if (attempt && !isBackAtProvider(attempt)) await markAttemptReconciling(transaction, attempt.id, input.event.status === "not_found" ? UNKNOWN_REFERENCE : "Provider reports the refund is pending.");
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "observed", input.event.status === "not_found" ? "Provider did not find the refund; no replay was issued." : "Provider adjustment remains pending.");
      await reopenReportedRefund(transaction, payment.id);
      return { outcome: "observed", payment, order };
    }
    if (attempt) {
      await closeUnknownRefund(transaction, attempt.id);
      // That alert says that the result is not known yet. The refund can turn up as pending again after this, and then it needs a new one.
      await transaction.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1, entity_id = entity_id || ':' || id WHERE alert_type = $2 AND entity_id = $3 AND status = 'open'", [new Date().toISOString(), REFUND_AFTER_ALL_ALERT, `${attempt.id}:pending`]);
    }
    if (input.event.status === "failed") {
      if (attempt) {
        // One that staff had ended is again what it was, so staff hear about it if it succeeds even after this.
        await failAttempt(transaction, attempt.id, isBackAtProvider(attempt) ? NOT_AT_PROVIDER : "Provider reported the refund failed.");
        await giveBackAfterRefund(transaction, attempt, actor, input.event.occurredAt);
      } else await releaseSettlementReserve(transaction, { paymentId: payment.id, providerCaseReference: input.event.providerCaseReference, occurredAt: input.event.occurredAt });
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "applied", "Provider failure released the reserved settlement without moving money.");
      await reopenReportedRefund(transaction, payment.id);
      return { outcome: "applied", payment: await getPayment(transaction, payment.id), order: await getOrder(transaction, order.id) };
    }
    if (input.event.status === "opened") {
      await postSettlementReserve(transaction, { paymentId: payment.id, orderId: order.id, providerCaseReference: input.event.providerCaseReference,
        currency: payment.currency, merchantId: order.merchantId, creatorId: allocation.creatorId, owners, reason: "Provider chargeback opened.", occurredAt: input.event.occurredAt });
      if (!isExtra) {
        // An order that the seller prepares or the courier has keeps its status for tracking. The active reserve then holds the payout by itself.
        if (CHARGEBACK_ORDER_STATUSES.includes(order.status)) await markOrderDisputed(transaction, order, actor, input.event.providerCaseReference);
        await freezeOrderPayouts(transaction, order.id, actor, "Provider chargeback opened; settlement is reserved.", input.event.occurredAt);
      }
      if (hasEnded && !isOpen) await tellStaff("provider_chargeback_reopened", `the provider opened it again after it had ended. ${isExtra ? "It is on an extra payment, so nothing changed for the seller." : "Neo holds the seller's payout until the provider reports the new result."} Check with the provider that it is open.`);
      await createOperationsAlert(transaction, { type: "provider_chargeback_opened", entityType: "payment", entityId: payment.id, severity: "warning",
        message: isExtra ? `A provider chargeback opened on extra payment ${payment.id} for order ${order.orderNumber}. The order and the seller's payout did not change.`
          : "A provider chargeback opened and the affected settlement was reserved.", details: { provider: input.provider, providerCaseReference: input.event.providerCaseReference, amount: input.event.amount, currency: input.event.currency } });
      if (input.notificationProvider && !isExtra) await queueChargebackOpenedNotification(transaction, { order, payment, event: input.event, provider: input.notificationProvider, traceId: `payment-adjustment:${input.event.eventId}` });
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "observed", isExtra ? "Provider chargeback opened on an extra payment." : "Provider chargeback opened and settlement was reserved.");
      return { outcome: "observed", payment, order: await getOrder(transaction, order.id) };
    }
    if (input.event.status === "won") {
      await releaseSettlementReserve(transaction, { paymentId: payment.id, providerCaseReference: input.event.providerCaseReference, occurredAt: input.event.occurredAt });
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "applied", isExtra ? "Chargeback on an extra payment was won; the money is still held for the buyer."
        : "Chargeback was won and its reserve was released; the payout goes through the normal checks again.");
      await closeQuestions(transaction, payment.id, input.event.providerCaseReference);
      if (!isExtra) await restoreOrderAfterChargeback(transaction, payment.id, actor);
      if (lost.length) await tellStaff("provider_chargeback_ended_again", "it opened again and is now won. The loss that Neo counted before stays counted. Check with the provider if that money came back.");
      return { outcome: "applied", payment, order: await getOrder(transaction, order.id) };
    }

    const appliedBefore = await appliedOwners(transaction, payment.id);
    const remainingBefore = subtractOwners(allocation.owners, appliedBefore);
    assertOwnerAllocation(owners, input.event.amount - excess, remainingBefore);
    const ledgerCaseReference = attempt ? `refund-attempt:${attempt.id}` : input.event.providerCaseReference;
    const cumulative = ownerTotal(appliedBefore) + input.event.amount - excess;
    const ledger = isExtra ? {
      transaction: await postExtraPaymentAdjustment(transaction, { payment, amount: input.event.amount, adjustmentType: input.event.adjustmentType,
        sourceEventId: `${input.provider}:${input.event.eventId}`, occurredAt: input.event.occurredAt, fullyReturned: cumulative === payment.amount }),
      negativeBalances: [],
    } : await postPaymentAdjustmentLedger(transaction, {
      paymentId: payment.id, order, currency: payment.currency, owners, excess,
      adjustmentType: input.event.adjustmentType, sourceEventId: `${input.provider}:${input.event.eventId}`,
      providerCaseReference: ledgerCaseReference, occurredAt: input.event.occurredAt, creatorId: allocation.creatorId,
    });
    const nextPaymentStatus = cumulative === payment.amount ? "refunded" : "partially_refunded";
    await transaction.execute("UPDATE payments SET status = $1, updated_at = $2 WHERE id = $3 AND status IN ('confirmed', 'partially_refunded')", [nextPaymentStatus, input.event.occurredAt, payment.id]);
    if (excess) await tellStaff("refund_exceeded_payment", `the provider sent this refund of ${amountText(input.event)} to the buyer. That is ${amountText({ amount: excess, currency: payment.currency })} more than was left, because a chargeback took money while the refund was on its way. Neo counted all of it and took nothing more from the seller. Ask the provider or the buyer for the money that was too much.`, "critical");
    if (cumulative === payment.amount && !isExtra && payment.status !== "refunded") {
      // The courier's updates need an order that is on its way, so one with a courier keeps its status. The seller's actions check the payment.
      await transaction.execute(`UPDATE orders SET status = 'refunded', updated_at = $1 WHERE id = $2 AND (status IN ('paid', 'completed', 'delivered', 'disputed', 'refund_requested')
        OR (status IN ('accepted', 'preparing', 'ready_for_dispatch') AND shipment_id IS NULL))`, [input.event.occurredAt, order.id]);
      if (["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit"].includes(order.status)) {
        const isClosed = (await getOrder(transaction, order.id)).status === "refunded";
        await tellStaff("order_lost_its_payment", `it took the last of the payment while the order was ${order.status.replaceAll("_", " ")}. ${isClosed
          ? "Neo closed the order, and the seller cannot send it. Tell the seller, who may have packed the goods."
          : "The courier may already have the goods, so Neo left the order as it is for tracking. Stop the delivery if you can. The seller cannot complete the order."} Nothing is paid out for it.`, "critical");
      }
    }
    if (cumulative === payment.amount) await releaseUncountedReserves(transaction, payment.id, input.event.occurredAt);
    if (!isExtra) await freezeOrderPayouts(transaction, order.id, actor, `Payment ${input.event.adjustmentType} reduced the funded settlement.`, input.event.occurredAt);
    if (attempt) {
      await transaction.execute("UPDATE payment_adjustment_attempts SET status = 'succeeded', failure_reason = NULL, completed_at = $1, updated_at = $2 WHERE id = $3 AND status IN ('queued', 'processing', 'reconciling', 'failed')", [input.event.occurredAt, new Date().toISOString(), attempt.id]);
    }
    await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "applied", "Provider adjustment posted once against the original settlement allocation.");
    if (attempt) await reopenReportedRefund(transaction, payment.id);
    await closeQuestions(transaction, payment.id, input.event.providerCaseReference);
    if (input.event.status === "lost" && lost.length) await tellStaff("provider_chargeback_ended_again", `a loss of ${amountText(input.event)} came after an earlier loss in the same case. Neo counted both. Check with the provider that it took the money both times.`);
    const isRestored = !isExtra && input.event.status === "lost" && await restoreOrderAfterChargeback(transaction, payment.id, actor);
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
        isRestored, sellerOwes: ledger.negativeBalances.some((balance) => balance.ownerType === "merchant"),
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
  if (result.details?.note && result.details.note !== attempt.idempotencyKey) {
    // An event that did not say which refund it was about gave this one the reference of another. Without it, this one has its own form again.
    await db.execute("UPDATE payment_adjustment_attempts SET provider_reference = NULL, provider_case_reference = NULL WHERE id = $1 AND provider_reference = $2 AND status = 'reconciling'", [attempt.id, attempt.providerReference]);
    throw new Error(`The provider has the reference ${attempt.providerReference} for another refund of Neo, so Neo does not use it for this one any more. No money was counted. Look for this refund at the provider and answer its form on this page.`);
  }
  const amount = result.amount ?? attempt.amount, isOtherAmount = amount !== attempt.amount;
  if (isOtherAmount && result.status !== "succeeded") throw new Error("Provider refund status amount does not match the local attempt.");
  if (result.currency !== undefined && result.currency !== attempt.currency) throw new Error("Provider refund status currency does not match the local attempt.");
  const payment = await getPayment(db, attempt.paymentId);
  await keepCaseReference(db, attempt.id, result);
  // A refund that succeeded with another amount is a question to staff, and only one, however often they poll.
  await processPaymentAdjustmentEvent(db, {
    provider: input.provider.name, attemptId: attempt.id,
    actor: input.actor,
    event: { kind: "adjustment", eventId: `refund-poll:${attempt.id}:${isOtherAmount ? amount : result.observedAt}:${result.status}`,
      providerReference: payment.providerReference, providerCaseReference: attempt.providerReference,
      adjustmentType: "refund", status: result.status, amount, currency: attempt.currency,
      occurredAt: result.observedAt, rawPayload: { providerResult: result.rawPayload, operationsNote: note } },
  });
  return await getPaymentAdjustmentAttempt(db, attempt.id);
}

export async function paymentAdjustmentOperationsPage(db: AppDatabase) {
  return {
    maybeSent: await maybeSentRefunds(db),
    attempts: (await db.query<AttemptRow>("SELECT * FROM payment_adjustment_attempts ORDER BY created_at DESC, id DESC LIMIT 200")).map(mapAttempt),
    evidence: await db.query("SELECT * FROM payment_adjustment_evidence ORDER BY created_at DESC, id DESC LIMIT 300"),
    reserves: await db.query("SELECT * FROM settlement_reserve_lots ORDER BY created_at DESC, id DESC LIMIT 200"),
    negativeBalances: await db.query("SELECT * FROM settlement_negative_balances WHERE amount > 0 ORDER BY amount DESC, owner_type, owner_id"),
    alerts: await Promise.all((await db.query<Record<string, unknown> & AlertRow>("SELECT * FROM financial_operations_alerts WHERE status = 'open' ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, created_at, id"))
      .map(async (alert) => [CONFLICT_ALERT, HELD_ALERT].includes(alert.alert_type) ? { ...alert, facts: await alertFacts(db, alert), ...await ownRefundFirst(db, alert) } : alert)),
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

const isEndedByStaff = (attempt: PaymentAdjustmentAttempt) => attempt.status === "failed" && attempt.failureReason === NOT_AT_PROVIDER;
const isBackAtProvider = (attempt: PaymentAdjustmentAttempt) => attempt.status === "reconciling" && attempt.failureReason === BACK_AT_PROVIDER;

/** The refund that staff ended because the provider did not have it, if the event that they count now is about it: it named that refund, or it has the same amount. Or Neo's own refund that still waits, if the event has its reference. */
async function findEndedRefund(db: AppDatabase, paymentId: string, reportedEventId?: string): Promise<OwnRefund | undefined> {
  const row = await db.queryOne<AttemptRow>(`SELECT ended.* FROM payment_adjustment_attempts ended JOIN payment_adjustment_evidence reported ON reported.payment_id = ended.payment_id AND reported.provider = ended.provider
    WHERE ended.payment_id = $1 AND reported.provider_event_id = $3 AND reported.adjustment_type <> 'chargeback'
      AND ((ended.status = 'failed' AND ended.failure_reason = $2
          AND (reported.payment_adjustment_attempt_id = ended.id OR ended.provider_case_reference = reported.provider_case_reference OR ended.amount = reported.amount))
        OR (ended.status IN ('processing', 'reconciling') AND reported.provider_case_reference IN (ended.provider_reference, ended.provider_case_reference)))
    ORDER BY CASE WHEN ended.status <> 'failed' THEN 0 ELSE 1 END, CASE WHEN reported.payment_adjustment_attempt_id = ended.id OR ended.provider_case_reference = reported.provider_case_reference THEN 0 ELSE 1 END, ended.created_at, ended.id LIMIT 1`, [paymentId, NOT_AT_PROVIDER, reportedEventId ?? null]);
  return row && { attempt: mapAttempt(row), isCertain: false, isCounted: false };
}

type OwnRefund = {
  attempt: PaymentAdjustmentAttempt;
  /** The event names this refund, or can be about no other one. */
  isCertain: boolean;
  isCounted: boolean;
  /** The event does not say which refund it is, and it can also be this one, which staff ended as not made. */
  mayAlsoBe?: PaymentAdjustmentAttempt;
  /** The event can be about this refund, which staff ended as not made, or about another one that Neo sent. Only a person can find out. */
  isUnclear?: boolean;
};

/**
 * The refund by Neo that this event is about. Neo can count a refund from the provider's answer or a poll before the event
 * arrives, and an event does not always carry a reference that Neo knows. The provider sends one event for each refund, so
 * an unknown one belongs to the refund that still waits for its event. Another refund then counts with its own event.
 */
async function findOwnRefund(db: AppDatabase, paymentId: string, event: PaymentAdjustmentWebhookEvent, attemptId?: string): Promise<OwnRefund | undefined> {
  if (event.adjustmentType === "chargeback") return undefined;
  const rows = await db.query<AttemptRow & { is_counted: boolean; has_event: boolean }>(
    `SELECT attempt.*,
       EXISTS (SELECT 1 FROM payment_adjustment_evidence seen WHERE seen.payment_adjustment_attempt_id = attempt.id AND seen.provider_status = 'succeeded' AND seen.outcome = 'applied') AS is_counted,
       EXISTS (SELECT 1 FROM payment_adjustment_evidence seen WHERE seen.payment_adjustment_attempt_id = attempt.id AND seen.provider_status = 'succeeded' AND seen.outcome IN ('applied', 'observed')
         AND seen.provider_event_id NOT LIKE 'refund-poll:%' AND seen.provider_event_id NOT LIKE 'refund-response:%') AS has_event
     FROM payment_adjustment_attempts attempt WHERE attempt.payment_id = $1 ORDER BY attempt.created_at, attempt.id`, [paymentId]);
  const reference = event.providerCaseReference, refundId = event.providerRefundId;
  const named = rows.find((row) => attemptId ? row.id === attemptId
    : row.provider_case_reference === reference || (refundId !== undefined && row.provider_reference === refundId) || (!row.has_event && row.provider_reference === reference));
  // Two different refund ids are two refunds.
  const waiting = rows.filter((row) => !refundId || !/^\d+$/.test(row.provider_reference ?? "") || row.provider_reference === refundId);
  const counted = waiting.find((item) => item.is_counted && !item.has_event && item.amount === event.amount);
  const running = waiting.find((item) => ["queued", "processing", "reconciling"].includes(item.status));
  // One that staff ended as not made, also if it is open again, or if Neo has another reference for it: the provider can have two.
  const ended = waiting.find((item) => item.amount === event.amount && (isBackAtProvider(mapAttempt(item)) || isEndedByStaff(mapAttempt(item))));
  // Once Neo sent another refund as well, only a reference says that the event is about the ended one. The mark for "no reference" is none.
  if (ended && (!named || reference.startsWith(NO_REFUND_REFERENCE)) && rows.some((other) => other !== ended && (other.started_at !== null || ["processing", "reconciling", "succeeded"].includes(other.status)))) {
    const isRepeat = running && running !== ended && running.status !== "queued" && running.amount === event.amount;
    // A failure that names no refund ends none: each keeps its hold, because it may still pay the buyer. While the repeat runs, a pending
    // event changes nothing. The repeat does not get its reference, because a failure under that one could then end the wrong refund.
    if (event.status === "failed" || (isRepeat && event.status === "pending")) return undefined;
    // Staff can poll a repeat whose reference Neo has, and then they know which one succeeded. It can also be one that Neo already counted.
    if (!isRepeat || running.provider_reference || counted) return { attempt: mapAttempt(ended), isCertain: false, isCounted: false, isUnclear: true };
    return { attempt: mapAttempt(running), isCertain: true, isCounted: false, mayAlsoBe: mapAttempt(ended) };
  }
  // Pending can be late news of a refund that is already counted, and one that was not sent yet cannot be pending. So it then goes to none.
  const isLateNews = event.status === "pending" && (counted !== undefined || running?.status === "queued");
  const row = named ?? (event.status === "succeeded" ? counted : undefined) ?? ended ?? (isLateNews ? undefined : running);
  // A refund that is only queued has not reached the provider yet.
  return row && { attempt: mapAttempt(row), isCertain: Boolean(named) || (!row.provider_reference && !["queued", "failed"].includes(row.status)), isCounted: row.is_counted };
}

/**
 * The provider reported a refund and did not say if it is the one that staff ended or another one that Neo sent. Nothing is counted or opened
 * again, and the payout waits until staff answer. One refund can have several events before its result, so there is one question about those.
 */
async function askWhichRefund(db: AppDatabase, input: Parameters<typeof insertEvidence>[1], payment: PaymentRecord, order: OrderRecord, ended: PaymentAdjustmentAttempt) {
  if (input.event.status === "pending" && (isBackAtProvider(ended) || await db.queryOne(
    `SELECT alert.id FROM financial_operations_alerts alert JOIN payment_adjustment_evidence asked ON alert.entity_id = asked.payment_id || ':' || asked.provider_event_id
     WHERE asked.payment_id = $1 AND asked.provider_status = 'pending' AND alert.alert_type = $2 AND alert.entity_type = 'payment' AND alert.status = 'open' LIMIT 1`, [payment.id, CONFLICT_ALERT]))) {
    await insertEvidence(db, input, payment.id, undefined, zeroOwners(), "observed", NOTHING_NOTE);
    return { outcome: "observed" as const, payment, order };
  }
  return await recordConflict(db, input, payment, order, `Neo sent more than one refund on this payment, and the provider did not say which one this is about. One of them, of ${amountText(ended)}, was recorded by staff as not made.`);
}

/** The provider can have two references for one refund, and an event can name either. */
async function keepCaseReference(db: AppDatabase, attemptId: string, { providerReference, caseReference, refundId }: PaymentRefundStatusResult): Promise<void> {
  if (!caseReference) return;
  const { paymentId, provider } = await getPaymentAdjustmentAttempt(db, attemptId);
  await keepReportedNames(db, paymentId, provider, [providerReference, String(caseReference), refundId]);
  await db.execute(`UPDATE payment_adjustment_attempts SET provider_case_reference = $1 WHERE id = $2
    AND NOT EXISTS (SELECT 1 FROM payment_adjustment_attempts other WHERE other.id <> $2 AND $1 IN (other.provider_reference, other.provider_case_reference))`, [String(caseReference), attemptId]);
}

/** The reference in the provider's answer to our refund stays, because polling needs it. The one in its events is kept beside it. */
async function keepEventReference(db: AppDatabase, attemptId: string, input: { event: PaymentAdjustmentWebhookEvent; attemptId?: string }): Promise<void> {
  const { event } = input;
  if (input.attemptId || (event.status !== "succeeded" && event.providerCaseReference.startsWith(NO_REFUND_REFERENCE))) return;
  // Two refunds of one amount can have swapped their events, and no two attempts may hold one reference. Both are counted, each once.
  await db.execute(`UPDATE payment_adjustment_attempts attempt SET provider_reference = COALESCE(provider_reference, CASE WHEN NOT EXISTS (SELECT 1 FROM payment_adjustment_attempts other
      WHERE other.provider = attempt.provider AND other.provider_reference = $1 AND other.id <> attempt.id) THEN $1 END), provider_case_reference = $2, updated_at = $3 WHERE id = $4`,
    [event.providerRefundId ?? event.providerCaseReference, event.providerCaseReference, new Date().toISOString(), attemptId]);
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
  await alertConflict(db, input, payment, order, note);
  // This alert stops the payout of a partly lost payment, so its page may not offer the money and a queued transfer must go.
  // The same holds for a payment that lost nothing yet.
  if (!await isExtraPayment(db, payment.id)) await freezeOrderPayouts(db, order.id, { actorType: "provider", actorId: input.provider }, note, new Date().toISOString());
  return { outcome: "conflict" as const, payment, order };
}

const CONFLICT_ALERT = "payment_adjustment_conflict";

/** Each event has its own alert, so none is hidden behind one that is open or closed. Alerts from earlier versions have only the payment id. */
async function alertConflict(db: AppDatabase, { provider, event }: { provider: PaymentProviderName; event: PaymentAdjustmentWebhookEvent }, payment: PaymentRecord, order: OrderRecord, note: string) {
  const same = await sameAmountText(db, payment, event);
  await createOperationsAlert(db, { type: CONFLICT_ALERT, entityType: "payment", entityId: `${payment.id}:${event.eventId}`, severity: "critical",
    message: `${note} The provider reported a ${event.adjustmentType} (${event.status}) of ${amountText(event)} on payment ${payment.id} for order ${order.orderNumber}, and Neo did not count it. ${same ? `${same} ` : ""}${
      await isExtraPayment(db, payment.id) ? "Refunds of this extra payment wait while this alert is open." : "The seller's payout and refunds of this payment wait while this alert is open."}`,
    details: { provider, eventId: event.eventId } });
}

const hasCountedRefund = async (db: AppDatabase, paymentId: string, amount: number) => (await db.query(
  "SELECT id FROM payment_adjustment_evidence WHERE payment_id = $1 AND adjustment_type = 'refund' AND provider_status = 'succeeded' AND outcome = 'applied' AND amount = $2 LIMIT 1", [paymentId, amount])).length > 0;

const REFUND_NAMES_ACTION = "payment.refund_names_reported";
/** What names a refund. The mark for "no reference" can be any refund of the payment, and an id that Paystack left empty comes as the text "null", so neither names one. */
const realNames = (names: Array<string | undefined>) => [...new Set(names.filter((name): name is string => Boolean(name) && name !== "null" && !name!.startsWith(NO_REFUND_REFERENCE)))];
/** The names that the provider itself gave to one refund, for each such refund of this payment. */
const namesReportedTogether = async (db: AppDatabase, paymentId: string) => (await db.query<{ after_snapshot: string }>(
  "SELECT after_snapshot FROM audit_logs WHERE entity_type = 'payment' AND entity_id = $1 AND action = $2 ORDER BY created_at, id", [paymentId, REFUND_NAMES_ACTION]))
  .map((row) => (JSON.parse(row.after_snapshot) as { names?: string[] } | null)?.names ?? []);

/** A refund can have a reference and a number, and the evidence has one of them. When a success, or the provider's answer when Neo sends a refund, looks for it or polls it, has both, the audit log keeps them together. */
async function keepReportedNames(db: AppDatabase, paymentId: string, provider: string, reported: Array<string | undefined>): Promise<void> {
  const names = realNames(reported);
  if (names.length < 2 || (await namesReportedTogether(db, paymentId)).some((known) => names.every((name) => known.includes(name)))) return;
  await insertAuditLogAsync(db, { actor: { actorType: "provider", actorId: provider }, action: REFUND_NAMES_ACTION, entityType: "payment", entityId: paymentId, before: null, after: { names } });
}

/**
 * The counted refunds that this event names, each with its own amount. Two names are sure: the one under which Neo counted the money, and the one in the
 * provider's answer when Neo asked for the refund, which its command keeps. So is a name that the provider reported together with one of them. Neo's own refund
 * can also have a name that Neo guessed from an event, or, in a recovered command, copied from such a guess.
 */
async function countedUnderNamesOf(db: AppDatabase, paymentId: string, event: PaymentAdjustmentWebhookEvent) {
  const reported = realNames([event.providerCaseReference, event.providerRefundId]);
  const names = realNames([...reported, ...(await namesReportedTogether(db, paymentId)).filter((known) => known.some((name) => reported.includes(name))).flat()]);
  return await db.query<{ refund: string; amount: number | string }>(
    `SELECT COALESCE(counted.payment_adjustment_attempt_id, counted.provider_case_reference) AS refund, SUM(counted.amount) AS amount
     FROM payment_adjustment_evidence counted LEFT JOIN payment_adjustment_attempts attempt ON attempt.id = counted.payment_adjustment_attempt_id
       LEFT JOIN outbox_commands command ON command.id = attempt.outbox_command_id AND command.response_json IS DISTINCT FROM '{"recovered":true}'
     WHERE counted.payment_id = $1 AND counted.provider_status = 'succeeded' AND counted.outcome = 'applied'
       AND (counted.provider_case_reference = ANY($2::text[]) OR command.provider_reference = ANY($2::text[]))
     GROUP BY 1 ORDER BY 1`, [paymentId, names]);
}

/** One chargeback or refund can come under two case numbers. Neo cannot know that, so it warns when it already counted the same amount. */
async function sameAmountText(db: AppDatabase, payment: PaymentRecord, event: PaymentAdjustmentWebhookEvent): Promise<string | undefined> {
  if (!["lost", "succeeded"].includes(event.status) || event.currency !== payment.currency) return undefined;
  const row = await db.queryOne<ReportedAdjustmentRow>(
    `SELECT * FROM payment_adjustment_evidence WHERE payment_id = $1 AND amount = $2 AND outcome = 'applied' AND provider_status IN ('lost', 'succeeded')
     ORDER BY CASE WHEN provider_case_reference = $3 THEN 1 ELSE 0 END, created_at DESC LIMIT 1`, [payment.id, event.amount, event.providerCaseReference]);
  if (!row) return undefined;
  const day = new Date(row.occurred_at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Lagos" });
  return `Neo already counted a ${row.adjustment_type === "refund" ? "refund" : "loss"} of ${amountText(event)} on this payment on ${day}, ${row.provider_case_reference === event.providerCaseReference ? "in the same case" : `in case ${row.provider_case_reference}`}. Check that this is not the same one.`;
}

type AlertRow = { id: string; alert_type: string; entity_id: string; details_json: string };
/** What staff must know to answer an alert. `left` and `seller` are what is left of the payment now, in total and for the seller. */
export type AlertFacts = {
  event: PaymentAdjustmentWebhookEvent; left: number; seller: number; isExtra: boolean; isQuestion: boolean;
  /** A new loss or refund of more than what is left, so it can only count as what is left. */
  isTooMuch: boolean;
  /** The same loss of the same case again. Neo counts it once. */
  isRepeated: boolean;
  /** It can be the refund that staff ended as not made. Counting it counts all of it for that refund, or opens that refund again if there is no result yet. */
  isEndedRefund: boolean;
  /** All refunds of this payment that Neo counted, so that staff can compare them with the provider's. */
  refunded: number;
  ownTransaction?: string; sameAmount?: string;
};

/** Alerts from earlier versions have only the payment id, and the event in their details. */
const eventOfAlert = ({ entity_id: id, details_json: details }: AlertRow) => id.includes(":") ? id.slice(id.indexOf(":") + 1) : (JSON.parse(details) as { eventId?: string }).eventId;

/** The facts for each question, and for each loss or refund that Neo did not count and that can be real. Every other conflict can only be closed. So can one with the reference of Neo's own refund when that is counted: it is the same money. */
async function alertFacts(db: AppDatabase, alert: AlertRow): Promise<AlertFacts | undefined> {
  const payment = await getPayment(db, alert.entity_id.split(":")[0]!);
  const isQuestion = alert.alert_type === HELD_ALERT;
  const question = isQuestion ? await reportedInQuestion(db, payment, alert) : undefined;
  const eventId = eventOfAlert(alert);
  const ended = isQuestion ? undefined : (await findEndedRefund(db, payment.id, eventId))?.attempt, canBeEnded = ended !== undefined && isEndedByStaff(ended);
  const row = isQuestion ? question?.result ?? question?.held : await db.queryOne<ReportedAdjustmentRow>(
    `SELECT * FROM payment_adjustment_evidence reported WHERE payment_id = $1 AND provider_event_id = $2 AND outcome = 'conflict' AND provider_status IN ('lost', 'succeeded', 'pending') AND currency = $3
       AND (adjustment_type = 'chargeback' OR starts_with(provider_case_reference, $4) OR NOT EXISTS (SELECT 1 FROM payment_adjustment_attempts own
         WHERE own.payment_id = $1 AND own.status = 'succeeded' AND reported.provider_case_reference IN (own.provider_reference, own.provider_case_reference)))`,
    [payment.id, eventId ?? null, payment.currency, NO_REFUND_REFERENCE]);
  if (!row) return undefined;
  const event = reportedEvent(row, payment, row.provider_event_id);
  const isEndedRefund = canBeEnded && ended!.amount === row.amount;
  if (!isQuestion && row.provider_status === "pending" && !isEndedRefund) return undefined;
  const isExtra = await isExtraPayment(db, payment.id);
  const rest = subtractOwners((await adjustmentAllocation(db, await getOrder(db, payment.orderId), payment, isExtra)).owners, await appliedOwners(db, payment.id));
  const isRepeated = Boolean(question?.isRepeated);
  const { total: refunded } = (await db.queryOne<{ total: number }>(
    "SELECT COALESCE(SUM(amount), 0)::float8 AS total FROM payment_adjustment_evidence WHERE payment_id = $1 AND adjustment_type = 'refund' AND provider_status = 'succeeded' AND outcome = 'applied'", [payment.id]))!;
  return { event, left: ownerTotal(rest), seller: rest.merchant, isExtra, isQuestion, isRepeated, isEndedRefund, refunded, isTooMuch: !isRepeated && !isEndedRefund && ["lost", "succeeded"].includes(row.provider_status) && row.amount > ownerTotal(rest),
    ownTransaction: payment.providerTransactionId, sameAmount: await sameAmountText(db, payment, event) };
}

/** Staff decide on the amounts that they saw. Only "leave" does not depend on them. */
function refuseOldAmounts(facts: AlertFacts | undefined, input: { decision: ChargedTwiceDecision; left?: number }): void {
  if (!facts || (input.left === undefined && (input.decision === "leave" || !facts.isTooMuch)) || input.left === facts.left) return;
  throw new Error(`The amounts on your page are old. ${amountText({ amount: facts.left, currency: facts.event.currency })} of this payment is left now. Nothing was changed. Read the alert again, then choose.`);
}

/**
 * Until Neo's own refund has its result, nobody can say if an amount that went back is that refund or another one, so an alert about such
 * an amount waits. If the provider names Neo's own refund with another amount, that is the result, and staff can only count it.
 * A refund with a reference has no form to settle it. So after one day without a result, staff can answer the alert all the same.
 */
async function ownRefundFirst(db: AppDatabase, alert: AlertRow): Promise<{ waitsFor?: string; isOwnRefund?: boolean; /** Said beside the buttons. */ stillOpen?: string }> {
  if (alert.alert_type === CONFLICT_ALERT && alert.entity_id.split(":")[1] === "search") {
    const search = await db.queryOne<{ created_at: string }>("SELECT created_at FROM financial_operations_alerts WHERE id = $1", [alert.id]);
    const until = search ? Date.parse(search.created_at) + REFUND_SIGN_MS : 0;
    if (until > Date.now()) return { waitsFor: `Neo still looks at the provider for the earlier refunds of this payment. You can answer this alert from ${new Date(until).toISOString()} if it is still open then.` };
  }
  const open = await db.queryOne<AttemptRow & { is_named: boolean | null }>(
    `SELECT own.*, reported.provider_case_reference IN (own.provider_reference, own.provider_case_reference) AS is_named
     FROM payment_adjustment_attempts own JOIN payment_adjustment_evidence reported ON reported.payment_id = own.payment_id
     WHERE own.payment_id = $1 AND own.status IN ('processing', 'reconciling') AND reported.provider_event_id = $2 AND reported.adjustment_type <> 'chargeback' AND reported.provider_status = 'succeeded'`,
    [alert.entity_id.split(":")[0]!, eventOfAlert(alert) ?? null]);
  if (!open) return {};
  if (open.is_named && alert.alert_type === CONFLICT_ALERT) return { isOwnRefund: true };
  const own = mapAttempt(open), since = openSince(own);
  return own.providerReference && Date.now() - Date.parse(since) >= REFUND_ABSENT_MS
    ? { stillOpen: `Neo's own refund of ${amountText(own)} on this payment (${own.providerReference}) is still open: the provider has given no result since ${since}. So check at the provider that this amount is not that refund. If you count it here and Neo's own refund succeeds later, Neo counts both. Neo's own refund stays open and holds the payout, whatever you answer.` }
    : { waitsFor: "Neo's own refund of this payment is still waiting for an answer. Poll it first, or if it has no reference, answer the form of that refund on this page. Then no refund is counted twice, and none is forgotten." };
}

const openAlertsAbout = async (db: AppDatabase, payment: PaymentRecord, event: PaymentAdjustmentWebhookEvent, type: string) =>
  (await questionsAbout(db, payment.id, event.providerCaseReference, type)).filter((alert) => alert.status === "open").length;

/** Staff say that the provider took nothing more. A chargeback that is open on the order ends once, and not while an alert about an amount of it waits for an answer. */
async function endWithNothingTaken(db: AppDatabase, payment: PaymentRecord, event: PaymentAdjustmentWebhookEvent, input: { actor: AuditActor; notificationProvider?: string }, isQuestion: boolean): Promise<void> {
  const ending: PaymentAdjustmentWebhookEvent = { ...event, eventId: `${event.eventId}${NOTHING_TAKEN}`, status: event.adjustmentType === "refund" ? "failed" : "won", occurredAt: new Date().toISOString() };
  if ((await openedOnOrder(db, payment.id, event.providerCaseReference)).length && !await openAlertsAbout(db, payment, event, CONFLICT_ALERT)) {
    return assertRecorded(await processPaymentAdjustmentEvent(db, { provider: payment.provider, actor: input.actor, notificationProvider: input.notificationProvider, countedByStaff: true, isStaffResult: true, event: ending }));
  }
  // What was reported before this answer is not asked about or counted again.
  if (isQuestion) await insertEvidence(db, { provider: payment.provider, event: ending, actor: input.actor }, payment.id, undefined, zeroOwners(), "observed", NOTHING_TAKEN_NOTE);
}

function assertRecorded({ outcome }: { outcome: string }, wanted = "applied"): void {
  if (outcome !== wanted) throw new Error("Neo could not record this answer. Nothing was changed.");
}

/**
 * A person checked the amount with the provider. "close" counts no money and sends no payout. It gives back only what the alert and
 * its own chargeback held, and only when nothing else holds it. "count" takes all that is left. Call it under the payment lock.
 */
async function closeConflict(db: AppDatabase, alert: AlertRow, payment: PaymentRecord, input: { actor: AuditActor; decision: ChargedTwiceDecision; left?: number; notificationProvider?: string }): Promise<void> {
  const facts = await alertFacts(db, alert);
  refuseOldAmounts(facts, input);
  if (input.decision === "count" && !facts?.left && !facts?.isEndedRefund) throw new Error("There is nothing to count here. Close the alert instead.");
  // An alert from an earlier version gets the id of its event, so that a later one for the same payment can be closed too.
  const isOld = alert.entity_id === payment.id;
  const entityId = isOld ? `${payment.id}:${(JSON.parse(alert.details_json) as { eventId?: string }).eventId ?? alert.id}` : alert.entity_id;
  await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1, entity_id = $2 WHERE id = $3", [new Date().toISOString(), entityId, alert.id]);
  if (isOld) {
    // Earlier versions showed only the first conflict of a payment. Staff have not seen the others, so each gets its alert now.
    const unseen = await db.query<ReportedAdjustmentRow & { provider: PaymentProviderName; note: string }>(
      `SELECT * FROM payment_adjustment_evidence evidence WHERE payment_id = $1 AND outcome = 'conflict' AND note <> $2 AND NOT EXISTS (SELECT 1 FROM financial_operations_alerts
         WHERE alert_type = $3 AND entity_type = 'payment' AND entity_id = $1 || ':' || evidence.provider_event_id) ORDER BY created_at, id`, [payment.id, HELD_NOTE, CONFLICT_ALERT]);
    const order = await getOrder(db, payment.orderId);
    for (const row of unseen) await alertConflict(db, { provider: row.provider, event: reportedEvent(row, payment, row.provider_event_id) }, payment, order, row.note);
  }
  if (facts?.left || facts?.isEndedRefund) {
    const { event, left } = facts;
    if (await openAlertsAbout(db, payment, event, HELD_ALERT)) throw new Error(`There is also an open question about this ${event.adjustmentType}, because the payment was charged twice. Answer that one first. Nothing was changed.`);
    if (input.decision === "count") {
      assertRecorded(await processPaymentAdjustmentEvent(db, { provider: payment.provider, actor: input.actor, notificationProvider: input.notificationProvider, countedByStaff: true, isStaffResult: true, reportedEventId: event.eventId,
        event: { ...event, eventId: `${event.eventId}:rest-taken`, amount: facts.isEndedRefund ? event.amount : Math.min(event.amount, left) } }), event.status === "pending" ? "observed" : "applied");
    } else await endWithNothingTaken(db, payment, event, input, false);
  }
  // Every payment waits for this alert, but only a partly lost one can have an order that was left disputed because of it.
  if (payment.status === "partially_refunded" && !await isExtraPayment(db, payment.id)) await restoreOrderAfterChargeback(db, payment.id, input.actor);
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
export async function adjustmentsBeforePayment(db: AppDatabase, payment: PaymentRecord): Promise<{ returned: number; applied: boolean }> {
  const rows = (await db.query<{ note: string; outcome: string; provider_status: string; amount: number; currency: string }>(
    "SELECT note, outcome, provider_status, amount, currency FROM payment_adjustment_evidence WHERE payment_id = $1 ORDER BY created_at, id", [payment.id]))
    .filter((row) => ["succeeded", "lost"].includes(row.provider_status));
  // The same order and the same limit as when they are applied, so this is the amount that will have gone back.
  const returned = rows.filter((row) => row.note === BEFORE_PAYMENT_NOTE && row.currency === payment.currency)
    .reduce((sum, row) => sum + row.amount <= payment.amount ? sum + row.amount : sum, 0);
  return { returned, applied: rows.some((row) => row.outcome === "applied") };
}

export async function reportPaymentAfterRefund(db: AppDatabase, { order, payment }: { order: OrderRecord; payment: PaymentRecord }): Promise<void> {
  await alertStaff(db, { type: "payment_confirmed_after_refund", entityId: payment.id, order, payment, now: new Date().toISOString(),
    message: `The provider confirmed payment ${payment.id} of ${amountText(payment)} for order ${order.orderNumber} after its refund was already recorded. Neo did not hold the money or tell the buyer. The old refund may have changed the order and the seller's balance by mistake, so a developer must check the records. Do not refund this payment again.` });
}

type ReportedAdjustmentRow = {
  provider_event_id: string; provider_case_reference: string; adjustment_type: PaymentAdjustmentWebhookEvent["adjustmentType"];
  provider_status: PaymentAdjustmentWebhookEvent["status"]; amount: number; currency: Currency; occurred_at: string;
};

/** An event that was recorded but not applied, to run again under its own id. */
function reportedEvent(row: ReportedAdjustmentRow, payment: PaymentRecord, eventId: string): PaymentAdjustmentWebhookEvent {
  return { kind: "adjustment", eventId, providerReference: payment.providerReference, providerCaseReference: row.provider_case_reference, adjustmentType: row.adjustment_type,
    status: row.provider_status, amount: row.amount, currency: row.currency, occurredAt: row.occurred_at, rawPayload: {} };
}

/** Applies what was reported before the payment was confirmed. Safe to repeat. Call it without holding the payment's row lock. */
export async function applyAdjustmentsBeforePayment(db: AppDatabase, payment: PaymentRecord, notificationProvider?: string): Promise<boolean> {
  const rows = await db.query<ReportedAdjustmentRow>(
    "SELECT * FROM payment_adjustment_evidence WHERE payment_id = $1 AND note = $2 ORDER BY created_at, id", [payment.id, BEFORE_PAYMENT_NOTE]);
  for (const row of rows) {
    await processPaymentAdjustmentEvent(db, { provider: payment.provider, notificationProvider, event: reportedEvent(row, payment, `${row.provider_event_id}:after-payment`) });
    await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE alert_type = $2 AND entity_type = 'payment' AND entity_id = $3 AND status = 'open'",
      [new Date().toISOString(), BEFORE_PAYMENT_ALERT, `${payment.id}:${row.provider_event_id}`]);
  }
  return rows.length > 0;
}

const HELD_ALERT = "payment_adjustment_held";
const HELD_NOTE = "Payment was charged twice and this may be about the second charge; not applied. Staff must choose.";
const LEFT_NOTE = "Staff chose: not about the order's own charge. The order and the seller's payout do not change.";
const NOTHING_NOTE = "Recorded only; nothing to change.";
const NOT_ON_ORDER = [HELD_NOTE, LEFT_NOTE, NOTHING_NOTE, BEFORE_PAYMENT_NOTE];
const COUNTED = ":counted-by-staff";
const NOTHING_TAKEN = ":nothing-taken";
const NOTHING_TAKEN_NOTE = "Staff chose: the provider took nothing more. Nothing was counted.";
const CHOICES = { count: "Count it against the order", leave: "Leave the order as it is", close: "The provider took nothing more" };
/** The button instead of "count" for a refund of more than what is left. */
export const COUNT_REST = "The buyer got it: count what is left";

/** What Neo knows of a case before this event: the losses it counted, and if the case ended, opened, and is open now. */
async function caseSoFar(db: AppDatabase, paymentId: string, event: PaymentAdjustmentWebhookEvent) {
  const seen = await db.query<{ provider_status: string; outcome: string; amount: number }>(
    "SELECT provider_status, outcome, amount FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_case_reference = $2 AND note <> $3", [paymentId, event.providerCaseReference, BEFORE_PAYMENT_NOTE]);
  return {
    lost: seen.filter((row) => row.provider_status === "lost" && row.outcome === "applied").map((row) => row.amount),
    hasEnded: seen.some((row) => ["won", "lost"].includes(row.provider_status)),
    hasOpened: seen.some((row) => row.provider_status === "opened"),
    isOpen: await isCaseReserved(db, paymentId, event.providerCaseReference),
  };
}

/** What the provider reported about this chargeback or refund since staff last answered, and Neo has not counted yet. Oldest first. */
async function reportedSinceAnswer(db: AppDatabase, paymentId: string, caseReference: string, type: PaymentAdjustmentWebhookEvent["adjustmentType"] = "chargeback") {
  const rows = await db.query<ReportedAdjustmentRow & { note: string }>(
    "SELECT * FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_case_reference = $2 AND adjustment_type = $4 AND note <> $3 ORDER BY created_at, id", [paymentId, caseReference, BEFORE_PAYMENT_NOTE, type]);
  const answer = rows.map((row) => row.note === LEFT_NOTE || [COUNTED, NOTHING_TAKEN].some((suffix) => row.provider_event_id.endsWith(suffix))).lastIndexOf(true);
  // Every case opens before it ends, so a first "opened" after a result came late and opens nothing.
  const firstOpened = rows.findIndex((row) => row.provider_status === "opened");
  const isLate = rows.slice(0, Math.max(0, firstOpened)).some((row) => ["won", "lost"].includes(row.provider_status));
  return rows.filter((row, index) => index > answer && [HELD_NOTE, NOTHING_NOTE].includes(row.note) && !(isLate && index === firstOpened));
}

/**
 * What a question is about, and what counts if staff say that it is about the order. The question can be older than the result, and
 * then the result is what counts. The chargeback can also have ended and opened again since, so everything from its first loss counts.
 */
async function reportedInQuestion(db: AppDatabase, payment: PaymentRecord, alert: AlertRow) {
  const asked = await db.queryOne<ReportedAdjustmentRow & { note: string }>("SELECT * FROM payment_adjustment_evidence WHERE payment_id = $1 AND payment_id || ':' || provider_event_id = $2", [payment.id, alert.entity_id]);
  if (!asked) return undefined;
  const reported = await reportedSinceAnswer(db, payment.id, asked.provider_case_reference, asked.adjustment_type);
  const held = reported.filter((row) => row.note === HELD_NOTE && ["succeeded", "lost"].includes(row.provider_status)).at(-1) ?? asked;
  const index = reported.findIndex((row) => row.provider_status === "lost"), firstLoss = reported[index];
  if (!firstLoss) return { held, rows: [held], result: held.provider_status === "succeeded" ? held : undefined, isRepeated: false };
  // After a loss that Neo counted before, the same amount is a new loss only if the case opened again before it.
  const isReopened = payment.status === "partially_refunded" && reported[index - 1]?.provider_status === "opened";
  const { lost, isOpen } = await caseSoFar(db, payment.id, reportedEvent(firstLoss, payment, firstLoss.provider_event_id));
  return { held, rows: reported.slice(isReopened ? index - 1 : index), result: firstLoss,
    isRepeated: payment.status === "partially_refunded" && !isReopened && !isOpen && lost.includes(firstLoss.amount) };
}

/** Which charge staff chose last for this refund or chargeback. Later events about the same one follow it. "Nothing more was taken" says nothing about the charge, so Neo asks again. */
async function staffDecision(db: AppDatabase, paymentId: string, caseReference: string): Promise<"count" | "leave" | undefined> {
  const row = await db.queryOne<{ note: string; provider_event_id: string }>(
    "SELECT note, provider_event_id FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_case_reference = $2 AND (note = $3 OR provider_event_id LIKE '%' || $4 OR provider_event_id LIKE '%' || $5) ORDER BY created_at DESC LIMIT 1",
    [paymentId, caseReference, LEFT_NOTE, COUNTED, NOTHING_TAKEN]);
  return !row || row.provider_event_id.endsWith(NOTHING_TAKEN) ? undefined : row.note === LEFT_NOTE ? "leave" : "count";
}

/** The chargeback opened before Neo knew of the second charge, so the order is already disputed and its payout is on hold. */
async function openedOnOrder(db: AppDatabase, paymentId: string, caseReference?: string) {
  return await db.query<{ provider_event_id: string; provider_case_reference: string; amount: number }>(
    `SELECT opened.provider_event_id, opened.provider_case_reference, opened.amount FROM payment_adjustment_evidence opened
     WHERE opened.payment_id = $1 AND opened.provider_status = 'opened' AND opened.outcome = 'observed' AND opened.note <> ALL($2::text[])
       AND ($3::text IS NULL OR opened.provider_case_reference = $3)
       AND NOT EXISTS (SELECT 1 FROM payment_adjustment_evidence ended WHERE ended.payment_id = $1 AND ended.provider_case_reference = opened.provider_case_reference
         AND ended.created_at > opened.created_at AND ((ended.outcome = 'applied' AND ended.provider_status IN ('won', 'lost')) OR ended.note = $4))`,
    [paymentId, NOT_ON_ORDER, caseReference ?? null, LEFT_NOTE]);
}

const questionsAbout = (db: AppDatabase, paymentId: string, caseReference: string, type = HELD_ALERT) => db.query<{ id: string; status: string }>(
  `SELECT id, status FROM financial_operations_alerts WHERE alert_type = $1 AND entity_type = 'payment'
   AND entity_id IN (SELECT payment_id || ':' || provider_event_id FROM payment_adjustment_evidence WHERE payment_id = $2 AND provider_case_reference = $3)`, [type, paymentId, caseReference]);

/**
 * A refund or chargeback that may be about the second charge does not touch the order, and a person must choose. Each one
 * has a single open question, and later events follow the answer unless the provider names the other charge.
 * Returns nothing when the normal steps apply.
 */
async function keepApart(db: AppDatabase, input: Parameters<typeof insertEvidence>[1], payment: PaymentRecord, order: OrderRecord, own: OwnRefund | undefined) {
  const { event } = input;
  const named = event.providerTransactionId, isNamedOwn = Boolean(named) && named === payment.providerTransactionId;
  const decision = await staffDecision(db, payment.id, event.providerCaseReference);
  if (decision ? decision === "count" && (!named || isNamedOwn) : !await mayBeSecondCharge(db, payment, named)) return undefined;
  const onHold = (await openedOnOrder(db, payment.id, event.providerCaseReference)).length > 0;
  // A win is about the case since it opened last, so a loss that staff have not answered yet stays a question.
  const isAnswered = !(await reportedSinceAnswer(db, payment.id, event.providerCaseReference)).some((row) => row.provider_status === "lost");
  if (event.status === "won" && onHold && isAnswered) return undefined;
  const questions = await questionsAbout(db, payment.id, event.providerCaseReference);
  const isContradicted = decision === "count" || (decision === "leave" && isNamedOwn);
  const isQuestion = (!decision || isContradicted) && (["succeeded", "lost"].includes(event.status)
    || ((event.status === "opened" || (event.status === "failed" && own?.attempt.status === "reconciling") || (event.status === "pending" && own && isEndedByStaff(own.attempt))) && (isContradicted || !questions.some((question) => question.status === "open"))));
  await insertEvidence(db, input, payment.id, undefined, zeroOwners(), isQuestion ? "conflict" : "observed", isQuestion ? HELD_NOTE : decision === "leave" ? LEFT_NOTE : NOTHING_NOTE);
  // A changed question is a new one, so an answer from a page that still shows the old one is refused.
  if (isQuestion || (event.status === "won" && isAnswered)) await closeQuestions(db, payment.id, event.providerCaseReference);
  // An open question stops the payout, as in payoutWaitReason.
  const isExtra = await isExtraPayment(db, payment.id);
  if (isQuestion && !isExtra) await freezeOrderPayouts(db, order.id, { actorType: "provider", actorId: input.provider }, "Staff must say which charge a refund or chargeback is about.", new Date().toISOString());
  // Another chargeback can have ended while this question kept the order disputed.
  if (event.status === "won" && isAnswered && !isExtra) await restoreOrderAfterChargeback(db, payment.id, { actorType: "provider", actorId: input.provider });
  if (!isQuestion) return { outcome: "observed" as const, payment, order };
  const what = event.status === "opened" ? `opened a ${event.adjustmentType}` : ["failed", "pending"].includes(event.status) ? `reported a ${event.status} ${event.adjustmentType}` : `reported a ${event.status === "lost" ? "lost " : ""}${event.adjustmentType}`;
  const sent = event.adjustmentType === "refund" && own && own.attempt.status !== "queued" ? own : undefined;
  const same = sent ? undefined : await sameAmountText(db, payment, event);
  const message = `The provider ${what} of ${amountText(event)} on payment ${payment.id} for order ${order.orderNumber}. This payment was charged twice, and ${!named ? "the provider did not say which charge it is about"
    : isNamedOwn ? `the provider named the order's own transaction ${named}` : `the provider named transaction ${named}, not the order's own transaction ${payment.providerTransactionId}`}.${
    decision ? ` Staff chose "${CHOICES[decision]}" for it before.` : ""} ${onHold ? "The order is disputed and the seller's payout is on hold until you choose."
      : isExtra ? "Neo did not change the order or the seller's payout." : "Neo did not change the order. The seller's payout waits until you choose, unless it was already sent."}${
    !sent ? "" : isEndedByStaff(sent.attempt) ? ` Neo also asked for its own refund of ${amountText(sent.attempt)} on this payment before, and staff recorded that the provider has no such refund. If this is that refund, choose "${CHOICES.count}", or "${COUNT_REST}" if the page shows that instead.`
      : ` Neo also sent its own refund of ${amountText(sent.attempt)} on this payment and ${sent.isCounted ? "already counted it" : 'waits for the answer. Poll it first, under "Adjustment attempts"'}. If this is the same refund, choose "${CHOICES.close}".`}${same ? ` ${same}` : ""}`;
  await alertStaff(db, { type: HELD_ALERT, entityId: `${payment.id}:${event.eventId}`, order, payment, now: new Date().toISOString(), message });
  return { outcome: "conflict" as const, payment, order };
}

/** Staff can say at once which charge an open chargeback is about, instead of leaving the order disputed until it ends. */
export async function askAboutOpenChargebacks(db: AppDatabase, { order, payment }: { order: OrderRecord; payment: PaymentRecord }): Promise<void> {
  if (await isExtraPayment(db, payment.id)) return;
  for (const opened of await openedOnOrder(db, payment.id)) {
    if ((await questionsAbout(db, payment.id, opened.provider_case_reference)).length) continue;
    await alertStaff(db, { type: HELD_ALERT, entityId: `${payment.id}:${opened.provider_event_id}`, order, payment, now: new Date().toISOString(),
      message: `A chargeback of ${amountText({ amount: opened.amount, currency: payment.currency })} was already open on payment ${payment.id} for order ${order.orderNumber} when the provider reported a second charge. The order is disputed and the seller's payout is on hold.` });
  }
}

async function closeQuestions(db: AppDatabase, paymentId: string, caseReference: string): Promise<void> {
  const open = (await questionsAbout(db, paymentId, caseReference)).filter((question) => question.status === "open").map((question) => question.id);
  if (open.length) await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE id = ANY($2::text[])", [new Date().toISOString(), open]);
}

export type ChargedTwiceDecision = "count" | "leave" | "close";

/**
 * Staff finish an alert about a link that was charged twice, or about an amount that Neo could not count. "close" ends the charged-twice
 * alert itself, and says of the others that the provider took nothing more. `left` is what their page said is left of the payment. Nothing here moves money at the provider.
 */
export async function decideChargedTwice(db: AppDatabase, input: { actor: AuditActor; alertId: string; decision: ChargedTwiceDecision; note: string; left?: number; notificationProvider?: string }): Promise<void> {
  await assertFinanceAdmin(db, input.actor);
  const note = required(input.note, "Decision note");
  const alert = await db.queryOne<AlertRow>("SELECT id, alert_type, entity_id, details_json FROM financial_operations_alerts WHERE id = $1 AND entity_type = 'payment' AND status = 'open'", [input.alertId]);
  if (!alert) throw new Error("This alert is already closed.");
  const paymentId = alert.entity_id.split(":")[0]!;
  const isConflict = alert.alert_type === CONFLICT_ALERT && input.decision !== "leave";
  const audit = async (session: AppDatabase) => await insertAuditLogAsync(session, { actor: input.actor, action: !isConflict ? "payment.charged_twice_decided" : input.decision === "count" ? "payment.adjustment_conflict_counted" : "payment.adjustment_conflict_closed", entityType: "payment", entityId: paymentId,
    before: null, after: { alertId: input.alertId, alertType: alert.alert_type, decision: input.decision, note, left: input.left } });
  if (input.decision === "close" && alert.alert_type === CHARGED_TWICE_ALERT) {
    await db.transaction(async (transaction) => {
      const closed = await transaction.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE id = $2 AND status = 'open'", [new Date().toISOString(), input.alertId]);
      if (Number(closed.changes) === 1) await audit(transaction);
    });
    return;
  }
  if (alert.alert_type !== HELD_ALERT && !isConflict) throw new Error("This alert cannot be decided here.");
  const { orderId } = await getPayment(db, paymentId);
  await withOrderPayoutLocks(db, paymentId, orderId, async () => await db.transaction(async (transaction) => {
    const payment = await lockPaymentWithOrder(transaction, { id: paymentId }) ?? await getPayment(transaction, paymentId);
    // Locked, so that a search that goes on now cannot give its sign between the check and the end of this.
    if (!await transaction.queryOne("SELECT id FROM financial_operations_alerts WHERE id = $1 AND status = 'open' FOR UPDATE", [input.alertId])) throw new Error("This alert is already closed.");
    const { waitsFor, isOwnRefund } = await ownRefundFirst(transaction, alert);
    if (waitsFor) throw new Error(`${waitsFor} Nothing was changed.`);
    if (isOwnRefund && input.decision === "close" && (await alertFacts(transaction, alert))?.left) throw new Error("The provider names Neo's own refund here, and that refund has no other result yet. If the buyer got this amount, count it. If not, poll the refund first. Nothing was changed.");
    if (isConflict) {
      await closeConflict(transaction, alert, payment, input);
      return await audit(transaction);
    }
    const question = await reportedInQuestion(transaction, payment, alert);
    if (!question) throw new Error("This alert cannot be decided here.");
    const { held, rows, result } = question;
    const facts = await alertFacts(transaction, alert);
    refuseOldAmounts(facts, input);
    const event = reportedEvent(held, payment, held.provider_event_id);
    await closeQuestions(transaction, payment.id, event.providerCaseReference);
    if (input.decision === "close") {
      await endWithNothingTaken(transaction, payment, event, input, true);
      // This question can be all that still kept the order disputed.
      if (!await isExtraPayment(transaction, payment.id)) await restoreOrderAfterChargeback(transaction, payment.id, input.actor);
    } else if (input.decision === "leave") {
      await insertEvidence(transaction, { provider: payment.provider, event: { ...event, eventId: `${event.eventId}:left-by-staff` }, actor: input.actor }, payment.id, undefined, zeroOwners(), "observed", LEFT_NOTE);
      await releaseSettlementReserve(transaction, { paymentId: payment.id, providerCaseReference: event.providerCaseReference, occurredAt: new Date().toISOString() });
      if (!await isExtraPayment(transaction, payment.id)) await restoreOrderAfterChargeback(transaction, payment.id, input.actor);
    } else {
      if (held.provider_status === "failed") throw new Error("This refund failed, so there is nothing to count. Poll Neo's own refund if one is waiting.");
      // The seller was already told about a chargeback that changed the order when it opened.
      for (const row of rows) {
        // All that is left was taken, as in closeConflict. Any other part that does not fit gets its own alert, which holds the payout.
        const isRestTaken = Boolean(facts?.isTooMuch && facts.left) && row.provider_event_id === result?.provider_event_id;
        await processPaymentAdjustmentEvent(transaction, { provider: payment.provider, event: { ...reportedEvent(row, payment, `${row.provider_event_id}${COUNTED}`), ...(isRestTaken && { amount: facts!.left }) }, isStaffResult: isRestTaken,
          actor: input.actor, countedByStaff: true, reportedEventId: row.provider_event_id, notificationProvider: [HELD_NOTE, NOTHING_NOTE].includes(row.note) ? input.notificationProvider : undefined });
      }
    }
    await audit(transaction);
  }));
}

const CHARGEBACK_ORDER_STATUSES = ["paid", "delivered", "completed", "refund_requested"];

async function markOrderDisputed(db: AppDatabase, order: OrderRecord, actor: AuditActor, providerCaseReference: string) {
  if (order.status === "disputed") return;
  if (!CHARGEBACK_ORDER_STATUSES.includes(order.status)) throw new Error(`Order in ${order.status} cannot enter provider dispute state.`);
  await db.execute("UPDATE orders SET status = 'disputed', updated_at = $1 WHERE id = $2", [new Date().toISOString(), order.id]);
  await insertAuditLogAsync(db, { actor, action: "order.provider_chargeback_opened", entityType: "order", entityId: order.id, before: order, after: { order: await getOrder(db, order.id), providerCaseReference } });
}

/** The reserve of a loss that Neo could not count stays while a part of the payment is left. When all of it went back another way, that reserve holds nothing any more. */
async function releaseUncountedReserves(db: AppDatabase, paymentId: string, occurredAt: string): Promise<void> {
  const ended = await db.query<{ reference: string }>(
    `SELECT DISTINCT lost.provider_case_reference AS reference FROM payment_adjustment_evidence lost WHERE lost.payment_id = $1 AND lost.provider_status = 'lost' AND lost.outcome = 'conflict'
       AND NOT EXISTS (SELECT 1 FROM payment_adjustment_evidence later WHERE later.payment_id = $1 AND later.provider_case_reference = lost.provider_case_reference
         AND later.provider_status = 'opened' AND later.created_at > lost.created_at)`, [paymentId]);
  for (const { reference } of ended) await releaseSettlementReserve(db, { paymentId, providerCaseReference: reference, occurredAt });
}

/**
 * Returns a disputed order to the status it had before the chargeback, once every chargeback has ended and part of the payment
 * is left. This pays nothing out. The payout's normal eligibility checks read the order again. Call it under the payment lock.
 */
export async function restoreOrderAfterChargeback(db: AppDatabase, paymentId: string, actor: AuditActor): Promise<boolean> {
  const status = await orderStatusBeforeChargeback(db, paymentId);
  if (!status) return false;
  const payment = await getPayment(db, paymentId);
  const order = await getOrder(db, payment.orderId);
  if (payment.status === "partially_refunded") await returnUnusedReserves(db, paymentId, new Date().toISOString());
  await db.execute("UPDATE orders SET status = $1, updated_at = $2 WHERE id = $3 AND status = 'disputed'", [status, new Date().toISOString(), order.id]);
  await insertAuditLogAsync(db, { actor, action: payment.status === "confirmed" ? "order.provider_chargeback_won" : "order.provider_chargeback_partly_lost", entityType: "order", entityId: order.id, before: order, after: { order: await getOrder(db, order.id) } });
  return true;
}

/** The status to return to, or nothing while anything else still holds the order: a refund, an open chargeback, a question to staff, a return case or a later change. */
export async function orderStatusBeforeChargeback(db: AppDatabase, paymentId: string): Promise<string | undefined> {
  const payment = await getPayment(db, paymentId);
  const order = await getOrder(db, payment.orderId);
  if (order.status !== "disputed" || !await chargebackLosses(db, payment) || await latestReturnCaseForOrder(db, order.id)) return undefined;
  const cases = await db.queryOne<{ ended: number; open: number; refunds: number }>(
    `SELECT
       (SELECT COUNT(*) FROM payment_adjustment_evidence WHERE payment_id = $1 AND ((provider_status IN ('won', 'lost') AND outcome = 'applied') OR note = $2)) AS ended,
       (SELECT COUNT(*) FROM settlement_reserve_lots WHERE payment_id = $1 AND status = 'active') AS open,
       (SELECT COUNT(*) FROM payment_adjustment_attempts WHERE payment_id = $1 AND status IN ('queued', 'processing', 'reconciling')) AS refunds`,
    [paymentId, LEFT_NOTE],
  );
  if (!cases || Number(cases.ended) === 0 || Number(cases.open) > 0 || Number(cases.refunds) > 0) return undefined;
  // Only the chargeback's own change is undone. If the order changed again for another reason, it stays disputed.
  const lastChange = await db.queryOne<{ action: string; before_snapshot: string | null }>(
    `SELECT action, before_snapshot FROM audit_logs WHERE entity_type = 'order' AND entity_id = $1
       AND action IN ('order.provider_chargeback_opened', 'order.provider_chargeback_won', 'order.status_changed', 'order.refund_requested_by_buyer')
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [order.id],
  );
  if (lastChange?.action !== "order.provider_chargeback_opened" || !lastChange.before_snapshot) return undefined;
  const { status } = JSON.parse(lastChange.before_snapshot) as { status?: string };
  return status && CHARGEBACK_ORDER_STATUSES.includes(status) ? status : undefined;
}

/** Call inside a transaction that holds the payment and payout locks, so attempt, command and payout change together. */
async function freezeOrderPayouts(db: AppDatabase, orderId: string, actor: AuditActor, reason: string, now: string) {
  await db.execute("UPDATE payouts SET status = 'held', amount = 0, reason = $1, updated_at = $2 WHERE order_id = $3 AND status IN ('pending', 'eligible', 'held', 'dispute_held')", [reason, now, orderId]);
  await cancelQueuedPayoutTransfers(db, { orderId, actor, reason, now });
}

/** From here on the refund counts as sent. Without this mark it is not sent at all. */
async function moveAttemptToProcessing(db: AppDatabase, id: string, now: string) {
  const { changes } = await db.execute("UPDATE payment_adjustment_attempts SET status = 'processing', started_at = $1, failure_reason = NULL, updated_at = $1 WHERE id = $2 AND status = 'queued'", [now, id]);
  if (Number(changes) !== 1) throw new Error("This refund changed just before it was sent");
}

async function markAttemptReconciling(db: AppDatabase, id: string, reason: string, providerReference?: string) {
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'reconciling', provider_reference = COALESCE($1, provider_reference), provider_case_reference = COALESCE($1, provider_case_reference), failure_reason = $2, updated_at = $3 WHERE id = $4 AND status IN ('queued', 'processing', 'reconciling')", [providerReference ?? null, reason, new Date().toISOString(), id]);
}

async function failAttempt(db: AppDatabase, id: string, reason: string) {
  const now = new Date().toISOString();
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'failed', failure_reason = $1, completed_at = $2, updated_at = $3 WHERE id = $4 AND status IN ('queued', 'processing', 'reconciling')", [reason, now, now, id]);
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
  input: { order: OrderRecord; payment: PaymentRecord; event: PaymentAdjustmentWebhookEvent; isFullyRefunded: boolean; isExtra: boolean; isRestored: boolean; sellerOwes: boolean; provider: string },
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
  const sellerBody = `A ${amount} ${input.event.adjustmentType} was confirmed for order ${input.order.orderNumber}; the payment is ${full ? "now fully refunded" : "partially refunded"}. ${input.isRestored ? "The order is no longer disputed. " : ""}${input.isRestored && !input.sellerOwes
    ? "What is left of your payout goes through the normal checks." : "The affected payout value is held or reversed; check your payout ledger for any recovery balance."}`;
  // The seller was never credited for an extra payment, so there is nothing to tell them.
  const notices = input.isExtra ? [[buyer.phoneNumber, buyerBody]] as const : [[buyer.phoneNumber, buyerBody], [owner.phoneNumber, sellerBody]] as const;
  for (const [recipient, body] of notices) {
    if (isErasedPhone(recipient)) continue;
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
  if (isErasedPhone(owner.phoneNumber)) return;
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
function fitsOwners(owners: SettlementAdjustmentOwners, remaining: SettlementAdjustmentOwners): boolean {
  return (Object.keys(owners) as Array<keyof SettlementAdjustmentOwners>).every((owner) => owners[owner] <= remaining[owner]);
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
