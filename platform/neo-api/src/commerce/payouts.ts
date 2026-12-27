import { randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "../shared/audit";
import { getAffiliateCampaign, getAffiliateLink } from "./affiliates";
import type { AppDatabase } from "../shared/db";
import { latestReturnCaseForOrder } from "./disputes";
import {
  type Currency,
  type PayoutRecipientType,
  type PayoutStatus,
  isCurrency,
  isPayoutRecipientType,
  isPayoutStatus,
} from "../shared/domain";
import {
  settlementAllocationAuditSnapshot,
  type SettlementAllocation,
} from "../shared/finance/settlement-policy";
import {
  payoutWaitReason,
  calculateCreatorCommission,
  ensurePaymentSettlement,
  recipientSettlementBalance,
  chargebackLosses,
  recipientSettlementBeforePayouts,
  settlementRecoveryAllocatedForPayment,
  UNSURE_MONEY_SQL,
} from "../shared/finance/ledger";
import { getOrder, type OrderRecord, ordersForMerchant } from "./orders";
import { type PaymentRecord, paymentForOrder } from "../shared/payments";
import { payoutHoldReasonForMerchant } from "../shared/risk";

/** A release before #798 wrote this for a payout stopped by a chargeback or refund. It means `held`. */
type StoredPayoutStatus = PayoutStatus | "dispute_held";

type PayoutRow = {
  id: string;
  recipient_type: PayoutRecipientType;
  recipient_id: string;
  payment_id: string | null;
  order_id: string | null;
  amount: number;
  currency: Currency;
  status: StoredPayoutStatus;
  reason: string | null;
  scheduled_for: string | null;
  paid_at: string | null;
  provider_reference: string | null;
  created_at: string;
  updated_at: string;
};

export type PayoutRecord = {
  id: string;
  recipientType: PayoutRecipientType;
  recipientId: string;
  paymentId?: string;
  orderId?: string;
  amount: number;
  currency: Currency;
  status: PayoutStatus;
  reason?: string;
  scheduledFor?: string;
  paidAt?: string;
  providerReference?: string;
  createdAt: string;
  updatedAt: string;
};

export type PayoutLedgerItem = {
  order: OrderRecord;
  payment: PaymentRecord;
  payout: PayoutRecord;
};

export type PayoutLedger = {
  items: PayoutLedgerItem[];
  totals: Partial<Record<PayoutStatus, number>>;
};

export type MerchantPayoutReadSnapshot = {
  currency: "NGN";
  itemCount: number;
  totals: Partial<Record<PayoutStatus, number>>;
  heldBalance: number;
  availableBalance: number;
  /** Why money that was released before is on hold now. */
  waitingReason?: string;
};

export { calculateCreatorCommission } from "../shared/finance/ledger";

export async function payoutLedgerForMerchant(db: AppDatabase, merchantId: string): Promise<PayoutLedger> {
  // ponytail: sync-on-read is enough for MVP; move to payment/dispute jobs when payout volume matters.
  const riskHoldReason = await payoutHoldReasonForMerchant(db, merchantId);
  const items: PayoutLedgerItem[] = [];

  for (const order of await ordersForMerchant(db, merchantId)) {
    const payment = await paymentForOrder(db, order.id);

    if (!payment) continue;
    const payout = await chargebackLosses(db, payment)
      ? await ensureMerchantPayout(db, order, payment, riskHoldReason)
      : await paidPayoutForOrder(db, "merchant", merchantId, order.id, payment.id);
    if (payout) items.push({ order, payment, payout });
  }

  items.sort((left, right) => payoutRank(left.payout.status) - payoutRank(right.payout.status) || right.order.updatedAt.localeCompare(left.order.updatedAt));

  return {
    items,
    totals: payoutTotals(items),
  };
}

export async function merchantPayoutReadSnapshot(db: AppDatabase, merchantId: string): Promise<MerchantPayoutReadSnapshot> {
  const payoutRows = await db.query<{ status: StoredPayoutStatus; amount: number; item_count: number }>(
    `SELECT status, COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS item_count
     FROM payouts
     WHERE recipient_type = 'merchant' AND recipient_id = $1 AND currency = 'NGN'
     GROUP BY status`,
    [merchantId],
  );
  const balanceRows = await db.query<{ account_code: string; balance: number }>(
    `SELECT financial_accounts.account_code,
            COALESCE(SUM(CASE WHEN financial_journal_entries.direction = 'credit'
                              THEN financial_journal_entries.amount ELSE -financial_journal_entries.amount END), 0) AS balance
     FROM financial_journal_entries
     INNER JOIN financial_accounts ON financial_accounts.id = financial_journal_entries.account_id
     WHERE financial_accounts.owner_type = 'merchant'
       AND financial_accounts.owner_id = $1
       AND financial_accounts.currency = 'NGN'
       AND financial_accounts.account_code IN ('merchant_payable_held', 'merchant_payable_available')
     GROUP BY financial_accounts.account_code`,
    [merchantId],
  );
  const totals: Partial<Record<PayoutStatus, number>> = {};
  let itemCount = 0;
  for (const row of payoutRows) {
    const status = payoutStatus(row.status);
    const amount = Number(row.amount);
    const count = Number(row.item_count);
    if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(count) || count < 0) {
      throw new Error("Persisted payout ledger totals are invalid.");
    }
    totals[status] = (totals[status] ?? 0) + amount;
    itemCount += count;
  }
  const balance = (accountCode: string): number => {
    const amount = Number(balanceRows.find((row) => row.account_code === accountCode)?.balance ?? 0);
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Persisted merchant settlement balance is invalid.");
    return amount;
  };
  const waiting = await waitingPayments(db, merchantId);
  const available = balance("merchant_payable_available");
  const onHold = Math.min(available, waiting.reduce((sum, row) => sum + Math.max(0, Number(row.available)), 0));
  return {
    currency: "NGN",
    itemCount,
    totals,
    heldBalance: balance("merchant_payable_held") + onHold,
    availableBalance: available - onHold,
    ...(waiting.length ? { waitingReason: "Neo is checking a refund or chargeback on one of your payments. That payout can be sent after that." } : {}),
  };
}

