import { withExecutionTrace } from "../shared/request-correlation";
import { randomUUID } from "node:crypto";

import { insertAuditLogAsync, type AuditActor } from "../shared/audit";
import { getMerchant, getUser } from "./commerce";
import { latestReturnCaseForOrder } from "./disputes";
import type { AppDatabase } from "../shared/db";
import { AmbiguousProviderError, DeferredCommandError, enqueueOutboxCommand, getOutboxCommand, type InboxEvent, type OutboxCommand } from "../shared/durable-queue";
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
  lockPaymentWithOrder,
  NO_REFUND_REFERENCE,
  type PaymentAdjustmentWebhookEvent,
  type PaymentProvider,
  type PaymentRecord,
  type PaymentRefundResult,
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
async function refundWaitsFor(db: AppDatabase, paymentId: string): Promise<string | undefined> {
  if ((await openedOnOrder(db, paymentId)).length) return "Waiting: a chargeback on this payment is open. Neo sends the refund when the chargeback has ended, if the money is still there.";
  const unsure = await whyMoneyIsUnsure(db, paymentId);
  return unsure && `Waiting: first ${unsure === "question" ? "answer the open question about this payment" : 'check the amount on this payment that Neo could not count, and close its alert "payment_adjustment_conflict"'} under Open operations alerts. Neo sends the refund after that, if the money is still there.`;
}

const REFUND_WAIT_MS = 15 * 60_000;
/** How long Neo tries again when it could not send a refund, before it ends as failed and staff can repeat it. */
const REFUND_RETRY_MS = 2 * 60 * 60_000;
/** How long Neo looks for a refund at the provider when the answer never arrived. After that only the provider's event or staff can end it. */
const REFUND_SEARCH_MS = 24 * 60 * 60_000;

/** Ends a refund that was never sent. It gives back what it held, so the order and the payout go on. */
async function stopRefund(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord } & RefundProblem): Promise<never> {
  const { attempt, order, reason } = input;
  await withOrderPayoutLocks(db, attempt.paymentId, order.id, async () => await db.transaction(async (transaction) => {
    await lockPaymentWithOrder(transaction, { id: attempt.paymentId });
    await failAttempt(transaction, attempt.id, reason);
    await giveBackAfterRefund(transaction, attempt, { actorType: "system", actorId: "refund-worker" }, new Date().toISOString());
    await createOperationsAlert(transaction, { type: input.alert?.type ?? "refund_not_sent", entityType: "payment_adjustment_attempt", entityId: attempt.id, severity: "critical",
      message: `Neo did not send the refund of ${amountText(attempt)} on payment ${attempt.paymentId} for order ${order.orderNumber}: ${reason.replace(/[.\s]+$/, "")}. ${input.advice
        ?? "Nothing went back to the buyer. If the buyer should still get money back, queue a new refund."}`,
      details: input.alert?.details ?? { requested: attempt.amount, currency: attempt.currency } });
  }));
  throw new Error(reason);
}

/** Nothing reached the provider, so this refund can be sent later. */
async function sendRefundLater(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord; command: OutboxCommand; error: unknown }): Promise<never> {
  const { attempt, order, command } = input;
  const cause = (input.error instanceof Error ? input.error.message : String(input.error)).replace(/[.\s]+$/, "");
  const since = (command.response as { retryingSince?: string } | undefined)?.retryingSince ?? new Date().toISOString();
  if (Date.now() - Date.parse(since) >= REFUND_RETRY_MS) return await stopRefund(db, { attempt, order, reason: `${cause}. Neo tried again for two hours` });
  const reason = `Not sent yet: ${cause}. Neo tries again every 15 minutes.`;
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'queued', started_at = NULL, failure_reason = $1, updated_at = $2 WHERE id = $3 AND status IN ('queued', 'processing')", [reason, new Date().toISOString(), attempt.id]);
  throw new DeferredCommandError(new Date(Date.now() + REFUND_WAIT_MS).toISOString(), reason, { retryingSince: since });
}

const REFUND_UNKNOWN_ALERT = "refund_outcome_unknown";

/**
 * The provider may have made this refund, and asking again could pay the buyer twice. So Neo never asks again: it keeps the
 * hold, tells staff once, and only looks for the refund at a provider that can be searched.
 */
async function waitForRefundOutcome(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord; provider: PaymentProvider; reason: string; providerReference?: string }): Promise<never> {
  const { attempt, order, providerReference } = input;
  const reason = input.reason.replace(/[.\s]+$/, "");
  const startedAt = attempt.startedAt ?? new Date().toISOString();
  const canSearch = !providerReference && input.provider.findRefund !== undefined;
  // A later search changes nothing here, so the check for refunds without a result still sees how long this one waits.
  if (attempt.status !== "reconciling") await db.transaction(async (transaction) => {
    await markAttemptReconciling(transaction, attempt.id, reason, providerReference);
    await createOperationsAlert(transaction, { type: REFUND_UNKNOWN_ALERT, entityType: "payment_adjustment_attempt", entityId: attempt.id, severity: "critical",
      message: `Neo asked the provider for the refund of ${amountText(attempt)} on payment ${attempt.paymentId} for order ${order.orderNumber}, and does not know if it was made: ${reason}. Neo does not ask again, because the buyer could get the money twice. ${canSearch
        ? "Neo looks for it at the provider for one day. " : ""}Check there if this refund exists${providerReference ? ` (${providerReference})` : `. Its note is ${attempt.idempotencyKey}`}. The seller's payout stays on hold until the result is known.`,
      details: { requested: attempt.amount, currency: attempt.currency, idempotencyKey: attempt.idempotencyKey, providerReference } });
  });
  if (canSearch && Date.now() - Date.parse(startedAt) < REFUND_SEARCH_MS) throw new DeferredCommandError(new Date(Date.now() + REFUND_WAIT_MS).toISOString(), reason);
  throw new AmbiguousProviderError(reason, providerReference);
}

