import { randomUUID } from "node:crypto";

import { insertAuditLog } from "./audit";
import { getAffiliateCampaign, getAffiliateLink, type CampaignRecord } from "./affiliates";
import { runInTransaction, type AppDatabase } from "./db";
import { latestReturnCaseForOrder } from "./disputes";
import {
  type Currency,
  type PayoutRecipientType,
  type PayoutStatus,
  isCurrency,
  isPayoutRecipientType,
  isPayoutStatus,
} from "./domain";
import { getOrder, type OrderItemRecord, type OrderRecord, ordersForMerchant } from "./orders";
import { type PaymentRecord, paymentForOrder } from "./payments";
import { payoutHoldReasonForMerchant } from "./risk";

type PayoutRow = {
  id: string;
  recipient_type: PayoutRecipientType;
  recipient_id: string;
  payment_id: string | null;
  order_id: string | null;
  amount: number;
  currency: Currency;
  status: PayoutStatus;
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

export async function payoutLedgerForMerchant(db: AppDatabase, merchantId: string): Promise<PayoutLedger> {
  // ponytail: sync-on-read is enough for MVP; move to payment/dispute jobs when payout volume matters.
  const riskHoldReason = await payoutHoldReasonForMerchant(db, merchantId);
  const items = (await Promise.all((await ordersForMerchant(db, merchantId))
    .map(async (order) => {
      const payment = await paymentForOrder(db, order.id);

      if (payment?.status !== "confirmed") {
        return undefined;
      }

      return {
        order,
        payment,
        payout: ensureMerchantPayout(db, order, payment, riskHoldReason),
      };
    })))
    .filter((item): item is PayoutLedgerItem => Boolean(item))
    .sort((left, right) => payoutRank(left.payout.status) - payoutRank(right.payout.status) || right.order.updatedAt.localeCompare(left.order.updatedAt));

  return {
    items,
    totals: payoutTotals(items),
  };
}

export async function creatorPayoutForOrder(db: AppDatabase, orderId: string): Promise<PayoutRecord | undefined> {
  const order = await getOrder(db, orderId);

  if (!order.attributionId) {
    return undefined;
  }

  const payment = await paymentForOrder(db, order.id);

  if (payment?.status !== "confirmed") {
    return undefined;
  }

  const link = await getAffiliateLink(db, order.attributionId);
  const campaign = await getAffiliateCampaign(db, link.campaignId);
  const inferred = inferCreatorPayout(order, latestReturnCaseForOrder(db, order.id) !== undefined);

  return ensureOrderPayout(db, {
    actorId: "creator-payout-ledger",
    amount: calculateCreatorCommission(campaign, order),
    order,
    payment,
    reason: inferred.reason,
    recipientId: link.creatorId,
    recipientType: "creator",
    scheduledFor: inferred.scheduledFor,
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

  return (await Promise.all(rows.map(async (row) => await creatorPayoutForOrder(db, row.id))))
    .filter((payout): payout is PayoutRecord => Boolean(payout));
}

export function calculateCreatorCommission(
  campaign: Pick<CampaignRecord, "commissionType" | "commissionValue" | "productIds">,
  order: { items: Array<Pick<OrderItemRecord, "productId" | "priceSnapshot" | "quantity">> },
): number {
  const productIds = new Set(campaign.productIds);
  const commissionableSubtotal = order.items.reduce((sum, item) => {
    if (!productIds.has(item.productId)) {
      return sum;
    }

    return sum + item.priceSnapshot * item.quantity;
  }, 0);

  if (commissionableSubtotal <= 0) {
    throw new Error("Order does not contain a commissionable campaign product.");
  }

  if (campaign.commissionType === "fixed") {
    return campaign.commissionValue;
  }

  return Math.floor((commissionableSubtotal * campaign.commissionValue) / 10_000);
}

function ensureMerchantPayout(db: AppDatabase, order: OrderRecord, payment: PaymentRecord, riskHoldReason: string | undefined): PayoutRecord {
  const inferred = inferPayout(order, latestReturnCaseForOrder(db, order.id) !== undefined, riskHoldReason);

  return ensureOrderPayout(db, {
    actorId: "payout-ledger",
    amount: payment.amount,
    order,
    payment,
    reason: inferred.reason,
    recipientId: order.merchantId,
    recipientType: "merchant",
    scheduledFor: inferred.scheduledFor,
    status: inferred.status,
  });
}

function ensureOrderPayout(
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
    status: Extract<PayoutStatus, "pending" | "eligible" | "held">;
  },
): PayoutRecord {
  const existing = payoutForOrder(db, input.recipientType, input.recipientId, input.order.id);

  if (!existing) {
    const now = new Date().toISOString();
    const id = randomUUID();

    return runInTransaction(db, () => {
      db.prepare(
        `INSERT INTO payouts (
          id, recipient_type, recipient_id, payment_id, order_id, amount, currency,
          status, reason, scheduled_for, paid_at, provider_reference, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, $11, $12)`,
      ).run(
        id,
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
      );

      const payout = getPayout(db, id);
      insertAuditLog(db, {
        actor: { actorType: "system", actorId: input.actorId },
        action: "payout.created",
        entityType: "payout",
        entityId: payout.id,
        before: null,
        after: payout,
      });
      return payout;
    });
  }

  if (["processing", "paid", "failed"].includes(existing.status)) {
    return existing;
  }

  if (
    existing.status === input.status &&
    existing.reason === input.reason &&
    existing.amount === input.amount &&
    existing.paymentId === input.payment.id &&
    existing.currency === input.payment.currency
  ) {
    return existing;
  }

  return runInTransaction(db, () => {
    db.prepare(
      `UPDATE payouts
       SET payment_id = $1, amount = $2, currency = $3, status = $4, reason = $5, scheduled_for = $6, updated_at = $7
       WHERE id = $8`,
    ).run(input.payment.id, input.amount, input.payment.currency, input.status, input.reason, input.scheduledFor ?? null, new Date().toISOString(), existing.id);

    const updated = getPayout(db, existing.id);
    insertAuditLog(db, {
      actor: { actorType: "system", actorId: input.actorId },
      action: "payout.status_changed",
      entityType: "payout",
      entityId: updated.id,
      before: existing,
      after: updated,
    });
    return updated;
  });
}

export function getPayout(db: AppDatabase, id: string): PayoutRecord {
  const row = db.prepare("SELECT * FROM payouts WHERE id = $1").get(id) as PayoutRow | undefined;

  if (!row) {
    throw new Error(`Payout not found: ${id}`);
  }

  return mapPayout(row);
}

function payoutForOrder(db: AppDatabase, recipientType: PayoutRecipientType, recipientId: string, orderId: string): PayoutRecord | undefined {
  const row = db
    .prepare("SELECT * FROM payouts WHERE recipient_type = $1 AND recipient_id = $2 AND order_id = $3")
    .get(recipientType, recipientId, orderId) as PayoutRow | undefined;
  return row ? mapPayout(row) : undefined;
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

  if (["delivered", "completed"].includes(order.status)) {
    return { status: "eligible", reason: "Delivery is complete; payout is ready for review.", scheduledFor: new Date().toISOString() };
  }

  return { status: "pending", reason: "Payment is confirmed; waiting for delivery or return review." };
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
  assertPayoutStatus(row.status);
  assertCurrency(row.currency);

  return {
    id: row.id,
    recipientType: row.recipient_type,
    recipientId: row.recipient_id,
    paymentId: row.payment_id ?? undefined,
    orderId: row.order_id ?? undefined,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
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

function assertPayoutStatus(value: string): asserts value is PayoutStatus {
  if (!isPayoutStatus(value)) {
    throw new Error(`Invalid payout status: ${value}`);
  }
}

function assertCurrency(value: string): asserts value is Currency {
  if (!isCurrency(value)) {
    throw new Error(`Unsupported currency: ${value}`);
  }
}