/** The merchant's payments that payoutWaitReason holds, with the released money that is still on each. An extra payment is not one: only an order's newest payment pays out. */
async function waitingPayments(db: AppDatabase, merchantId: string): Promise<Array<{ id: string; available: number }>> {
  return await db.query<{ id: string; available: number }>(
    `SELECT payments.id, COALESCE((SELECT SUM(CASE WHEN entry.direction = 'credit' THEN entry.amount ELSE -entry.amount END) FROM financial_journal_entries entry
         JOIN financial_accounts account ON account.id = entry.account_id JOIN financial_journal_transactions journal ON journal.id = entry.journal_transaction_id
         WHERE journal.source_type = 'payment' AND journal.source_id = payments.id AND account.owner_type = 'merchant' AND account.owner_id = $1 AND account.account_code = 'merchant_payable_available'), 0) AS available
     FROM payments JOIN orders ON orders.id = payments.order_id
     WHERE orders.merchant_id = $1 AND payments.currency = 'NGN' AND payments.status <> 'refunded'
       AND payments.id = (SELECT id FROM payments newest WHERE newest.order_id = orders.id ORDER BY created_at DESC, id DESC LIMIT 1) AND payments.id IN (
       SELECT payment_id FROM (${UNSURE_MONEY_SQL}) unsure
       UNION SELECT payment_id FROM settlement_reserve_lots WHERE status = 'active')`,
    [merchantId],
  );
}