/** Looks for a refund whose answer never arrived, and takes over the provider's reference and result. */
async function findSentRefund(db: AppDatabase, attempt: PaymentAdjustmentAttempt, payment: PaymentRecord, provider: PaymentProvider): Promise<PaymentRefundStatusResult | undefined> {
  // A search that fails says nothing. The next one can still find it.
  const found = await provider.findRefund?.({ idempotencyKey: attempt.idempotencyKey, amount: attempt.amount, currency: attempt.currency, startedAt: attempt.startedAt ?? attempt.createdAt }).catch(() => undefined);
  if (!found) return undefined;
  await db.transaction(async (transaction) => {
    await markAttemptReconciling(transaction, attempt.id, "Neo found this refund at the provider and waits for its result.", found.providerReference);
    await closeUnknownRefund(transaction, attempt.id);
  });
  await recordFoundResult(db, { attempt, payment, found });
  return found;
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
const REFUND_AFTER_ALL_ALERT = "refund_made_after_all";
/** A refund can show up late at the provider, so staff may not say before this time after the call that it is not there. */
const REFUND_ABSENT_MS = 24 * 60 * 60_000;

/**
 * Flutterwave says to match a refund to its payment by the payment's `flw_ref`, which Neo does not compare yet, and not by the refund's
 * `tx_id`. So Neo cannot check a reference there, and taking one unchecked could count the refund of another payment.
 */
const noReferenceReason = (attempt: PaymentAdjustmentAttempt) => attempt.provider !== "flutterwave" ? undefined
  : "\"The refund is at the provider\" cannot be used for Flutterwave yet, whatever reference you have: Neo cannot tell from Flutterwave's answer which payment a refund belongs to, and could count the wrong one";

/** Neo asked the provider for this refund and does not know if it was made. While a worker still asks, the payment lock is taken. */
const isMaybeSent = (attempt: PaymentAdjustmentAttempt) => attempt.adjustmentType === "refund" && ["processing", "reconciling"].includes(attempt.status) && !attempt.providerReference;
const absentFrom = (attempt: PaymentAdjustmentAttempt) => new Date(Date.parse(attempt.startedAt ?? attempt.createdAt) + REFUND_ABSENT_MS).toISOString();

/** The refunds that staff can settle now, oldest first. One whose call can still be running is left out. */
async function maybeSentRefunds(db: AppDatabase): Promise<MaybeSentRefund[]> {
  const rows = await db.query<AttemptRow>(
    `SELECT * FROM payment_adjustment_attempts WHERE adjustment_type = 'refund' AND provider_reference IS NULL
       AND (status = 'reconciling' OR (status = 'processing' AND updated_at < $1)) ORDER BY created_at, id`, [new Date(Date.now() - 60_000).toISOString()]);
  return await Promise.all(rows.map(mapAttempt).map(async (attempt) => ({ attempt, isExtra: await isExtraPayment(db, attempt.paymentId), absentFrom: absentFrom(attempt), noReference: noReferenceReason(attempt) })));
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
  const check = async (on: AppDatabase, answer?: PaymentRefundStatusResult) => reference ? await assertReferenceIsFree(on, asked, reference, answer) : await assertCanBeAbsent(on, asked);
  await check(db);
  // The provider can take minutes to answer, so no lock is held here. The worker and events go on meanwhile.
  const found = reference ? await refundByReference(db, { attempt: asked, provider, reference }) : await assertNotAtProvider(asked, provider);
  // Under the locks that the worker and events take as well, everything is read again. Any change since then makes the answer old.
  await withOrderPayoutLocks(db, asked.paymentId, asked.orderId, async () => await db.transaction(async (transaction) => {
    const payment = await lockPaymentWithOrder(transaction, { id: asked.paymentId }) ?? await getPayment(transaction, asked.paymentId);
    const attempt = await waitingRefund(transaction, asked.id);
    if (JSON.stringify(attempt) !== JSON.stringify(asked)) throw new Error("This refund changed while Neo asked the provider. Nothing was changed. Load the page again and look at it first.");
    await check(transaction, found);
    await closeUnknownRefund(transaction, attempt.id);
    if (found) {
      // Two refunds cannot hold one reference, so one that staff ended gives it back.
      await transaction.execute("UPDATE payment_adjustment_attempts SET provider_reference = NULL, provider_case_reference = NULL WHERE payment_id = $1 AND id <> $2 AND status = 'failed' AND failure_reason = $3 AND $4 IN (provider_reference, provider_case_reference)",
        [attempt.paymentId, attempt.id, NOT_AT_PROVIDER, found.providerReference]);
      await markAttemptReconciling(transaction, attempt.id, "Staff found this refund at the provider. Neo waits for its result.", found.providerReference);
      await recordFoundResult(transaction, { attempt, payment, found, actor });
    } else {
      const now = new Date().toISOString();
      await failAttempt(transaction, attempt.id, NOT_AT_PROVIDER);
      await giveBackAfterRefund(transaction, attempt, actor, now);
      // Nothing is left to look for. A worker that has the command already sees that the refund ended.
      await transaction.execute("UPDATE outbox_commands SET status = 'cancelled', updated_at = $1 WHERE id = $2 AND status NOT IN ('completed', 'cancelled', 'processing')", [now, attempt.outboxCommandId ?? null]);
    }
    await insertAuditLogAsync(transaction, { actor, action: found ? "payment.refund_found_by_staff" : "payment.refund_not_at_provider", entityType: "payment_adjustment_attempt", entityId: attempt.id,
      before: { attempt }, after: { attempt: await getPaymentAdjustmentAttempt(transaction, attempt.id), note, ...(found && { reference: found.providerReference, providerStatus: found.status }) } });
  }));
}

const refuseReference = (reference: string, reason: string): never => { throw new Error(`Neo did not take the reference ${reference}: ${reason}. Nothing was changed.`); };

/**
 * Refuses a reference that Neo has for another refund. An event that did not say which refund it was about can have left it at no
 * refund, or at one that staff ended. Then it is taken only if the provider's answer has the note of this refund.
 */
async function assertReferenceIsFree(db: AppDatabase, attempt: PaymentAdjustmentAttempt, reference: string, found?: PaymentRefundStatusResult): Promise<void> {
  const others = await db.query<{ is_loose: boolean }>(
    `WITH ended AS (SELECT id FROM payment_adjustment_attempts WHERE payment_id = $4 AND status = 'failed' AND failure_reason = $5)
     SELECT id IN (SELECT id FROM ended) AS is_loose FROM payment_adjustment_attempts WHERE provider = $1 AND id <> $2 AND $3 IN (provider_reference, provider_case_reference)
     UNION ALL SELECT payment_id = $4 AND provider_status IN ('pending', 'failed') AND (payment_adjustment_attempt_id IS NULL OR payment_adjustment_attempt_id IN (SELECT id FROM ended))
     FROM payment_adjustment_evidence WHERE provider = $1 AND provider_case_reference = $3 AND adjustment_type <> 'chargeback' AND payment_adjustment_attempt_id IS DISTINCT FROM $2`,
    [attempt.provider, attempt.id, reference, attempt.paymentId, NOT_AT_PROVIDER]);
  if (others.some((other) => !other.is_loose)) refuseReference(reference, "Neo already has it for another refund");
  if (others.length && found && found.details?.note !== attempt.idempotencyKey) refuseReference(reference, "an event on this payment had it before, and the provider does not say that it is for this refund");
}

/** Asks the provider about the reference that staff typed, and refuses one that is not this refund. */
async function refundByReference(db: AppDatabase, { attempt, provider, reference }: { attempt: PaymentAdjustmentAttempt; provider: PaymentProvider; reference: string }): Promise<PaymentRefundStatusResult> {
  const refuse = (reason: string): never => refuseReference(reference, reason);
  // A provider that cannot be asked reports the result by its event, which must have the right amount as well.
  if (!provider.getRefundStatus) return { providerReference: reference, status: "pending", observedAt: new Date().toISOString(), rawPayload: {} };
  let found: PaymentRefundStatusResult;
  try { found = await provider.getRefundStatus({ providerReference: reference, idempotencyKey: attempt.idempotencyKey, timeoutMs: 10_000 }); }
  catch (error) { return refuse(`Neo could not check it with the provider now (${causeText(error)})`); }
  const { details } = found, payment = await getPayment(db, attempt.paymentId), amount = found.amount ?? details?.amount;
  if (found.status === "not_found") refuse("the provider does not know it");
  if (found.providerReference !== reference) refuse(`the provider answered with another refund (${found.providerReference})`);
  if (details?.note && details.note !== attempt.idempotencyKey) refuse("the refund there does not have the note of this one, so it is another refund");
  if (amount === undefined) refuse("the provider did not say its amount");
  if (amount !== attempt.amount) refuse(`the refund there is for ${amountText({ amount: amount!, currency: found.currency ?? attempt.currency })}, and this one is for ${amountText(attempt)}`);
  if (found.currency && found.currency !== attempt.currency) refuse(`the refund there is in ${found.currency}, and this one is in ${attempt.currency}`);
  const isThisPayment = details?.transactionId && payment.providerTransactionId ? details.transactionId === payment.providerTransactionId
    : details?.paymentReference ? details.paymentReference === payment.providerReference : undefined;
  if (isThisPayment === false) refuse("the refund there is for another payment");
  if (isThisPayment === undefined) refuse("the provider did not say which payment it is for");
  return found;
}

/** Refuses while anything that Neo knows still says that the provider can have this refund. */
async function assertCanBeAbsent(db: AppDatabase, attempt: PaymentAdjustmentAttempt): Promise<void> {
  const from = absentFrom(attempt);
  if (Date.now() < Date.parse(from)) throw new Error(`It is too early to say that the provider has no such refund, because it can still show up there. You can do this from ${from}. Nothing was changed.`);
  if (await db.queryOne("SELECT id FROM payment_adjustment_evidence WHERE payment_adjustment_attempt_id = $1 AND provider_status = 'pending' LIMIT 1", [attempt.id])) {
    throw new Error("The provider reported this refund as pending, so it has it. Look for its reference there and enter that instead. Nothing was changed.");
  }
}

/** The last search before staff end a refund. */
async function assertNotAtProvider(attempt: PaymentAdjustmentAttempt, provider: PaymentProvider): Promise<undefined> {
  let found: PaymentRefundStatusResult | undefined;
  try { found = await provider.findRefund?.({ idempotencyKey: attempt.idempotencyKey, amount: attempt.amount, currency: attempt.currency, startedAt: attempt.startedAt ?? attempt.createdAt }); }
  catch (error) { throw new Error(`Neo looked for this refund at the provider once more, and that search failed: ${causeText(error)}. Nothing was changed. Try again later.`); }
  if (found) throw new Error(`Neo looked once more, and the provider does have this refund: its reference is ${found.providerReference}. Nothing was changed. Say that the refund is at the provider and enter this reference.`);
  return undefined;
}

/** The provider names a refund that staff had ended because it was not there. A repeat may be on its way, so staff must look at once. */
async function alertRefundAfterAll(db: AppDatabase, input: { ended: PaymentAdjustmentAttempt; order: OrderRecord; event: PaymentAdjustmentWebhookEvent; isUnclear?: boolean }): Promise<void> {
  const { ended, order, event } = input;
  const repeats = await db.query<{ status: PaymentAdjustmentStatus; amount: number }>(
    "SELECT status, amount FROM payment_adjustment_attempts WHERE payment_id = $1 AND id <> $2 AND created_at >= $3 AND status IN ('queued', 'processing', 'reconciling', 'succeeded') ORDER BY created_at DESC", [ended.paymentId, ended.id, ended.completedAt ?? ended.createdAt]);
  const sent = repeats.find((repeat) => repeat.status !== "queued"), what = `refund of ${amountText(ended)} on payment ${ended.paymentId} for order ${order.orderNumber}`;
  const message = input.isUnclear
    ? `The provider reported a ${what} as succeeded, and did not say which one (${event.providerCaseReference}). Neo counted it once, as the refund that it sent last. Staff had recorded that the provider has no such refund as an earlier one of the same amount, and it can also be that one. Check with the provider that the buyer did not get both.`
    : `The provider has the ${what} after all (${event.providerCaseReference}), although staff had recorded that it does not. ${event.status === "succeeded" ? "It succeeded, and Neo counted it once." : "Its result is not known yet."} ${sent
      ? `Neo also asked for a refund of ${amountText({ amount: sent.amount, currency: ended.currency })} after that, so the buyer can get the money twice. Check both with the provider at once.`
      : repeats.length ? "The repeat that waits is not sent." : "Do not refund it again."}`;
  await createOperationsAlert(db, { type: REFUND_AFTER_ALL_ALERT, entityType: "payment_adjustment_attempt", entityId: `${ended.id}:${input.isUnclear ? event.eventId : event.status}`, severity: "critical", message,
    details: { provider: ended.provider, eventId: event.eventId, amount: event.amount, currency: event.currency } });
}

const causeText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/[.\s]+$/, "");

