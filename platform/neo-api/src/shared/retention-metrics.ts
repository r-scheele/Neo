import type { AppDatabase } from "./db";
import { extraPaymentSql } from "./finance/extra-payments";
import { recordRetentionEvent } from "./retention";

export type RetentionMetric = { numerator: number; denominator: number; rate: number };

export type RetentionMetrics = {
  generatedAt: string;
  secondQualifiedPurchase: { day30: RetentionMetric; day60: RetentionMetric; day90: RetentionMetric };
  repeatPurchaseByCategory: RetentionMetric;
  reorderFunnel: { cartsCreated: number; ordersCreated: number; qualifiedPurchases: number };
  postComplaintReturn: RetentionMetric;
  crossSellerRepeatPurchase: RetentionMetric;
  sellerActivity: { week4: RetentionMetric; week8: RetentionMetric };
  attentionCompletion: RetentionMetric;
  exactFollowUpConversion: RetentionMetric;
  stockFailureRate: RetentionMetric;
  definitionsVersion: "neo-retention-metrics-v1";
};

export async function retentionMetrics(db: AppDatabase, now = new Date()): Promise<RetentionMetrics> {
  const purchases = await db.query<{ buyer_id: string; merchant_id: string; order_id: string; purchased_at: string }>(QUALIFIED_PURCHASES_SQL);
  const byBuyer = groupBy(purchases, (purchase) => purchase.buyer_id);
  const qualifiedBuyers = [...byBuyer.values()].filter((items) => items.length > 0).length;
  const secondWithin = (days: number) => [...byBuyer.values()].filter((items) => {
    const ordered = [...items].sort((left, right) => Date.parse(left.purchased_at) - Date.parse(right.purchased_at));
    return ordered[1] && Date.parse(ordered[1].purchased_at) - Date.parse(ordered[0]!.purchased_at) <= days * 24 * 60 * 60 * 1000;
  }).length;

  const category = await countMetric(db,
    `WITH buyer_categories AS (
       SELECT order_record.buyer_id, product.category, COUNT(DISTINCT order_record.id) AS purchases
       FROM (${QUALIFIED_PURCHASES_SQL}) qualified
       INNER JOIN orders order_record ON order_record.id = qualified.order_id
       INNER JOIN order_items item ON item.order_id = order_record.id
       INNER JOIN products product ON product.id = item.product_id
       GROUP BY order_record.buyer_id, product.category
     ) SELECT COUNT(*) FILTER (WHERE purchases >= 2) AS numerator, COUNT(*) AS denominator FROM buyer_categories`);
  const postComplaint = await countMetric(db,
    `WITH complaint_buyers AS (SELECT buyer_id, MIN(created_at) AS complained_at FROM return_cases GROUP BY buyer_id)
     SELECT COUNT(*) FILTER (WHERE EXISTS (
       SELECT 1 FROM (${QUALIFIED_PURCHASES_SQL}) purchase
       WHERE purchase.buyer_id = complaint_buyers.buyer_id AND purchase.purchased_at > complaint_buyers.complained_at
     )) AS numerator, COUNT(*) AS denominator FROM complaint_buyers`);
  const crossSeller = metric(
    [...byBuyer.values()].filter((items) => new Set(items.map((item) => item.merchant_id)).size >= 2).length,
    qualifiedBuyers,
  );
  const sellerWeek4 = await sellerActivityMetric(db, now, 4);
  const sellerWeek8 = await sellerActivityMetric(db, now, 8);
  const attention = await countMetric(db,
    `WITH attention AS (
       SELECT id, CASE WHEN status IN ('resolved', 'cancelled') THEN 1 ELSE 0 END AS completed FROM support_case_subjects
       UNION ALL SELECT id, CASE WHEN status = 'closed' THEN 1 ELSE 0 END FROM return_cases
       UNION ALL SELECT id, CASE WHEN status NOT IN ('paid', 'ready_for_dispatch') THEN 1 ELSE 0 END FROM orders WHERE status IN ('paid', 'ready_for_dispatch', 'dispatched', 'in_transit', 'delivered', 'completed')
     ) SELECT COALESCE(SUM(completed), 0) AS numerator, COUNT(*) AS denominator FROM attention`);
  const followUp = await countMetric(db,
    `SELECT COUNT(*) FILTER (WHERE event_type = 'follow_up_conversion') AS numerator,
            COUNT(*) FILTER (WHERE event_type = 'seller_follow_up_queued') AS denominator
     FROM commerce_retention_events`);
  const stockFailure = await countMetric(db,
    `SELECT COUNT(*) FILTER (WHERE event_type = 'stock_failure') AS numerator,
            COUNT(*) FILTER (WHERE event_type IN ('reorder_cart_created', 'stock_failure')) AS denominator
     FROM commerce_retention_events`);
  const funnel = await db.queryOne<{ carts: number; orders: number; purchases: number }>(
    `SELECT COUNT(DISTINCT event.cart_id) AS carts,
            COUNT(DISTINCT order_record.id) AS orders,
            COUNT(DISTINCT CASE WHEN payment.status = 'confirmed' AND NOT ${extraPaymentSql("payment")} AND order_record.status NOT IN ('refunded', 'cancelled') THEN order_record.id END) AS purchases
     FROM commerce_retention_events event
     LEFT JOIN orders order_record ON order_record.cart_id = event.cart_id
     LEFT JOIN payments payment ON payment.order_id = order_record.id
     WHERE event.event_type = 'reorder_cart_created'`,
  );
  return {
    generatedAt: now.toISOString(),
    secondQualifiedPurchase: {
      day30: metric(secondWithin(30), qualifiedBuyers),
      day60: metric(secondWithin(60), qualifiedBuyers),
      day90: metric(secondWithin(90), qualifiedBuyers),
    },
    repeatPurchaseByCategory: category,
    reorderFunnel: { cartsCreated: Number(funnel?.carts ?? 0), ordersCreated: Number(funnel?.orders ?? 0), qualifiedPurchases: Number(funnel?.purchases ?? 0) },
    postComplaintReturn: postComplaint,
    crossSellerRepeatPurchase: crossSeller,
    sellerActivity: { week4: sellerWeek4, week8: sellerWeek8 },
    attentionCompletion: attention,
    exactFollowUpConversion: followUp,
    stockFailureRate: stockFailure,
    definitionsVersion: "neo-retention-metrics-v1",
  };
}

