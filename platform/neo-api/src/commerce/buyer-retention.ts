import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { Currency, OrderStatus } from "../shared/domain";
import { orderPaymentPriority } from "../shared/finance/extra-payments";
import { getOrder, replaceActiveBuyerCart, type CartRecord } from "./orders";
import { recordRetentionEvent } from "../shared/retention";
import { openSupportCase, type SupportCaseRecord } from "../shared/support";

export type BuyerOrderSummary = {
  orderId: string;
  orderNumber: string;
  merchantId: string;
  storeId: string;
  merchantName: string;
  status: OrderStatus;
  paymentStatus?: string;
  shipmentStatus?: string;
  total: number;
  currency: Currency;
  itemTitles: string[];
  itemCount: number;
  createdAt: string;
  updatedAt: string;
};

export type BuyerOrderLookupResolution =
  | { status: "selected"; order: BuyerOrderSummary; matches: BuyerOrderSummary[] }
  | { status: "ambiguous"; matches: BuyerOrderSummary[] }
  | { status: "none"; matches: [] };

const ORDER_LOOKUP_STOP_WORDS = new Set([
  "a", "an", "and", "are", "been", "check", "did", "do", "for", "go", "has", "have", "i", "is", "it",
  "item", "items", "latest", "me", "my", "of", "order", "ordered", "please", "processed", "purchase", "purchased",
  "status", "the", "through", "to", "track", "tracking", "want", "was", "we", "what", "where", "with", "you",
]);

export function resolveBuyerOrderFromText(orders: BuyerOrderSummary[], text: string): BuyerOrderLookupResolution {
  const queryTokens = lookupTokens(text).filter((token) => !ORDER_LOOKUP_STOP_WORDS.has(token));
  if (!queryTokens.length) {
    const latest = orders[0];
    if (!latest) return { status: "none", matches: [] };
    if (orders[1]?.createdAt === latest.createdAt) return { status: "ambiguous", matches: orders.slice(0, 10) };
    return { status: "selected", order: latest, matches: [latest] };
  }

  const scored = orders.map((order) => {
    const itemTokens = new Set(order.itemTitles.flatMap(lookupTokens));
    const score = queryTokens.filter((token) => itemTokens.has(token)).length;
    return { order, score };
  }).filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score || Date.parse(right.order.createdAt) - Date.parse(left.order.createdAt));
  if (!scored.length) return { status: "none", matches: [] };
  const bestScore = scored[0]!.score;
  const matches = scored.filter((candidate) => candidate.score === bestScore).map((candidate) => candidate.order);
  return matches.length === 1
    ? { status: "selected", order: matches[0]!, matches }
    : { status: "ambiguous", matches };
}

