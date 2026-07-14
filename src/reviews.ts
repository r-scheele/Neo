import { randomUUID } from "node:crypto";

import { insertAuditLog } from "./audit";
import type { AppDatabase } from "./db";
import { isOrderStatus, isReviewStatus, type OrderStatus, type ReviewStatus } from "./domain";

type ReviewRow = {
  id: string;
  order_id: string;
  product_id: string;
  merchant_id: string;
  buyer_id: string;
  rating: number;
  comment: string | null;
  status: ReviewStatus;
  created_at: string;
  updated_at: string;
};

type OrderReviewContextRow = {
  id: string;
  buyer_id: string;
  merchant_id: string;
  status: OrderStatus;
  product_id: string | null;
};

type ReviewSummaryRow = {
  count: number;
  average_rating: number | null;
};

export type ReviewRecord = {
  id: string;
  orderId: string;
  productId: string;
  merchantId: string;
  buyerId: string;
  rating: number;
  comment?: string;
  status: ReviewStatus;
  createdAt: string;
  updatedAt: string;
};

export type ReviewSummary = {
  count: number;
  averageRating?: number;
};

export type PublicReview = Pick<ReviewRecord, "comment" | "createdAt" | "rating">;

export function createOrderReview(
  db: AppDatabase,
  input: {
    buyerId: string;
    comment?: string;
    orderId: string;
    rating: number;
  },
): ReviewRecord {
  assertRating(input.rating);
  const comment = optionalComment(input.comment);
  const order = orderReviewContext(db, input.orderId);

  if (order.buyer_id !== input.buyerId) {
    throw new Error("Only the buyer can review this order.");
  }

  if (!["delivered", "completed"].includes(order.status)) {
    throw new Error("Only delivered orders can be reviewed.");
  }

  if (!order.product_id) {
    throw new Error("Order has no item to review.");
  }

  if (reviewForOrder(db, input.orderId)) {
    throw new Error("This order already has a review.");
  }

  const now = new Date().toISOString();
  const id = randomUUID();

  db.prepare(
    `INSERT INTO reviews (
      id, order_id, product_id, merchant_id, buyer_id, rating, comment, status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'published', $8, $9)`,
  ).run(id, order.id, order.product_id, order.merchant_id, order.buyer_id, input.rating, comment, now, now);

  const review = getReview(db, id);
  insertAuditLog(db, {
    actor: { actorType: "user", actorId: input.buyerId },
    action: "review.created",
    entityType: "review",
    entityId: review.id,
    before: null,
    after: review,
  });
  return review;
}

export function getReview(db: AppDatabase, id: string): ReviewRecord {
  const row = db.prepare("SELECT * FROM reviews WHERE id = $1").get(required(id, "Review id")) as ReviewRow | undefined;

  if (!row) {
    throw new Error(`Review not found: ${id}`);
  }

  return mapReview(row);
}

export function reviewForOrder(db: AppDatabase, orderId: string): ReviewRecord | undefined {
  const row = db.prepare("SELECT * FROM reviews WHERE order_id = $1").get(required(orderId, "Order id")) as ReviewRow | undefined;
  return row ? mapReview(row) : undefined;
}

export function reviewSummaryForMerchant(db: AppDatabase, merchantId: string): ReviewSummary {
  return reviewSummary(
    db.prepare("SELECT COUNT(*) AS count, AVG(rating) AS average_rating FROM reviews WHERE merchant_id = $1 AND status = 'published'").get(required(merchantId, "Merchant id")) as
      | ReviewSummaryRow
      | undefined,
  );
}

export function reviewSummaryForProduct(db: AppDatabase, productId: string): ReviewSummary {
  return reviewSummary(
    db.prepare("SELECT COUNT(*) AS count, AVG(rating) AS average_rating FROM reviews WHERE product_id = $1 AND status = 'published'").get(required(productId, "Product id")) as
      | ReviewSummaryRow
      | undefined,
  );
}

export function publicReviewsForMerchant(db: AppDatabase, merchantId: string, limit = 3): PublicReview[] {
  return publicReviews("merchant_id", db, merchantId, limit);
}

export function publicReviewsForProduct(db: AppDatabase, productId: string, limit = 3): PublicReview[] {
  return publicReviews("product_id", db, productId, limit);
}

function publicReviews(column: "merchant_id" | "product_id", db: AppDatabase, id: string, limit: number): PublicReview[] {
  const rows = db
    .prepare(
      `SELECT * FROM reviews
       WHERE ${column} = $1 AND status = 'published' AND comment IS NOT NULL
       ORDER BY created_at DESC, rowid DESC
       LIMIT $2`,
    )
    .all(required(id, "Review target id"), Math.max(0, limit)) as ReviewRow[];

  return rows.map((row) => {
    const review = mapReview(row);
    return { comment: review.comment, createdAt: review.createdAt, rating: review.rating };
  });
}

function orderReviewContext(db: AppDatabase, orderId: string): OrderReviewContextRow {
  const row = db
    .prepare(
      `SELECT
        orders.id,
        orders.buyer_id,
        orders.merchant_id,
        orders.status,
        order_items.product_id
       FROM orders
       LEFT JOIN order_items ON order_items.order_id = orders.id
       WHERE orders.id = $1
       ORDER BY order_items.rowid ASC
       LIMIT 1`,
    )
    .get(required(orderId, "Order id")) as OrderReviewContextRow | undefined;

  if (!row) {
    throw new Error(`Order not found: ${orderId}`);
  }

  if (!isOrderStatus(row.status)) {
    throw new Error(`Invalid order status: ${row.status}`);
  }

  return row;
}

function reviewSummary(row: ReviewSummaryRow | undefined): ReviewSummary {
  const count = row?.count ?? 0;
  return {
    count,
    averageRating: count > 0 && row?.average_rating !== null && row?.average_rating !== undefined ? Math.round(row.average_rating * 10) / 10 : undefined,
  };
}

function mapReview(row: ReviewRow): ReviewRecord {
  if (!isReviewStatus(row.status)) {
    throw new Error(`Invalid review status: ${row.status}`);
  }

  return {
    id: row.id,
    orderId: row.order_id,
    productId: row.product_id,
    merchantId: row.merchant_id,
    buyerId: row.buyer_id,
    rating: row.rating,
    comment: row.comment ?? undefined,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function assertRating(rating: number): void {
  if (!Number.isSafeInteger(rating) || rating < 1 || rating > 5) {
    throw new Error("Review rating must be between 1 and 5.");
  }
}

function optionalComment(value: string | undefined): string | null {
  const trimmed = value?.trim();

  if (!trimmed) {
    return null;
  }

  if (trimmed.length > 500) {
    throw new Error("Review comment must be 500 characters or fewer.");
  }

  return trimmed;
}

function required(value: string | undefined, label: string): string {
  const trimmed = value?.trim();

  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }

  return trimmed;
}