export async function recordExactFollowUpConversion(
  db: AppDatabase,
  input: { actionReceiptId: string; orderId: string },
): Promise<void> {
  const binding = await db.queryOne<{ actor_user_id: string; subject_id: string; merchant_id: string; order_buyer_id: string; order_merchant_id: string }>(
    `SELECT receipt.actor_user_id, receipt.subject_id, merchant.id AS merchant_id,
            order_record.buyer_id AS order_buyer_id, order_record.merchant_id AS order_merchant_id
     FROM conversation_action_receipts receipt
     INNER JOIN merchants merchant ON merchant.owner_user_id = receipt.actor_user_id
     INNER JOIN orders order_record ON order_record.id = $2
     WHERE receipt.id = $1 AND receipt.action_type = 'seller_customer_follow_up' AND receipt.status = 'completed'
       AND order_record.status NOT IN ('cancelled', 'refunded')
       AND EXISTS (SELECT 1 FROM payments payment WHERE payment.order_id = order_record.id AND payment.status = 'confirmed' AND NOT ${extraPaymentSql("payment")})
       AND NOT EXISTS (SELECT 1 FROM payments payment WHERE payment.order_id = order_record.id AND payment.status = 'refunded' AND NOT ${extraPaymentSql("payment")})`,
    [input.actionReceiptId, input.orderId],
  );
  if (!binding || binding.subject_id !== binding.order_buyer_id || binding.merchant_id !== binding.order_merchant_id) {
    throw new Error("Follow-up conversion requires the exact durable seller, buyer, and resulting order binding.");
  }
  await recordRetentionEvent(db, {
    eventType: "follow_up_conversion",
    sourceType: "conversation_action_receipt",
    sourceId: input.actionReceiptId,
    idempotencyKey: `follow-up-conversion:${input.actionReceiptId}:${input.orderId}`,
    actorUserId: binding.order_buyer_id,
    merchantId: binding.merchant_id,
    orderId: input.orderId,
    properties: { qualifiedPurchaseRequired: true },
  });
}

async function sellerActivityMetric(db: AppDatabase, now: Date, week: number): Promise<RetentionMetric> {
  const end = new Date(now.getTime() - (week - 1) * 7 * 24 * 60 * 60 * 1000).toISOString();
  const start = new Date(now.getTime() - week * 7 * 24 * 60 * 60 * 1000).toISOString();
  return await countMetric(db,
    `SELECT COUNT(*) FILTER (WHERE EXISTS (
       SELECT 1 FROM orders order_record WHERE order_record.merchant_id = merchant.id AND order_record.updated_at >= '${start}' AND order_record.updated_at < '${end}'
     ) OR EXISTS (
       SELECT 1 FROM commerce_retention_events event WHERE event.merchant_id = merchant.id AND event.occurred_at >= '${start}' AND event.occurred_at < '${end}'
     )) AS numerator,
     COUNT(*) FILTER (WHERE merchant.created_at < '${end}') AS denominator
     FROM merchants merchant WHERE merchant.created_at < '${end}'`);
}

async function countMetric(db: AppDatabase, sql: string): Promise<RetentionMetric> {
  const row = await db.queryOne<{ numerator: number; denominator: number }>(sql);
  return metric(Number(row?.numerator ?? 0), Number(row?.denominator ?? 0));
}

function metric(numerator: number, denominator: number): RetentionMetric {
  return { numerator, denominator, rate: denominator ? numerator / denominator : 0 };
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
}

const QUALIFIED_PURCHASES_SQL = `
  SELECT order_record.buyer_id, order_record.merchant_id, order_record.id AS order_id,
         COALESCE(payment.confirmed_at, payment.updated_at) AS purchased_at
  FROM orders order_record
  INNER JOIN payments payment ON payment.order_id = order_record.id AND payment.status = 'confirmed' AND NOT ${extraPaymentSql("payment")}
  WHERE order_record.status NOT IN ('cancelled', 'refunded')
    AND NOT EXISTS (SELECT 1 FROM payments refunded WHERE refunded.order_id = order_record.id AND refunded.status = 'refunded' AND NOT ${extraPaymentSql("refunded")})`;
