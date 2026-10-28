import type { AppDatabase } from "../shared/db";

export type SellerAttentionItemKind =
  | "support_request"
  | "return_or_dispute"
  | "delivery_exception"
  | "paid_order"
  | "ready_for_dispatch"
  | "unpaid_reminder"
  | "customer_follow_up"
  | "low_stock";

export type SellerAttentionItem = {
  id: string;
  priority: 1 | 2 | 3 | 4 | 5 | 6;
  kind: SellerAttentionItemKind;
  merchantId: string;
  sourceType: string;
  sourceId: string;
  orderId?: string;
  buyerId?: string;
  title: string;
  description: string;
  href: string;
  occurredAt: string;
  readOnly: true;
  providerSource?: {
    providerId: string;
    externalAccountId: string;
    externalEntityId: string;
    observedAt: string;
    freshUntil: string;
  };
};

export type SellerAttentionSummary = {
  merchantId: string;
  generatedAt: string;
  total: number;
  countsByPriority: Record<1 | 2 | 3 | 4 | 5 | 6, number>;
  items: SellerAttentionItem[];
  sourceStateOnly: true;
};

type AttentionRow = {
  priority: number;
  kind: SellerAttentionItemKind;
  source_type: string;
  source_id: string;
  order_id: string | null;
  buyer_id: string | null;
  title: string;
  description: string;
  href: string;
  occurred_at: string;
};