async function closeUnknownRefund(db: AppDatabase, attemptId: string): Promise<void> {
  await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE alert_type = $2 AND entity_type = 'payment_adjustment_attempt' AND entity_id = $3 AND status = 'open'",
    [new Date().toISOString(), REFUND_UNKNOWN_ALERT, attemptId]);
}

/** A refund that failed holds nothing any more. A chargeback that ended meanwhile could not return the order, so that happens now. */
async function giveBackAfterRefund(db: AppDatabase, attempt: PaymentAdjustmentAttempt, actor: AuditActor, occurredAt: string): Promise<void> {
  await releaseSettlementReserve(db, { paymentId: attempt.paymentId, providerCaseReference: `refund-attempt:${attempt.id}`, occurredAt });
  if (!await isExtraPayment(db, attempt.paymentId)) await restoreOrderAfterChargeback(db, attempt.paymentId, actor);
}

type RefundProblem = { reason: string; isWaiting?: boolean; advice?: string; alert?: { type: string; details: unknown } };

/** Why this refund is not sent now, read under the payment lock just before it would be. */
async function refundProblem(db: AppDatabase, input: { attempt: PaymentAdjustmentAttempt; order: OrderRecord; payment: PaymentRecord; provider: PaymentProvider; refundsEnabled: boolean }): Promise<RefundProblem | undefined> {
  const { attempt, order, payment } = input;
  if (!input.refundsEnabled) return { reason: "Payment refunds are disabled by the independent refund kill switch." };
  const misfit = await refundNoLongerFits(db, attempt, order, payment);
  if (misfit) return { reason: misfit };
  // Only one refund runs at a time, so an earlier one that was counted after this one was queued had failed before.
  // One that staff had ended is there after all as soon as the provider names it, also while its result is still open.
  const earlier = await db.queryOne<{ amount: number; is_pending: boolean; by_staff: boolean }>(
    `SELECT earlier.amount, counted.provider_status = 'pending' AS is_pending,
       EXISTS (SELECT 1 FROM financial_operations_alerts WHERE alert_type = $4 AND entity_id LIKE earlier.id || ':%') AS by_staff
     FROM payment_adjustment_attempts earlier JOIN payment_adjustment_evidence counted ON counted.payment_adjustment_attempt_id = earlier.id
     WHERE earlier.payment_id = $1 AND earlier.id <> $2 AND earlier.created_at <= $3 AND counted.created_at >= $3
       AND ((counted.provider_status = 'succeeded' AND counted.outcome = 'applied') OR (counted.provider_status = 'pending' AND earlier.failure_reason = $5))
     ORDER BY is_pending LIMIT 1`, [payment.id, attempt.id, attempt.createdAt, REFUND_AFTER_ALL_ALERT, NOT_AT_PROVIDER]);
  if (earlier) {
    const which = `an earlier refund of ${amountText({ amount: earlier.amount, currency: payment.currency })} on this payment, which ${earlier.by_staff ? "staff had recorded as not made" : "the provider had reported as failed"},`;
    return earlier.is_pending ? { reason: `${which} is at the provider after all`, advice: "Wait for the result of that earlier refund. Queue a new one only if it fails." }
      : { reason: `${which} succeeded after all`, advice: "The buyer has the money of that earlier refund. Queue a new refund only if the buyer should get more." };
  }
  const waiting = await refundWaitsFor(db, payment.id);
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

export async function deliverPaymentRefundCommand(
  db: AppDatabase,
  command: OutboxCommand<PaymentRefundCommandPayload>,
  provider: PaymentProvider,
  refundsEnabled = false,
): Promise<{ providerReference: string; response: unknown }> {
  if (!provider.createRefund || !provider.getRefundBalance) throw new Error("Configured payment provider does not support refunds.");
  const createRefund = provider.createRefund.bind(provider);
  return await db.withAdvisoryLock(`payment-adjustment:${command.payload.paymentId}`, async () => {
    const attempt = await getPaymentAdjustmentAttempt(db, command.payload.attemptId);
    if (attempt.outboxCommandId !== command.id || attempt.paymentId !== command.payload.paymentId) throw new Error("Refund command does not match its attempt.");
    if (attempt.provider !== provider.name || command.provider !== provider.name) throw new Error("Refund command provider mismatch.");
    if (attempt.status === "succeeded" && attempt.providerReference) return { providerReference: attempt.providerReference, response: { recovered: true } };
    if (["failed", "cancelled"].includes(attempt.status)) throw new Error("Terminal refund attempts cannot be delivered.");
    // The provider already knows this refund, so only its result is missing.
    if (attempt.status === "reconciling" && attempt.providerReference) return { providerReference: attempt.providerReference, response: { recovered: true } };
    const payment = await getPayment(db, attempt.paymentId);
    const order = await getOrder(db, attempt.orderId);
    if (attempt.status !== "queued") {
      const found = await findSentRefund(db, attempt, payment, provider);
      if (found) return { providerReference: found.providerReference, response: found.rawPayload };
      return await waitForRefundOutcome(db, { attempt, order, provider, reason: attempt.failureReason ?? "The worker stopped before the provider's answer was saved" });
    }
    let problem: RefundProblem | undefined;
    try { problem = await refundProblem(db, { attempt, order, payment, provider, refundsEnabled }); }
    catch (error) { return await sendRefundLater(db, { attempt, order, command, error }); }
    if (problem?.isWaiting) {
      await db.execute("UPDATE payment_adjustment_attempts SET failure_reason = $1, updated_at = $2 WHERE id = $3", [problem.reason, new Date().toISOString(), attempt.id]);
      throw new DeferredCommandError(new Date(Date.now() + REFUND_WAIT_MS).toISOString(), problem.reason, {});
    }
    if (problem) return await stopRefund(db, { attempt, order, ...problem });
    let result: PaymentRefundResult | undefined;
    let isCalled = false;
    try {
      result = await executeOperationalEffect(db, {
        effectType: "payment_refund",
        scopes: [
          { scopeType: "payment", scopeId: payment.id },
          { scopeType: "order", scopeId: order.id },
        ],
      }, async () => {
        await moveAttemptToProcessing(db, attempt.id);
        isCalled = true;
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
      await db.execute("UPDATE payment_adjustment_attempts SET status = 'reconciling', provider_reference = $1, provider_case_reference = $1, started_at = COALESCE(started_at, $2), updated_at = $3 WHERE id = $4 AND status = 'processing'", [result.providerReference, new Date().toISOString(), new Date().toISOString(), attempt.id]);
    } catch (error) {
      if (!isCalled) return await sendRefundLater(db, { attempt, order, command, error });
      const reason = error instanceof Error ? error.message : String(error);
      // Only a clear refusal by the provider proves that there is no refund. The words of a message prove nothing.
      const status = error instanceof AmbiguousProviderError || result ? 0 : (error as { status?: number } | undefined)?.status ?? 0;
      if (status === 429) return await sendRefundLater(db, { attempt, order, command, error });
      if (status >= 400 && status < 500 && ![408, 409].includes(status)) return await stopRefund(db, { attempt, order, reason });
      return await waitForRefundOutcome(db, { attempt: await getPaymentAdjustmentAttempt(db, attempt.id), order, provider, reason,
        providerReference: result?.providerReference ?? (error instanceof AmbiguousProviderError ? error.providerReference : undefined) });
    }
    if (result.status === "succeeded") {
      await processPaymentAdjustmentEvent(db, {
        provider: provider.name, attemptId: attempt.id,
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
  input: { provider: PaymentProviderName; event: PaymentAdjustmentWebhookEvent; inboxEventId?: string; notificationProvider?: string; actor?: AuditActor; attemptId?: string; countedByStaff?: boolean; isStaffResult?: boolean },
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
    const { lost: lostBefore, hasEnded, hasOpened, isOpen } = await caseSoFar(transaction, payment.id, input.event);
    // Staff who say how a chargeback ended know the earlier losses, so this is not one of those again.
    const lost = input.isStaffResult ? [] : lostBefore;
    const tellStaff = async (type: string, message: string, severity: "warning" | "critical" = "warning") => await createOperationsAlert(transaction, { type, entityType: "payment", entityId: `${payment.id}:${input.event.eventId}`, severity,
      message: `${input.event.adjustmentType[0]!.toUpperCase()}${input.event.adjustmentType.slice(1)} ${input.event.providerCaseReference} on payment ${payment.id} for order ${order.orderNumber}: ${message}`,
      details: { provider: input.provider, eventId: input.event.eventId, amount: input.event.amount, currency: input.event.currency } });
    // Every case opens before it ends. An "opened" that Neo sees for the first time after the result is that one, and it comes late.
    if (input.event.status === "opened" && hasEnded && !hasOpened) {
      await insertEvidence(transaction, input, payment.id, undefined, zeroOwners(), "observed", NOTHING_NOTE);
      await tellStaff("provider_chargeback_opened_late", "the provider reported that it opened, but Neo already had its result. Neo took it as a late message and held nothing. Check with the provider that it is not open now.");
      return { outcome: "observed", payment, order };
    }
    // Staff who count a refund were told about Neo's own one and say that this is another.
    // A refund that staff ended as not made is the exception: the money that they count now can only be that one.
    const own = input.countedByStaff ? await findEndedRefund(transaction, payment.id, input.event) : await findOwnRefund(transaction, payment.id, input.event, input.attemptId);
    const attempt = own?.attempt;
    if (!input.countedByStaff && !own?.isCertain) {
      const kept = await keepApart(transaction, input, payment, order, own);
      if (kept) return kept;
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
      if (attempt.amount !== input.event.amount) return await recordConflict(transaction, input, payment, order, "Adjustment amount does not match the queued refund attempt.", attempt);
      owners = attempt.owners;
      await keepEventReference(transaction, attempt.id, input);
      if (own?.mayAlsoBe && input.event.status === "succeeded") await alertRefundAfterAll(transaction, { ended: own.mayAlsoBe, order, event: input.event, isUnclear: true });
      else if (isEndedByStaff(attempt) && ["succeeded", "pending"].includes(input.event.status)) await alertRefundAfterAll(transaction, { ended: attempt, order, event: input.event });
      if (own?.isCounted) {
        await insertEvidence(transaction, input, payment.id, attempt.id, owners, "observed", "Neo already counted this refund; nothing to change.");
        return { outcome: "observed", payment, order };
      }
      const remaining = subtractOwners(allocation.owners, await appliedOwners(transaction, payment.id));
      if (input.event.status === "succeeded" && !fitsOwners(owners, remaining)) {
        // A chargeback took money while this refund was at the provider. The buyer has both, so it is recorded as it happened.
        excess = Math.max(0, attempt.amount - ownerTotal(remaining));
        owners = proportionalOwners(remaining, attempt.amount - excess);
      }
    } else {
      const applied = await appliedOwners(transaction, payment.id);
      const remaining = subtractOwners(allocation.owners, applied);
      // These take no money, and a provider can name the whole payment although a part of it is already gone.
      const amount = ["opened", "won", "failed"].includes(input.event.status) ? Math.min(input.event.amount, ownerTotal(remaining)) : input.event.amount;
      // A chargeback that was won and a refund that failed can also end when nothing is left.
      if ((!amount && !["won", "failed"].includes(input.event.status)) || amount > ownerTotal(remaining)) return await recordConflict(transaction, input, payment, order, "Adjustment exceeds the remaining captured allocation.");
      owners = proportionalOwners(remaining, amount);
    }
    const actor: AuditActor = { actorType: "provider", actorId: input.provider };
    if (input.event.status === "pending" || input.event.status === "not_found") {
      if (attempt) await markAttemptReconciling(transaction, attempt.id, input.event.status === "not_found" ? "Provider did not find the refund; operations evidence is required and no replay was issued." : "Provider reports the refund is pending.");
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "observed", input.event.status === "not_found" ? "Provider did not find the refund; no replay was issued." : "Provider adjustment remains pending.");
      return { outcome: "observed", payment, order };
    }
    if (attempt) await closeUnknownRefund(transaction, attempt.id);
    if (input.event.status === "failed") {
      if (attempt) {
        await failAttempt(transaction, attempt.id, "Provider reported the refund failed.");
        await giveBackAfterRefund(transaction, attempt, actor, input.event.occurredAt);
      } else await releaseSettlementReserve(transaction, { paymentId: payment.id, providerCaseReference: input.event.providerCaseReference, occurredAt: input.event.occurredAt });
      await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "applied", "Provider failure released the reserved settlement without moving money.");
      return { outcome: "applied", payment: await getPayment(transaction, payment.id), order: await getOrder(transaction, order.id) };
    }
    if (input.event.status === "opened") {
      await postSettlementReserve(transaction, { paymentId: payment.id, orderId: order.id, providerCaseReference: input.event.providerCaseReference,
        currency: payment.currency, merchantId: order.merchantId, creatorId: allocation.creatorId, owners, reason: "Provider chargeback opened.", occurredAt: input.event.occurredAt });
      if (!isExtra) {
        // After a partial loss the seller can be on the way with the order. The active reserve then holds the payout by itself.
        if (payment.status === "confirmed" || CHARGEBACK_ORDER_STATUSES.includes(order.status)) await markOrderDisputed(transaction, order, actor, input.event.providerCaseReference);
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
    if (!isExtra) await freezeOrderPayouts(transaction, order.id, actor, `Payment ${input.event.adjustmentType} reduced the funded settlement.`, input.event.occurredAt);
    if (attempt) {
      await transaction.execute("UPDATE payment_adjustment_attempts SET status = 'succeeded', failure_reason = NULL, completed_at = $1, updated_at = $2 WHERE id = $3 AND status IN ('queued', 'processing', 'reconciling', 'failed')", [input.event.occurredAt, new Date().toISOString(), attempt.id]);
    }
    await insertEvidence(transaction, input, payment.id, attempt?.id, owners, "applied", "Provider adjustment posted once against the original settlement allocation.");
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
  if (result.amount !== undefined && result.amount !== attempt.amount) throw new Error("Provider refund status amount does not match the local attempt.");
  if (result.currency !== undefined && result.currency !== attempt.currency) throw new Error("Provider refund status currency does not match the local attempt.");
  const payment = await getPayment(db, attempt.paymentId);
  await processPaymentAdjustmentEvent(db, {
    provider: input.provider.name, attemptId: attempt.id,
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
    maybeSent: await maybeSentRefunds(db),
    attempts: (await db.query<AttemptRow>("SELECT * FROM payment_adjustment_attempts ORDER BY created_at DESC, id DESC LIMIT 200")).map(mapAttempt),
    evidence: await db.query("SELECT * FROM payment_adjustment_evidence ORDER BY created_at DESC, id DESC LIMIT 300"),
    reserves: await db.query("SELECT * FROM settlement_reserve_lots ORDER BY created_at DESC, id DESC LIMIT 200"),
    negativeBalances: await db.query("SELECT * FROM settlement_negative_balances WHERE amount > 0 ORDER BY amount DESC, owner_type, owner_id"),
    alerts: await Promise.all((await db.query<Record<string, unknown> & AlertRow>("SELECT * FROM financial_operations_alerts WHERE status = 'open' ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, created_at, id"))
      .map(async (alert) => alert.alert_type === CONFLICT_ALERT ? { ...alert, loss: await lossOverRest(db, alert) } : alert)),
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

/** The refund of this amount that staff ended because the provider did not have it, if nothing was counted for it. */
async function findEndedRefund(db: AppDatabase, paymentId: string, event: PaymentAdjustmentWebhookEvent): Promise<OwnRefund | undefined> {
  if (event.adjustmentType === "chargeback") return undefined;
  const row = await db.queryOne<AttemptRow>(`SELECT * FROM payment_adjustment_attempts WHERE payment_id = $1 AND status = 'failed' AND failure_reason = $2 AND amount = $3
    AND (provider_case_reference IS NULL OR provider_case_reference = $4) ORDER BY created_at, id LIMIT 1`, [paymentId, NOT_AT_PROVIDER, event.amount, event.providerCaseReference]);
  return row && { attempt: mapAttempt(row), isCertain: false, isCounted: false };
}

type OwnRefund = {
  attempt: PaymentAdjustmentAttempt;
  /** The event names this refund, or can be about no other one. */
  isCertain: boolean;
  isCounted: boolean;
  /** The event does not say which refund it is, and it can also be this one, which staff ended as not made. */
  mayAlsoBe?: PaymentAdjustmentAttempt;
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
  const counted = waiting.find((item) => item.is_counted && !item.has_event && event.status === "succeeded" && item.amount === event.amount);
  const running = waiting.find((item) => ["queued", "processing", "reconciling"].includes(item.status));
  // One that staff ended as not made comes before a repeat that was not sent yet, or that is for another amount. A failure that
  // names neither ends nothing: the repeat then keeps its hold, because it may still pay the buyer.
  const ended = waiting.find((item) => isEndedByStaff(mapAttempt(item)) && item.amount === event.amount);
  const mayBeRepeat = running && running.status !== "queued" && running.amount === event.amount && event.status !== "failed";
  // One that the provider has already reported under another reference is not this one.
  const row = named ?? counted ?? (ended && !ended.provider_case_reference && !mayBeRepeat ? ended : running);
  // A refund that is only queued has not reached the provider yet.
  return row && { attempt: mapAttempt(row), isCertain: Boolean(named) || (!row.provider_reference && !["queued", "failed"].includes(row.status)), isCounted: row.is_counted,
    mayAlsoBe: ended && !named && row !== ended ? mapAttempt(ended) : undefined };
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
  await createOperationsAlert(db, { type: CONFLICT_ALERT, entityType: "payment", entityId: `${payment.id}:${event.eventId}`, severity: "critical",
    message: `${note} The provider reported a ${event.adjustmentType} (${event.status}) of ${amountText(event)} on payment ${payment.id} for order ${order.orderNumber}, and Neo did not count it. `
      + "If a part of this payment was lost to a chargeback, the seller's payout stays on hold while this alert is open.",
    details: { provider, eventId: event.eventId } });
}

type AlertRow = { id: string; alert_type: string; entity_id: string; details_json: string };
/** A lost chargeback of more than what is left of its payment. `left` and `seller` are what is left now, in total and for the seller. */
export type LossOverRest = { event: PaymentAdjustmentWebhookEvent; left: number; seller: number; isExtra: boolean };

/** Only such a loss gives staff a choice: the bank took all that is left, or nothing. Every other conflict can only be closed. */
async function lossOverRest(db: AppDatabase, alert: AlertRow): Promise<LossOverRest | undefined> {
  const payment = await getPayment(db, alert.entity_id.split(":")[0]!);
  const eventId = alert.entity_id === payment.id ? (JSON.parse(alert.details_json) as { eventId?: string }).eventId : alert.entity_id.slice(payment.id.length + 1);
  const row = await db.queryOne<ReportedAdjustmentRow>(
    `SELECT * FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_event_id = $2 AND outcome = 'conflict' AND adjustment_type = 'chargeback' AND provider_status = 'lost' AND currency = $3`,
    [payment.id, eventId ?? null, payment.currency]);
  if (!row) return undefined;
  const isExtra = await isExtraPayment(db, payment.id);
  const rest = subtractOwners((await adjustmentAllocation(db, await getOrder(db, payment.orderId), payment, isExtra)).owners, await appliedOwners(db, payment.id));
  return { event: reportedEvent(row, payment, row.provider_event_id), left: ownerTotal(rest), seller: rest.merchant, isExtra };
}

/** Records how staff say that this chargeback ended, in the same way as a result from the provider. */
async function endAsStaffSay(db: AppDatabase, payment: PaymentRecord, loss: LossOverRest, input: { actor: AuditActor; decision: ChargedTwiceDecision; notificationProvider?: string }): Promise<void> {
  const { event } = loss;
  const openAlerts = async (type: string) => (await questionsAbout(db, payment.id, event.providerCaseReference, type)).filter((alert) => alert.status === "open").length;
  if (await openAlerts(HELD_ALERT)) throw new Error("There is also an open question about this chargeback, because the payment was charged twice. Answer that one first. Nothing was changed.");
  const isTaken = input.decision === "count";
  // It ends once, and not while another alert about the same chargeback waits for an answer.
  if (!isTaken && (!(await openedOnOrder(db, payment.id, event.providerCaseReference)).length || await openAlerts(CONFLICT_ALERT))) return;
  const { outcome } = await processPaymentAdjustmentEvent(db, { provider: payment.provider, actor: input.actor, notificationProvider: input.notificationProvider, countedByStaff: true, isStaffResult: true,
    event: isTaken ? { ...event, eventId: `${event.eventId}:rest-taken`, amount: loss.left } : { ...event, eventId: `${event.eventId}:nothing-taken`, status: "won", occurredAt: new Date().toISOString() } });
  if (outcome !== "applied") throw new Error("Neo could not record this answer. Nothing was changed.");
}

/**
 * A person checked the amount with the provider. "close" counts no money and sends no payout. It gives back only what the alert and
 * its own chargeback held, and only when nothing else holds it. "count" takes all that is left. Call it under the payment lock.
 */
async function closeConflict(db: AppDatabase, alert: AlertRow, payment: PaymentRecord, input: { actor: AuditActor; decision: ChargedTwiceDecision; left?: number; notificationProvider?: string }): Promise<void> {
  const loss = await lossOverRest(db, alert);
  if (loss && input.left !== loss.left) throw new Error(`The amounts on your page are old. ${amountText({ amount: loss.left, currency: payment.currency })} of this payment is left now. Nothing was changed. Read the alert again, then choose.`);
  if (input.decision === "count" && !loss?.left) throw new Error("There is no loss to count here. Close the alert instead.");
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
  if (loss?.left) await endAsStaffSay(db, payment, loss, input);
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
const CHOICES = { count: "Count it against the order", leave: "Leave the order as it is" };
const CHOOSE = `Check with the provider which transaction it is about, then choose here. "${CHOICES.count}": it is about the order's own charge. "${CHOICES.leave}": it is about the second charge, or it is already counted.`;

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

/** What the provider reported about this chargeback since staff last answered, and Neo has not counted yet. Oldest first. */
async function reportedSinceAnswer(db: AppDatabase, paymentId: string, caseReference: string) {
  const rows = await db.query<ReportedAdjustmentRow & { note: string }>(
    "SELECT * FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_case_reference = $2 AND adjustment_type = 'chargeback' AND note <> $3 ORDER BY created_at, id", [paymentId, caseReference, BEFORE_PAYMENT_NOTE]);
  const answer = rows.map((row) => row.note === LEFT_NOTE || row.provider_event_id.endsWith(COUNTED)).lastIndexOf(true);
  // Every case opens before it ends, so a first "opened" after a result came late and opens nothing.
  const firstOpened = rows.findIndex((row) => row.provider_status === "opened");
  const isLate = rows.slice(0, Math.max(0, firstOpened)).some((row) => ["won", "lost"].includes(row.provider_status));
  return rows.filter((row, index) => index > answer && [HELD_NOTE, NOTHING_NOTE].includes(row.note) && !(isLate && index === firstOpened));
}

/** What staff chose last for this refund or chargeback. Later events about the same one follow it. */
async function staffDecision(db: AppDatabase, paymentId: string, caseReference: string): Promise<"count" | "leave" | undefined> {
  const row = await db.queryOne<{ note: string }>(
    "SELECT note FROM payment_adjustment_evidence WHERE payment_id = $1 AND provider_case_reference = $2 AND (note = $3 OR provider_event_id LIKE '%' || $4) ORDER BY created_at DESC LIMIT 1",
    [paymentId, caseReference, LEFT_NOTE, COUNTED]);
  return row && (row.note === LEFT_NOTE ? "leave" : "count");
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
    || ((event.status === "opened" || (event.status === "failed" && own?.attempt.status === "reconciling")) && (isContradicted || !questions.some((question) => question.status === "open"))));
  await insertEvidence(db, input, payment.id, undefined, zeroOwners(), isQuestion ? "conflict" : "observed", isQuestion ? HELD_NOTE : decision === "leave" ? LEFT_NOTE : NOTHING_NOTE);
  // A changed question is a new one, so an answer from a page that still shows the old one is refused.
  if (isQuestion || (event.status === "won" && isAnswered)) await closeQuestions(db, payment.id, event.providerCaseReference);
  // An open question stops the payout, as in payoutWaitReason.
  const isExtra = await isExtraPayment(db, payment.id);
  if (isQuestion && !isExtra) await freezeOrderPayouts(db, order.id, { actorType: "provider", actorId: input.provider }, "Staff must say which charge a refund or chargeback is about.", new Date().toISOString());
  // Another chargeback can have ended while this question kept the order disputed.
  if (event.status === "won" && isAnswered && !isExtra) await restoreOrderAfterChargeback(db, payment.id, { actorType: "provider", actorId: input.provider });
  if (!isQuestion) return { outcome: "observed" as const, payment, order };
  const what = event.status === "opened" ? `opened a ${event.adjustmentType}` : event.status === "failed" ? `reported a failed ${event.adjustmentType}` : `reported a ${event.status === "lost" ? "lost " : ""}${event.adjustmentType}`;
  const sent = event.adjustmentType === "refund" && own && own.attempt.status !== "queued" ? own : undefined;
  const message = `The provider ${what} of ${amountText(event)} on payment ${payment.id} for order ${order.orderNumber}. This payment was charged twice, and ${!named ? "the provider did not say which charge it is about"
    : isNamedOwn ? `the provider named the order's own transaction ${named}` : `the provider named transaction ${named}, not the order's own transaction ${payment.providerTransactionId}`}.${
    decision ? ` Staff chose "${CHOICES[decision]}" for it before.` : ""} ${onHold ? "The order is disputed and the seller's payout is on hold until you choose."
      : isExtra ? "Neo did not change the order or the seller's payout." : "Neo did not change the order. The seller's payout waits until you choose, unless it was already sent."}${
    !sent ? "" : isEndedByStaff(sent.attempt) ? ` Neo also asked for its own refund of ${amountText(sent.attempt)} on this payment before, and staff recorded that the provider has no such refund. If this is that refund, choose "${CHOICES.count}".` : ` Neo also sent its own refund of ${amountText(sent.attempt)} on this payment and ${sent.isCounted ? "already counted it" : 'waits for the answer. Poll it first, under "Adjustment attempts"'}. If this is the same refund, choose "${CHOICES.leave}".`} ${CHOOSE}`;
  await alertStaff(db, { type: HELD_ALERT, entityId: `${payment.id}:${event.eventId}`, order, payment, now: new Date().toISOString(), message });
  return { outcome: "conflict" as const, payment, order };
}

/** Staff can say at once which charge an open chargeback is about, instead of leaving the order disputed until it ends. */
export async function askAboutOpenChargebacks(db: AppDatabase, { order, payment }: { order: OrderRecord; payment: PaymentRecord }): Promise<void> {
  if (await isExtraPayment(db, payment.id)) return;
  for (const opened of await openedOnOrder(db, payment.id)) {
    if ((await questionsAbout(db, payment.id, opened.provider_case_reference)).length) continue;
    await alertStaff(db, { type: HELD_ALERT, entityId: `${payment.id}:${opened.provider_event_id}`, order, payment, now: new Date().toISOString(),
      message: `A chargeback of ${amountText({ amount: opened.amount, currency: payment.currency })} was already open on payment ${payment.id} for order ${order.orderNumber} when the provider reported a second charge. The order is disputed and the seller's payout is on hold. ${CHOOSE}` });
  }
}

async function closeQuestions(db: AppDatabase, paymentId: string, caseReference: string): Promise<void> {
  const open = (await questionsAbout(db, paymentId, caseReference)).filter((question) => question.status === "open").map((question) => question.id);
  if (open.length) await db.execute("UPDATE financial_operations_alerts SET status = 'resolved', resolved_at = $1 WHERE id = ANY($2::text[])", [new Date().toISOString(), open]);
}

export type ChargedTwiceDecision = "count" | "leave" | "close";

/**
 * Staff finish an alert about a link that was charged twice, or about an amount that Neo could not count. "close" is for the charged-twice
 * alert itself and for such an amount. `left` is what their page said is left of the payment. Nothing here moves money at the provider.
 */
export async function decideChargedTwice(db: AppDatabase, input: { actor: AuditActor; alertId: string; decision: ChargedTwiceDecision; note: string; left?: number; notificationProvider?: string }): Promise<void> {
  await assertFinanceAdmin(db, input.actor);
  const note = required(input.note, "Decision note");
  const alert = await db.queryOne<AlertRow>("SELECT id, alert_type, entity_id, details_json FROM financial_operations_alerts WHERE id = $1 AND entity_type = 'payment' AND status = 'open'", [input.alertId]);
  if (!alert) throw new Error("This alert is already closed.");
  const paymentId = alert.entity_id.split(":")[0]!;
  const isConflict = alert.alert_type === CONFLICT_ALERT && input.decision !== "leave";
  const audit = async (session: AppDatabase) => await insertAuditLogAsync(session, { actor: input.actor, action: !isConflict ? "payment.charged_twice_decided" : input.decision === "count" ? "payment.adjustment_conflict_counted" : "payment.adjustment_conflict_closed", entityType: "payment", entityId: paymentId,
    before: null, after: { alertId: input.alertId, alertType: alert.alert_type, decision: input.decision, note, ...(isConflict && { left: input.left }) } });
  if (input.decision === "close" && !isConflict) {
    if (alert.alert_type !== CHARGED_TWICE_ALERT) throw new Error("This alert needs a choice between counting and leaving.");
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
    if (!await transaction.queryOne("SELECT id FROM financial_operations_alerts WHERE id = $1 AND status = 'open'", [input.alertId])) throw new Error("This alert is already closed.");
    if (isConflict) {
      await closeConflict(transaction, alert, payment, input);
      return await audit(transaction);
    }
    // The question can be older than the result, and then the result is what counts.
    const held = await transaction.queryOne<ReportedAdjustmentRow & { provider: PaymentProviderName; note: string }>(
      `SELECT held.* FROM payment_adjustment_evidence asked JOIN payment_adjustment_evidence held ON held.payment_id = asked.payment_id AND held.provider_case_reference = asked.provider_case_reference
       WHERE asked.payment_id = $1 AND asked.payment_id || ':' || asked.provider_event_id = $2 AND (held.id = asked.id OR held.note = $3)
         AND NOT EXISTS (SELECT 1 FROM payment_adjustment_evidence counted WHERE counted.payment_id = $1 AND counted.provider_event_id = held.provider_event_id || $4)
       ORDER BY CASE WHEN held.provider_status IN ('succeeded', 'lost') THEN 0 ELSE 1 END, held.created_at DESC LIMIT 1`, [paymentId, alert.entity_id, HELD_NOTE, COUNTED]);
    if (!held) throw new Error("This alert cannot be decided here.");
    const event = reportedEvent(held, payment, `${held.provider_event_id}${input.decision === "leave" ? ":left-by-staff" : COUNTED}`);
    await closeQuestions(transaction, payment.id, event.providerCaseReference);
    if (input.decision === "leave") {
      await insertEvidence(transaction, { provider: held.provider, event, actor: input.actor }, payment.id, undefined, zeroOwners(), "observed", LEFT_NOTE);
      await releaseSettlementReserve(transaction, { paymentId: payment.id, providerCaseReference: event.providerCaseReference, occurredAt: new Date().toISOString() });
      if (!await isExtraPayment(transaction, payment.id)) await restoreOrderAfterChargeback(transaction, payment.id, input.actor);
    } else {
      if (held.provider_status === "failed") throw new Error("This refund failed, so there is nothing to count. Poll Neo's own refund if one is waiting.");
      if (held.adjustment_type === "refund" && await transaction.queryOne("SELECT id FROM payment_adjustment_attempts WHERE payment_id = $1 AND status IN ('processing', 'reconciling')", [payment.id])) {
        throw new Error("Neo's own refund of this payment is still waiting for an answer. Poll it first, so one refund is not counted twice.");
      }
      // The seller was already told about a chargeback that changed the order when it opened.
      // The chargeback can have ended and opened again since the question, so everything from its first loss counts.
      const reported = await reportedSinceAnswer(transaction, payment.id, event.providerCaseReference);
      const firstLoss = reported.findIndex((row) => row.provider_status === "lost");
      // After a loss that Neo counted before, the same amount is a new loss only if the case opened again before it.
      const isReopened = payment.status === "partially_refunded" && reported[firstLoss - 1]?.provider_status === "opened";
      const rows = firstLoss < 0 ? [held] : reported.slice(isReopened ? firstLoss - 1 : firstLoss);
      for (const row of rows) {
        const result = await processPaymentAdjustmentEvent(transaction, { provider: held.provider, event: reportedEvent(row, payment, `${row.provider_event_id}${COUNTED}`), actor: input.actor, countedByStaff: true, notificationProvider: [HELD_NOTE, NOTHING_NOTE].includes(row.note) ? input.notificationProvider : undefined });
        // A later one that does not fit has its own alert, which holds the payout.
        if ((row === rows[0] || row === reported[firstLoss]) && !["applied", "observed"].includes(result.outcome)) throw new Error(`Neo could not count this against the order: it does not fit what is left of the payment. Nothing was changed. Choose "${CHOICES.leave}" to close the question.`);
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

async function moveAttemptToProcessing(db: AppDatabase, id: string) {
  const now = new Date().toISOString();
  await db.execute("UPDATE payment_adjustment_attempts SET status = 'processing', started_at = COALESCE(started_at, $1), failure_reason = NULL, updated_at = $2 WHERE id = $3 AND status IN ('queued', 'reconciling')", [now, now, id]);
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