function lookupTokens(value: string): string[] {
  return value.toLowerCase().replaceAll(/[’']/g, "").replaceAll(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter((token) => token.length > 1);
}

export type ReorderItemBlocker =
  | "product_deleted"
  | "variant_deleted"
  | "seller_unavailable"
  | "product_unpublished"
  | "variant_inactive"
  | "insufficient_stock";

export type ReorderCandidateItem = {
  orderItemId: string;
  productId: string;
  productVariantId: string;
  title: string;
  quantity: number;
  previousUnitPrice: number;
  currentUnitPrice?: number;
  currency: Currency;
  availableQuantity: number;
  priceChanged: boolean;
  blockers: ReorderItemBlocker[];
};

export type ReorderCandidate = {
  resolution: "selected" | "ambiguous" | "none";
  order?: BuyerOrderSummary;
  recentOrders: BuyerOrderSummary[];
  items: ReorderCandidateItem[];
  candidateToken?: string;
  previouslyOwnedAddressId?: string;
  requiresBuyerChoice: boolean;
};

export type SupportCaseSubjectType = "change_address" | "reschedule_delivery" | "report_delay" | "return_help";

export type SupportCaseSubject = {
  id: string;
  supportCaseId: string;
  requesterUserId: string;
  orderId: string;
  requestType: SupportCaseSubjectType;
  status: "pending" | "resolved" | "cancelled";
  idempotencyKey: string;
  details: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
};

type BuyerOrderRow = {
  id: string;
  order_number: string;
  merchant_id: string;
  store_id: string;
  merchant_name: string;
  status: OrderStatus;
  payment_status: string | null;
  shipment_status: string | null;
  total: number;
  currency: Currency;
  item_titles_json: string;
  item_count: number;
  created_at: string;
  updated_at: string;
};

type ReorderItemRow = {
  order_item_id: string;
  product_id: string;
  product_variant_id: string;
  title_snapshot: string;
  quantity: number;
  previous_price: number;
  currency: Currency;
  product_exists: number;
  variant_exists: number;
  product_status: string | null;
  variant_status: string | null;
  current_price: number | null;
  quantity_available: number | null;
  reserved_quantity: number | null;
  merchant_status: string | null;
  store_status: string | null;
};

type SubjectRow = {
  id: string;
  support_case_id: string;
  requester_user_id: string;
  order_id: string;
  request_type: SupportCaseSubjectType;
  status: "pending" | "resolved" | "cancelled";
  idempotency_key: string;
  details_json: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
};

export async function listBuyerOrders(db: AppDatabase, buyerId: string, limit = 5): Promise<BuyerOrderSummary[]> {
  const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 20);
  const rows = await db.query<BuyerOrderRow>(
    `SELECT order_record.id, order_record.order_number, order_record.merchant_id, order_record.store_id,
            merchant.business_name AS merchant_name, order_record.status,
            (SELECT payment.status FROM payments payment WHERE payment.order_id = order_record.id ORDER BY ${orderPaymentPriority("payment")} LIMIT 1) AS payment_status,
            (SELECT shipment.status FROM shipments shipment WHERE shipment.order_id = order_record.id ORDER BY shipment.created_at DESC, shipment.id DESC LIMIT 1) AS shipment_status,
            order_record.total, order_record.currency,
            COALESCE((SELECT json_agg(item.title_snapshot ORDER BY item.created_at, item.id)::text FROM order_items item WHERE item.order_id = order_record.id), '[]') AS item_titles_json,
            COALESCE((SELECT SUM(item.quantity) FROM order_items item WHERE item.order_id = order_record.id), 0) AS item_count,
            order_record.created_at, order_record.updated_at
     FROM orders order_record
     INNER JOIN merchants merchant ON merchant.id = order_record.merchant_id
     WHERE order_record.buyer_id = $1
     ORDER BY order_record.created_at DESC, order_record.id DESC
     LIMIT $2`,
    [buyerId, boundedLimit],
  );
  return rows.map(mapBuyerOrder);
}

export async function getReorderCandidate(
  db: AppDatabase,
  input: { buyerId: string; orderId?: string },
): Promise<ReorderCandidate> {
  const recentOrders = await listBuyerOrders(db, input.buyerId, 5);
  let selected: BuyerOrderSummary | undefined;
  if (input.orderId) {
    selected = recentOrders.find((order) => order.orderId === input.orderId);
    if (!selected) {
      const owned = await db.queryOne<{ id: string }>("SELECT id FROM orders WHERE id = $1 AND buyer_id = $2", [input.orderId, input.buyerId]);
      if (!owned) throw new Error("The selected order does not belong to this buyer.");
      selected = (await listBuyerOrdersByIds(db, input.buyerId, [owned.id]))[0];
    }
  } else {
    const eligible = recentOrders.filter(isQualifiedReorderOrder);
    if (eligible.length === 1 || (eligible[0] && eligible[1] && eligible[0].createdAt !== eligible[1].createdAt)) selected = eligible[0];
  }
  if (!selected) {
    return { resolution: recentOrders.length ? "ambiguous" : "none", recentOrders, items: [], requiresBuyerChoice: recentOrders.length > 0 };
  }
  if (!isQualifiedReorderOrder(selected)) throw new Error("Only a provider-confirmed, non-refunded purchase can be reordered.");

  const rows = await db.query<ReorderItemRow>(
    `SELECT item.id AS order_item_id, item.product_id, item.product_variant_id, item.title_snapshot,
            item.quantity, item.price_snapshot AS previous_price, order_record.currency,
            CASE WHEN product.id IS NULL THEN 0 ELSE 1 END AS product_exists,
            CASE WHEN variant.id IS NULL THEN 0 ELSE 1 END AS variant_exists,
            product.status AS product_status, variant.status AS variant_status, variant.price AS current_price,
            variant.quantity_available, variant.reserved_quantity, merchant.status AS merchant_status, store.status AS store_status
     FROM order_items item
     INNER JOIN orders order_record ON order_record.id = item.order_id
     LEFT JOIN products product ON product.id = item.product_id
     LEFT JOIN product_variants variant ON variant.id = item.product_variant_id AND variant.product_id = item.product_id
     LEFT JOIN stores store ON store.id = product.store_id AND store.id = order_record.store_id
     LEFT JOIN merchants merchant ON merchant.id = store.merchant_id AND merchant.id = order_record.merchant_id
     WHERE item.order_id = $1 AND order_record.buyer_id = $2
     ORDER BY item.created_at, item.id`,
    [selected.orderId, input.buyerId],
  );
  const items = rows.map(mapReorderItem);
  const address = await db.queryOne<{ id: string }>(
    `SELECT address.id FROM orders order_record
     INNER JOIN addresses address ON address.id = order_record.delivery_address_id AND address.user_id = order_record.buyer_id
     WHERE order_record.id = $1 AND order_record.buyer_id = $2`,
    [selected.orderId, input.buyerId],
  );
  return {
    resolution: "selected",
    order: selected,
    recentOrders,
    items,
    candidateToken: candidateToken(selected, items),
    ...(address ? { previouslyOwnedAddressId: address.id } : {}),
    requiresBuyerChoice: items.some((item) => item.blockers.length > 0 || item.priceChanged),
  };
}

export async function createReorderCart(
  db: AppDatabase,
  input: {
    buyerId: string;
    orderId: string;
    candidateToken: string;
    acceptPriceChanges?: boolean;
    excludedOrderItemIds?: string[];
  },
): Promise<{ cart: CartRecord; candidate: ReorderCandidate; replayed: boolean }> {
  return await db.withAdvisoryLock(`reorder:${input.buyerId}:${input.orderId}`, async () => {
    const candidate = await getReorderCandidate(db, { buyerId: input.buyerId, orderId: input.orderId });
    if (!candidate.order || candidate.candidateToken !== input.candidateToken) throw new Error("The reorder candidate changed. Review the current price and availability before continuing.");
    const exclusions = new Set(input.excludedOrderItemIds ?? []);
    for (const exclusion of exclusions) {
      if (!candidate.items.some((item) => item.orderItemId === exclusion)) throw new Error("A reduced reorder may exclude only items from the selected order.");
    }
    const blocked = candidate.items.filter((item) => item.blockers.length > 0 && !exclusions.has(item.orderItemId));
    if (blocked.length) throw new Error("Unavailable reorder items must be explicitly excluded before a reduced cart can be created.");
    const changedPrices = candidate.items.filter((item) => item.priceChanged && !exclusions.has(item.orderItemId));
    if (changedPrices.length && input.acceptPriceChanges !== true) throw new Error("Current price changes must be explicitly accepted before creating the reorder cart.");
    const included = candidate.items.filter((item) => !exclusions.has(item.orderItemId));
    if (!included.length) throw new Error("A reorder cart must keep at least one available item.");
    if (included.some((item) => item.blockers.length > 0 || item.currentUnitPrice === undefined)) throw new Error("Every included reorder item must be currently available.");

    const cart = await replaceActiveBuyerCart(db, {
      buyerId: input.buyerId,
      merchantId: candidate.order.merchantId,
      sourceChannel: "whatsapp",
      items: included.map((item) => ({ productVariantId: item.productVariantId, quantity: item.quantity })),
    });
    const event = await recordRetentionEvent(db, {
      eventType: "reorder_cart_created",
      sourceType: "order",
      sourceId: input.orderId,
      idempotencyKey: `reorder-cart:${input.buyerId}:${input.orderId}:${input.candidateToken}:${[...exclusions].sort().join(",")}`,
      actorUserId: input.buyerId,
      merchantId: candidate.order.merchantId,
      orderId: input.orderId,
      cartId: cart.id,
      properties: { itemCount: included.length, reduced: exclusions.size > 0, priceChangesAccepted: changedPrices.length > 0 },
    });
    return { cart, candidate, replayed: event.duplicate };
  });
}

export async function requestOrderSupportSubject(
  db: AppDatabase,
  input: {
    chatSessionId: string;
    buyerId: string;
    orderId: string;
    requestType: SupportCaseSubjectType;
    idempotencyKey: string;
    details?: Record<string, unknown>;
    messageEventId?: string;
  },
): Promise<{ supportCase: SupportCaseRecord; subject: SupportCaseSubject; duplicate: boolean; courierContacted: false }> {
  const order = await getOrder(db, input.orderId);
  if (order.buyerId !== input.buyerId) throw new Error("The selected order does not belong to this buyer.");
  const opened = await openSupportCase(db, {
    chatSessionId: input.chatSessionId,
    requesterUserId: input.buyerId,
    reason: supportReason(input.requestType, order.orderNumber),
    severity: input.requestType === "report_delay" ? "high" : "normal",
    automationScope: "subject",
    messageEventId: input.messageEventId,
  });
  const result = await db.withAdvisoryLock(`support-subject:${input.buyerId}:${input.orderId}:${input.requestType}`, async () => await db.transaction(async (transaction) => {
    const existing = await transaction.queryOne<SubjectRow>(
      "SELECT * FROM support_case_subjects WHERE requester_user_id = $1 AND order_id = $2 AND request_type = $3 AND status = 'pending'",
      [input.buyerId, input.orderId, input.requestType],
    );
    if (existing) return { subject: mapSubject(existing), duplicate: true };
    const now = new Date().toISOString();
    const id = randomUUID();
    await transaction.execute(
      `INSERT INTO support_case_subjects (
        id, support_case_id, requester_user_id, order_id, request_type, status,
        idempotency_key, details_json, created_at, updated_at, resolved_at
      ) VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, NULL)`,
      [id, opened.supportCase.id, input.buyerId, input.orderId, input.requestType,
        required(input.idempotencyKey, "Support request idempotency key"), JSON.stringify(input.details ?? {}), now, now],
    );
    return { subject: mapSubject((await transaction.queryOne<SubjectRow>("SELECT * FROM support_case_subjects WHERE id = $1", [id]))!), duplicate: false };
  }));
  await recordRetentionEvent(db, {
    eventType: "post_purchase_support_requested",
    sourceType: "support_case_subject",
    sourceId: result.subject.id,
    idempotencyKey: `retention:${result.subject.id}:requested`,
    actorUserId: input.buyerId,
    merchantId: order.merchantId,
    orderId: order.id,
    properties: { requestType: input.requestType },
  });
  return { supportCase: opened.supportCase, ...result, courierContacted: false };
}

export async function supportSubjectsForCase(db: AppDatabase, supportCaseId: string): Promise<SupportCaseSubject[]> {
  return (await db.query<SubjectRow>(
    "SELECT * FROM support_case_subjects WHERE support_case_id = $1 ORDER BY created_at, id",
    [supportCaseId],
  )).map(mapSubject);
}

function isQualifiedReorderOrder(order: BuyerOrderSummary): boolean {
  return order.paymentStatus === "confirmed" && !["cancelled", "refund_requested", "refunded", "disputed"].includes(order.status);
}

async function listBuyerOrdersByIds(db: AppDatabase, buyerId: string, ids: string[]): Promise<BuyerOrderSummary[]> {
  if (!ids.length) return [];
  const row = await db.queryOne<BuyerOrderRow>(
    `SELECT order_record.id, order_record.order_number, order_record.merchant_id, order_record.store_id,
            merchant.business_name AS merchant_name, order_record.status,
            (SELECT payment.status FROM payments payment WHERE payment.order_id = order_record.id ORDER BY ${orderPaymentPriority("payment")} LIMIT 1) AS payment_status,
            (SELECT shipment.status FROM shipments shipment WHERE shipment.order_id = order_record.id ORDER BY shipment.created_at DESC, shipment.id DESC LIMIT 1) AS shipment_status,
            order_record.total, order_record.currency,
            COALESCE((SELECT json_agg(item.title_snapshot ORDER BY item.created_at, item.id)::text FROM order_items item WHERE item.order_id = order_record.id), '[]') AS item_titles_json,
            COALESCE((SELECT SUM(item.quantity) FROM order_items item WHERE item.order_id = order_record.id), 0) AS item_count,
            order_record.created_at, order_record.updated_at
     FROM orders order_record INNER JOIN merchants merchant ON merchant.id = order_record.merchant_id
     WHERE order_record.buyer_id = $1 AND order_record.id = $2`,
    [buyerId, ids[0]],
  );
  return row ? [mapBuyerOrder(row)] : [];
}

function mapBuyerOrder(row: BuyerOrderRow): BuyerOrderSummary {
  return {
    orderId: row.id,
    orderNumber: row.order_number,
    merchantId: row.merchant_id,
    storeId: row.store_id,
    merchantName: row.merchant_name,
    status: row.status,
    ...(row.payment_status ? { paymentStatus: row.payment_status } : {}),
    ...(row.shipment_status ? { shipmentStatus: row.shipment_status } : {}),
    total: Number(row.total),
    currency: row.currency,
    itemTitles: JSON.parse(row.item_titles_json) as string[],
    itemCount: Number(row.item_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapReorderItem(row: ReorderItemRow): ReorderCandidateItem {
  const blockers: ReorderItemBlocker[] = [];
  if (!Number(row.product_exists)) blockers.push("product_deleted");
  else if (row.product_status !== "published") blockers.push("product_unpublished");
  if (!Number(row.variant_exists)) blockers.push("variant_deleted");
  else if (row.variant_status !== "active") blockers.push("variant_inactive");
  if (row.merchant_status !== "active" || row.store_status !== "active") blockers.push("seller_unavailable");
  const available = Math.max(0, Number(row.quantity_available ?? 0) - Number(row.reserved_quantity ?? 0));
  if (Number(row.variant_exists) && available < Number(row.quantity)) blockers.push("insufficient_stock");
  return {
    orderItemId: row.order_item_id,
    productId: row.product_id,
    productVariantId: row.product_variant_id,
    title: row.title_snapshot,
    quantity: Number(row.quantity),
    previousUnitPrice: Number(row.previous_price),
    ...(row.current_price === null ? {} : { currentUnitPrice: Number(row.current_price) }),
    currency: row.currency,
    availableQuantity: available,
    priceChanged: row.current_price !== null && Number(row.current_price) !== Number(row.previous_price),
    blockers: [...new Set(blockers)],
  };
}

function candidateToken(order: BuyerOrderSummary, items: ReorderCandidateItem[]): string {
  return createHash("sha256").update(JSON.stringify({ orderId: order.orderId, updatedAt: order.updatedAt, items })).digest("hex");
}

function mapSubject(row: SubjectRow): SupportCaseSubject {
  return {
    id: row.id,
    supportCaseId: row.support_case_id,
    requesterUserId: row.requester_user_id,
    orderId: row.order_id,
    requestType: row.request_type,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    details: JSON.parse(row.details_json) as Record<string, unknown>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
  };
}

function supportReason(type: SupportCaseSubjectType, orderNumber: string): string {
  const labels: Record<SupportCaseSubjectType, string> = {
    change_address: "Address change request",
    reschedule_delivery: "Delivery rescheduling request",
    report_delay: "Delivery delay report",
    return_help: "Return or refund help",
  };
  return `${labels[type]} for ${orderNumber}. No courier or order record was changed automatically.`;
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}
