import { insertAuditLogAsync } from "../shared/audit";
import type { AppDatabase } from "../shared/db";
import { createSortableId, isOrderStatus, isReviewStatus, type OrderStatus, type ReviewStatus } from "../shared/domain";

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

export async function createOrderReview(
  db: AppDatabase,
  input: {
    buyerId: string;
    comment?: string;
    orderId: string;
    rating: number;
  },
): Promise<ReviewRecord> {
  assertRating(input.rating);
  const comment = optionalComment(input.comment);
  return await db.transaction(async (transaction) => {
    const order = await orderReviewContext(transaction, input.orderId);

    if (order.buyer_id !== input.buyerId) {
      throw new Error("Only the buyer can review this order.");
    }

    if (!["delivered", "completed"].includes(order.status)) {
      throw new Error("Only delivered orders can be reviewed.");
    }

    if (!order.product_id) {
      throw new Error("Order has no item to review.");
    }

    if (await reviewForOrder(transaction, input.orderId)) {
      throw new Error("This order already has a review.");
    }

    const now = new Date().toISOString();
    const id = createSortableId(new Date(now));
    const inserted = await transaction.execute(
      `INSERT INTO reviews (
        id, order_id, product_id, merchant_id, buyer_id, rating, comment, status, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'published', $8, $9)
      ON CONFLICT (order_id) DO NOTHING`,
      [id, order.id, order.product_id, order.merchant_id, order.buyer_id, input.rating, comment, now, now],
    );

    if (inserted.changes !== 1) {
      throw new Error("This order already has a review.");
    }

    const review = await getReview(transaction, id);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "user", actorId: input.buyerId },
      action: "review.created",
      entityType: "review",
      entityId: review.id,
      before: null,
      after: review,
    });
    return review;
  });
}

export async function getReview(db: AppDatabase, id: string): Promise<ReviewRecord> {
  const row = await db.queryOne<ReviewRow>("SELECT * FROM reviews WHERE id = $1", [required(id, "Review id")]);

  if (!row) {
    throw new Error(`Review not found: ${id}`);
  }

  return mapReview(row);
}

export async function reviewForOrder(db: AppDatabase, orderId: string): Promise<ReviewRecord | undefined> {
  const row = await db.queryOne<ReviewRow>("SELECT * FROM reviews WHERE order_id = $1", [required(orderId, "Order id")]);
  return row ? mapReview(row) : undefined;
}

export async function reviewSummaryForMerchant(db: AppDatabase, merchantId: string): Promise<ReviewSummary> {
  return reviewSummary(
    await db.queryOne<ReviewSummaryRow>("SELECT COUNT(*) AS count, AVG(rating) AS average_rating FROM reviews WHERE merchant_id = $1 AND status = 'published'", [
      required(merchantId, "Merchant id"),
    ]),
  );
}

export async function reviewSummaryForProduct(db: AppDatabase, productId: string): Promise<ReviewSummary> {
  return reviewSummary(
    await db.queryOne<ReviewSummaryRow>("SELECT COUNT(*) AS count, AVG(rating) AS average_rating FROM reviews WHERE product_id = $1 AND status = 'published'", [
      required(productId, "Product id"),
    ]),
  );
}

export async function publicReviewsForMerchant(db: AppDatabase, merchantId: string, limit = 3): Promise<PublicReview[]> {
  return await publicReviews("merchant_id", db, merchantId, limit);
}

export async function publicReviewsForProduct(db: AppDatabase, productId: string, limit = 3): Promise<PublicReview[]> {
  return await publicReviews("product_id", db, productId, limit);
}

async function publicReviews(column: "merchant_id" | "product_id", db: AppDatabase, id: string, limit: number): Promise<PublicReview[]> {
  const rows = await db.query<ReviewRow>(
    `SELECT * FROM reviews
     WHERE ${column} = $1 AND status = 'published' AND comment IS NOT NULL
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [required(id, "Review target id"), Math.max(0, limit)],
  );

  return rows.map((row) => {
    const review = mapReview(row);
    return { comment: review.comment, createdAt: review.createdAt, rating: review.rating };
  });
}

async function orderReviewContext(db: AppDatabase, orderId: string): Promise<OrderReviewContextRow> {
  const row = await db.queryOne<OrderReviewContextRow>(
    `SELECT
      orders.id,
      orders.buyer_id,
      orders.merchant_id,
      orders.status,
      order_items.product_id
     FROM orders
     LEFT JOIN order_items ON order_items.order_id = orders.id
     WHERE orders.id = $1
     ORDER BY order_items.created_at ASC, order_items.id ASC
     LIMIT 1`,
    [required(orderId, "Order id")],
  );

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
