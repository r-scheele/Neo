import { getMerchant } from "../commerce/commerce";
import type { AppDatabase } from "./db";
import type { MerchantStatus, MerchantVerificationStatus } from "./domain";

export type RiskFlagCode =
  | "merchant_status_review"
  | "merchant_not_verified"
  | "many_disputes"
  | "refund_review"
  | "payment_mismatch"
  | "order_spike";

export type RiskFlagSeverity = "medium" | "high";

export type RiskFlag = {
  code: RiskFlagCode;
  count?: number;
  holdPayouts: boolean;
  label: string;
  reason: string;
  severity: RiskFlagSeverity;
};

export type MerchantRiskContext = {
  businessName: string;
  failedPaymentCount: number;
  merchantId: string;
  merchantStatus: MerchantStatus;
  openDisputeCount: number;
  orderCount: number;
  paidRefundReviewCount: number;
  recentOrderCount: number;
  verificationStatus: MerchantVerificationStatus;
};

export async function merchantRiskContext(db: AppDatabase, merchantId: string): Promise<MerchantRiskContext> {
  const merchant = await getMerchant(db, merchantId);
  const recentCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const failedPaymentCount = await count(
    db,
    `SELECT COUNT(*) AS count
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       WHERE o.merchant_id = $1 AND p.status IN ('failed', 'expired')`,
    [merchant.id],
  );
  const orderCount = await count(db, "SELECT COUNT(*) AS count FROM orders WHERE merchant_id = $1", [merchant.id]);
  const recentOrderCount = await count(db, "SELECT COUNT(*) AS count FROM orders WHERE merchant_id = $1 AND created_at >= $2", [merchant.id, recentCutoff]);
  // Last and together: these two hold payouts, and a payout is sent right after this read.
  const holds = await db.queryOne<{ disputes: number; refunds: number }>(
    `SELECT
       (SELECT COUNT(*)
          FROM return_cases
          WHERE merchant_id = $1 AND status NOT IN ('approved', 'rejected', 'refunded', 'replacement_pending', 'closed')) AS disputes,
       (SELECT COUNT(DISTINCT o.id)
          FROM orders o
          JOIN payments p ON p.order_id = o.id
          WHERE o.merchant_id = $1
            AND o.status IN ('cancelled', 'refund_requested', 'refunded')
            AND p.status IN ('confirmed', 'refunded', 'partially_refunded')) AS refunds`,
    [merchant.id],
  );
  if (!holds) throw new Error("Could not count merchant risk records.");

  return {
    businessName: merchant.businessName,
    failedPaymentCount,
    merchantId: merchant.id,
    merchantStatus: merchant.status,
    openDisputeCount: holds.disputes,
    orderCount,
    paidRefundReviewCount: holds.refunds,
    recentOrderCount,
    verificationStatus: merchant.verificationStatus,
  };
}

export async function riskFlagsForMerchant(db: AppDatabase, merchantId: string): Promise<RiskFlag[]> {
  return riskFlagsForMerchantContext(await merchantRiskContext(db, merchantId));
}

export function riskFlagsForMerchantContext(context: MerchantRiskContext): RiskFlag[] {
  const flags: RiskFlag[] = [];

  if (context.merchantStatus !== "active") {
    flags.push({
      code: "merchant_status_review",
      holdPayouts: true,
      label: "Merchant status review",
      reason: `Merchant account status is ${context.merchantStatus}.`,
      severity: "high",
    });
  }

  if (context.verificationStatus !== "verified") {
    flags.push({
      code: "merchant_not_verified",
      holdPayouts: true,
      label: "Merchant not verified",
      reason: `Merchant verification is ${context.verificationStatus}.`,
      severity: context.verificationStatus === "suspended" || context.verificationStatus === "rejected" ? "high" : "medium",
    });
  }

  if (context.openDisputeCount >= 2) {
    flags.push({
      code: "many_disputes",
      count: context.openDisputeCount,
      holdPayouts: true,
      label: "Repeated disputes",
      reason: `${context.openDisputeCount} open disputes need trust review.`,
      severity: "high",
    });
  }

  if (context.paidRefundReviewCount > 0) {
    const orderCopy = context.paidRefundReviewCount === 1 ? "1 paid order has" : `${context.paidRefundReviewCount} paid orders have`;

    flags.push({
      code: "refund_review",
      count: context.paidRefundReviewCount,
      holdPayouts: true,
      label: "Refund review",
      reason: `${orderCopy} a refund or cancellation review.`,
      severity: "high",
    });
  }

  if (context.failedPaymentCount >= 2) {
    flags.push({
      code: "payment_mismatch",
      count: context.failedPaymentCount,
      holdPayouts: false,
      label: "Payment mismatch",
      reason: `${context.failedPaymentCount} failed or expired payments need reconciliation review.`,
      severity: "medium",
    });
  }

  if (context.recentOrderCount >= 10) {
    flags.push({
      code: "order_spike",
      count: context.recentOrderCount,
      holdPayouts: false,
      label: "Order spike",
      reason: `${context.recentOrderCount} orders were created in the last 24 hours.`,
      severity: "medium",
    });
  }

  return flags;
}

export async function payoutHoldReasonForMerchant(db: AppDatabase, merchantId: string): Promise<string | undefined> {
  const holdFlags = (await riskFlagsForMerchant(db, merchantId)).filter((flag) => flag.holdPayouts);

  if (holdFlags.length === 0) {
    return undefined;
  }

  return `Risk review: ${holdFlags.map((flag) => flag.reason).join(" ")}`;
}

async function count(db: AppDatabase, sql: string, params: Array<number | string>): Promise<number> {
  const row = await db.queryOne<{ count: number }>(sql, params);
  if (!row) throw new Error("Could not count merchant risk records.");
  return row.count;
}