export async function creatorPayoutForOrder(db: AppDatabase, orderId: string): Promise<PayoutRecord | undefined> {
  const order = await getOrder(db, orderId);

  if (!order.attributionId) {
    return undefined;
  }

  const payment = await paymentForOrder(db, order.id);

  if (!payment) return undefined;
  const link = await getAffiliateLink(db, order.attributionId);
  if (!await chargebackLosses(db, payment)) {
    return await paidPayoutForOrder(db, "creator", link.creatorId, order.id, payment.id);
  }
  const campaign = await getAffiliateCampaign(db, link.campaignId);
  const hasReturnCase = await latestReturnCaseForOrder(db, order.id) !== undefined;
  const inferred = await heldWhileOpen(db, payment.id, inferCreatorPayout(order, hasReturnCase));
  const settlementResult = await ensurePaymentSettlement(db, {
    order,
    payment,
    releaseState: inferred.status === "eligible" ? "releasable" : "held",
  });
  const owned = {
    paymentId: payment.id,
    recipientType: "creator" as const,
    recipientId: link.creatorId,
    currency: payment.currency,
  };
  const balance = await recipientSettlementBalance(db, owned);
  const expectedCommission = calculateCreatorCommission(campaign, order);
  const recoveryOffset = await settlementRecoveryAllocatedForPayment(db, { paymentId: payment.id, ownerType: "creator", ownerId: link.creatorId });
  assertRecipientLedgerBalance(await recipientSettlementBeforePayouts(db, owned), expectedCommission - recoveryOffset, "Creator");

  return await ensureOrderPayout(db, {
    actorId: "creator-payout-ledger",
    amount: inferred.status === "eligible" ? balance.available : 0,
    order,
    payment,
    reason: inferred.reason,
    recipientId: link.creatorId,
    recipientType: "creator",
    scheduledFor: inferred.scheduledFor,
    settlement: settlementResult.allocation,
    status: inferred.status,
  });
}

export async function creatorPayoutsForCreator(db: AppDatabase, creatorId: string): Promise<PayoutRecord[]> {
  const rows = await db.query<{ id: string }>(
      `SELECT orders.id
       FROM orders
       INNER JOIN affiliate_links ON affiliate_links.id = orders.attribution_id
       WHERE affiliate_links.creator_id = $1
       ORDER BY orders.updated_at DESC, orders.created_at DESC`,
      [creatorId],
    );

  const payouts: PayoutRecord[] = [];
  for (const row of rows) {
    const payout = await creatorPayoutForOrder(db, row.id);
    if (payout) payouts.push(payout);
  }
  return payouts;
}

async function ensureMerchantPayout(db: AppDatabase, order: OrderRecord, payment: PaymentRecord, riskHoldReason: string | undefined): Promise<PayoutRecord> {
  const hasReturnCase = await latestReturnCaseForOrder(db, order.id) !== undefined;
  const inferred = await heldWhileOpen(db, payment.id, inferPayout(order, hasReturnCase, riskHoldReason));
  const settlementResult = await ensurePaymentSettlement(db, {
    order,
    payment,
    releaseState: inferred.status === "eligible" ? "releasable" : "held",
  });
  const owned = {
    paymentId: payment.id,
    recipientType: "merchant" as const,
    recipientId: order.merchantId,
    currency: payment.currency,
  };
  const balance = await recipientSettlementBalance(db, owned);
  const recoveryOffset = await settlementRecoveryAllocatedForPayment(db, { paymentId: payment.id, ownerType: "merchant", ownerId: order.merchantId });
  assertRecipientLedgerBalance(await recipientSettlementBeforePayouts(db, owned), settlementResult.allocation.netOwners.merchant - recoveryOffset, "Merchant");

  return await ensureOrderPayout(db, {
    actorId: "payout-ledger",
    amount: inferred.status === "eligible" ? balance.available : 0,
    order,
    payment,
    reason: inferred.reason,
    recipientId: order.merchantId,
    recipientType: "merchant",
    scheduledFor: inferred.scheduledFor,
    settlement: settlementResult.allocation,
    status: inferred.status,
  });
}