export async function getSellerAttentionSummary(
  db: AppDatabase,
  input: { merchantId: string; actorUserId: string; limit?: number; now?: string },
): Promise<SellerAttentionSummary> {
  const merchant = await db.queryOne<{ owner_user_id: string }>("SELECT owner_user_id FROM merchants WHERE id = $1", [input.merchantId]);
  if (!merchant || merchant.owner_user_id !== input.actorUserId) throw new Error("Seller attention requires the current merchant owner.");
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 30), 1), 100);
  const rows = await db.query<AttentionRow>(
    `SELECT * FROM (
       SELECT 1 AS priority, 'support_request' AS kind, 'support_case_subject' AS source_type,
              subject.id AS source_id, subject.order_id, subject.requester_user_id AS buyer_id,
              CASE subject.request_type
                WHEN 'change_address' THEN 'Address change needs review'
                WHEN 'reschedule_delivery' THEN 'Delivery reschedule needs review'
                WHEN 'report_delay' THEN 'Buyer reported a delivery delay'
                ELSE 'Buyer needs return help'
              END AS title,
              order_record.order_number || ' is paused for human review. No courier change has been made.' AS description,
              '/seller/orders/' || order_record.order_number AS href,
              subject.created_at AS occurred_at
       FROM support_case_subjects subject
       INNER JOIN orders order_record ON order_record.id = subject.order_id
       INNER JOIN support_cases support_case ON support_case.id = subject.support_case_id
       WHERE order_record.merchant_id = $1 AND subject.status = 'pending' AND support_case.status IN ('open', 'assigned')

       UNION ALL
       SELECT 1, 'return_or_dispute', 'return_case', return_case.id, return_case.order_id, return_case.buyer_id,
              'Return or dispute needs review',
              order_record.order_number || ' has an open ' || return_case.type || ' case.',
              '/seller/orders/' || order_record.order_number, return_case.updated_at
       FROM return_cases return_case
       INNER JOIN orders order_record ON order_record.id = return_case.order_id
       WHERE return_case.merchant_id = $1 AND return_case.status <> 'closed'

       UNION ALL
       SELECT 1, 'delivery_exception', 'shipment', shipment.id, shipment.order_id, order_record.buyer_id,
              'Delivery exception',
              order_record.order_number || ' shipment is ' || shipment.status || '.',
              '/seller/orders/' || order_record.order_number, shipment.updated_at
       FROM shipments shipment
       INNER JOIN orders order_record ON order_record.id = shipment.order_id
       WHERE order_record.merchant_id = $1 AND shipment.status IN ('failed', 'returned')

       UNION ALL
       SELECT 2, 'paid_order', 'order', order_record.id, order_record.id, order_record.buyer_id,
              'Paid order needs action',
              order_record.order_number || ' is paid and waiting for acceptance.',
              '/seller/orders/' || order_record.order_number, order_record.updated_at
       FROM orders order_record
       WHERE order_record.merchant_id = $1 AND order_record.status = 'paid'

       UNION ALL
       SELECT 3, 'ready_for_dispatch', 'order', order_record.id, order_record.id, order_record.buyer_id,
              'Order ready for dispatch',
              order_record.order_number || ' is ready for its existing shipment workflow.',
              '/seller/orders/' || order_record.order_number, order_record.updated_at
       FROM orders order_record
       WHERE order_record.merchant_id = $1 AND order_record.status = 'ready_for_dispatch'

       UNION ALL
       SELECT 4, 'unpaid_reminder', 'order', order_record.id, order_record.id, order_record.buyer_id,
              'Consented payment reminder available',
              order_record.order_number || ' is unpaid and the buyer has checkout-reminder consent.',
              '/seller/customers', order_record.updated_at
       FROM orders order_record
       WHERE order_record.merchant_id = $1 AND order_record.status IN ('awaiting_payment', 'payment_pending')
         AND EXISTS (
           SELECT 1 FROM buyer_notification_consents consent
           WHERE consent.buyer_id = order_record.buyer_id AND consent.purpose = 'checkout_reminder'
             AND consent.channel = 'whatsapp' AND consent.status = 'granted'
         )

       UNION ALL
       SELECT 5, 'customer_follow_up', 'notification_consent', consent.id, NULL, consent.buyer_id,
              'Consented customer follow-up',
              'A customer has an active saved-search or restock permission. Open Customers to choose an approved action.',
              '/seller/customers', consent.updated_at
       FROM buyer_notification_consents consent
       WHERE consent.status = 'granted' AND consent.purpose IN ('restock_alert', 'saved_search_match')
         AND EXISTS (SELECT 1 FROM orders order_record WHERE order_record.merchant_id = $1 AND order_record.buyer_id = consent.buyer_id)

       UNION ALL
       SELECT 6, 'low_stock', 'product_variant', variant.id, NULL, NULL,
              'Low stock: ' || product.title,
              variant.name || ' has ' || CAST(GREATEST(variant.quantity_available - variant.reserved_quantity, 0) AS TEXT) || ' available.',
              '/seller/catalogue', variant.updated_at
       FROM product_variants variant
       INNER JOIN products product ON product.id = variant.product_id
       INNER JOIN stores store ON store.id = product.store_id
       WHERE store.merchant_id = $1 AND product.status = 'published' AND variant.status = 'active'
         AND GREATEST(variant.quantity_available - variant.reserved_quantity, 0) <= 3
     ) attention
     ORDER BY priority, occurred_at, source_id
     LIMIT $2`,
    [input.merchantId, limit],
  );
  const items = rows.map((row): SellerAttentionItem => ({
    id: `${row.kind}:${row.source_id}`,
    priority: assertPriority(row.priority),
    kind: row.kind,
    merchantId: input.merchantId,
    sourceType: row.source_type,
    sourceId: row.source_id,
    ...(row.order_id ? { orderId: row.order_id } : {}),
    ...(row.buyer_id ? { buyerId: row.buyer_id } : {}),
    title: row.title,
    description: row.description,
    href: row.href,
    occurredAt: row.occurred_at,
    readOnly: true,
  }));
  return {
    merchantId: input.merchantId,
    generatedAt: input.now ?? new Date().toISOString(),
    total: items.length,
    countsByPriority: {
      1: items.filter((item) => item.priority === 1).length,
      2: items.filter((item) => item.priority === 2).length,
      3: items.filter((item) => item.priority === 3).length,
      4: items.filter((item) => item.priority === 4).length,
      5: items.filter((item) => item.priority === 5).length,
      6: items.filter((item) => item.priority === 6).length,
    },
    items,
    sourceStateOnly: true,
  };
}

function assertPriority(value: number): 1 | 2 | 3 | 4 | 5 | 6 {
  const priority = Number(value);
  if (![1, 2, 3, 4, 5, 6].includes(priority)) throw new Error(`Invalid seller attention priority: ${value}`);
  return priority as 1 | 2 | 3 | 4 | 5 | 6;
}