async function ensureOrderPayout(
  db: AppDatabase,
  input: {
    actorId: string;
    amount: number;
    order: OrderRecord;
    payment: PaymentRecord;
    reason: string;
    recipientId: string;
    recipientType: PayoutRecipientType;
    scheduledFor?: string;
    settlement: SettlementAllocation;
    status: Extract<PayoutStatus, "pending" | "eligible" | "held">;
  },
): Promise<PayoutRecord> {
  const lockKey = `payout:${input.recipientType}:${input.recipientId}:${input.order.id}`;
  const settlementPolicy = settlementAllocationAuditSnapshot(input.settlement);

  return await db.withAdvisoryLock(lockKey, async () => await db.transaction(async (transaction) => {
    let existing = await payoutForOrder(transaction, input.recipientType, input.recipientId, input.order.id);

    if (!existing) {
      const now = new Date().toISOString();
      const result = await transaction.execute(
        `INSERT INTO payouts (
          id, recipient_type, recipient_id, payment_id, order_id, amount, currency,
          status, reason, scheduled_for, paid_at, provider_reference, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, $11, $12)
        ON CONFLICT (recipient_type, recipient_id, order_id) DO NOTHING`,
        [
          randomUUID(),
          input.recipientType,
          input.recipientId,
          input.payment.id,
          input.order.id,
          input.amount,
          input.payment.currency,
          input.status,
          input.reason,
          input.scheduledFor ?? null,
          now,
          now,
        ],
      );

      existing = await payoutForOrder(transaction, input.recipientType, input.recipientId, input.order.id);
      if (!existing) throw new Error("Payout was not persisted.");

      if (result.changes === 1) {
        await insertAuditLogAsync(transaction, {
          actor: { actorType: "system", actorId: input.actorId },
          action: "payout.created",
          entityType: "payout",
          entityId: existing.id,
          before: null,
          after: { ...existing, settlementPolicy },
        });
        return existing;
      }
    }

    if (["processing", "paid", "failed"].includes(existing.status)) {
      return existing;
    }

    const priorSettlementPolicy = await latestPayoutSettlementPolicy(transaction, existing.id);
    const payoutIsCurrent =
      existing.status === input.status &&
      existing.reason === input.reason &&
      existing.amount === input.amount &&
      existing.paymentId === input.payment.id &&
      existing.currency === input.payment.currency;
    if (payoutIsCurrent && priorSettlementPolicy?.policyVersion === settlementPolicy.policyVersion) {
      return existing;
    }
    if (payoutIsCurrent) {
      await insertAuditLogAsync(transaction, {
        actor: { actorType: "system", actorId: input.actorId },
        action: "payout.policy_reallocated",
        entityType: "payout",
        entityId: existing.id,
        before: { ...existing, settlementPolicy: priorSettlementPolicy ?? null },
        after: { ...existing, settlementPolicy },
      });
      return existing;
    }

    // A transfer can be queued after the read above. Its status is never overwritten here.
    const changed = await transaction.execute(
      `UPDATE payouts
       SET payment_id = $1, amount = $2, currency = $3, status = $4, reason = $5, scheduled_for = $6, updated_at = $7
       WHERE id = $8 AND status NOT IN ('processing', 'paid', 'failed')`,
      [input.payment.id, input.amount, input.payment.currency, input.status, input.reason, input.scheduledFor ?? null, new Date().toISOString(), existing.id],
    );

    const updated = await getPayout(transaction, existing.id);
    if (changed.changes === 0) return updated;
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "system", actorId: input.actorId },
      action: "payout.status_changed",
      entityType: "payout",
      entityId: updated.id,
      before: { ...existing, settlementPolicy: priorSettlementPolicy ?? null },
      after: { ...updated, settlementPolicy },
    });
    return updated;
  }));
}

export async function getPayout(db: AppDatabase, id: string): Promise<PayoutRecord> {
  const row = await db.queryOne<PayoutRow>("SELECT * FROM payouts WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Payout not found: ${id}`);
  }

  return mapPayout(row);
}

async function payoutForOrder(db: AppDatabase, recipientType: PayoutRecipientType, recipientId: string, orderId: string): Promise<PayoutRecord | undefined> {
  const row = await db.queryOne<PayoutRow>(
    "SELECT * FROM payouts WHERE recipient_type = $1 AND recipient_id = $2 AND order_id = $3",
    [recipientType, recipientId, orderId],
  );
  return row ? mapPayout(row) : undefined;
}

async function paidPayoutForOrder(
  db: AppDatabase,
  recipientType: PayoutRecipientType,
  recipientId: string,
  orderId: string,
  paymentId: string,
): Promise<PayoutRecord | undefined> {
  const payout = await payoutForOrder(db, recipientType, recipientId, orderId);
  return payout?.status === "paid" && payout.paymentId === paymentId ? payout : undefined;
}

async function latestPayoutSettlementPolicy(
  db: AppDatabase,
  payoutId: string,
): Promise<ReturnType<typeof settlementAllocationAuditSnapshot> | undefined> {
  const row = await db.queryOne<{ after_snapshot: string }>(
    `SELECT after_snapshot
     FROM audit_logs
     WHERE entity_type = 'payout' AND entity_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [payoutId],
  );
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.after_snapshot) as { settlementPolicy?: ReturnType<typeof settlementAllocationAuditSnapshot> };
    return parsed.settlementPolicy;
  } catch {
    return undefined;
  }
}

/** The page must not offer a payout that would be refused, so it shows it as held and says why. */
async function heldWhileOpen(db: AppDatabase, paymentId: string, inferred: ReturnType<typeof inferPayout>): Promise<ReturnType<typeof inferPayout>> {
  const reason = inferred.status === "eligible" ? await payoutWaitReason(db, paymentId) : undefined;
  return reason ? { status: "held", reason } : inferred;
}

function inferPayout(
  order: OrderRecord,
  hasReturnCase: boolean,
  riskHoldReason: string | undefined,
): { status: Extract<PayoutStatus, "pending" | "eligible" | "held">; reason: string; scheduledFor?: string } {
  if (hasReturnCase || ["disputed", "refund_requested", "refunded"].includes(order.status)) {
    return { status: "held", reason: "Order has a dispute or refund review." };
  }

  if (riskHoldReason) {
    return { status: "held", reason: riskHoldReason };
  }

  if (order.status === "completed") {
    return { status: "eligible", reason: "The return window is closed; payout is ready for review.", scheduledFor: new Date().toISOString() };
  }

  return { status: "pending", reason: "Payment is confirmed; payout remains held until the order is completed." };
}

function inferCreatorPayout(
  order: OrderRecord,
  hasReturnCase: boolean,
): { status: Extract<PayoutStatus, "pending" | "eligible" | "held">; reason: string; scheduledFor?: string } {
  if (hasReturnCase || ["disputed", "refund_requested", "refunded"].includes(order.status)) {
    return { status: "held", reason: "Order has a dispute or refund review." };
  }

  if (order.status === "completed") {
    return { status: "eligible", reason: "Order is complete; creator commission is ready for review.", scheduledFor: new Date().toISOString() };
  }

  return { status: "pending", reason: "Payment is confirmed; creator commission waits until the return window closes." };
}

function assertRecipientLedgerBalance(actual: number, expected: number, label: string): void {
  if (actual !== expected) throw new Error(`${label} settlement ledger does not reconcile to the policy allocation.`);
}

function payoutTotals(items: PayoutLedgerItem[]): Partial<Record<PayoutStatus, number>> {
  const totals: Partial<Record<PayoutStatus, number>> = {};

  for (const item of items) {
    totals[item.payout.status] = (totals[item.payout.status] ?? 0) + item.payout.amount;
  }

  return totals;
}

function payoutRank(status: PayoutStatus): number {
  return { held: 0, eligible: 1, pending: 2, processing: 3, paid: 4, failed: 5 }[status];
}

function mapPayout(row: PayoutRow): PayoutRecord {
  assertPayoutRecipientType(row.recipient_type);
  assertCurrency(row.currency);

  return {
    id: row.id,
    recipientType: row.recipient_type,
    recipientId: row.recipient_id,
    paymentId: row.payment_id ?? undefined,
    orderId: row.order_id ?? undefined,
    amount: row.amount,
    currency: row.currency,
    status: payoutStatus(row.status),
    reason: row.reason ?? undefined,
    scheduledFor: row.scheduled_for ?? undefined,
    paidAt: row.paid_at ?? undefined,
    providerReference: row.provider_reference ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function assertPayoutRecipientType(value: string): asserts value is PayoutRecipientType {
  if (!isPayoutRecipientType(value)) {
    throw new Error(`Invalid payout recipient type: ${value}`);
  }
}

function payoutStatus(value: string): PayoutStatus {
  if (value === "dispute_held") return "held";
  if (!isPayoutStatus(value)) {
    throw new Error(`Invalid payout status: ${value}`);
  }
  return value;
}

function assertCurrency(value: string): asserts value is Currency {
  if (!isCurrency(value)) {
    throw new Error(`Unsupported currency: ${value}`);
  }
}
