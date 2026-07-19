import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import { recordRetentionEvent } from "./retention";

export type BuyerSavedIntentType = "product" | "search" | "cart";

export type BuyerSavedIntent = {
  id: string;
  buyerId: string;
  intentType: BuyerSavedIntentType;
  label: string;
  productId?: string;
  productVariantId?: string;
  cartId?: string;
  normalizedQuery?: string;
  constraints: Record<string, unknown>;
  snapshot: Record<string, unknown>;
  status: "active" | "removed";
  sourceChannel: string;
  currentlyAvailable: boolean;
  createdAt: string;
  updatedAt: string;
  removedAt?: string;
};

export type NotificationPurpose = "restock_alert" | "price_alert" | "checkout_reminder" | "saved_search_match";

export type NotificationConsent = {
  id: string;
  buyerId: string;
  purpose: NotificationPurpose;
  channel: "whatsapp";
  status: "granted" | "withdrawn";
  quietHoursStart: string;
  quietHoursEnd: string;
  timezone: "Africa/Lagos";
  templateName: string;
  templateVersion: string;
  grantedAt?: string;
  withdrawnAt?: string;
  createdAt: string;
  updatedAt: string;
};

type SavedIntentRow = {
  id: string;
  buyer_id: string;
  intent_type: BuyerSavedIntentType;
  label: string;
  product_id: string | null;
  product_variant_id: string | null;
  cart_id: string | null;
  normalized_query: string | null;
  constraints_json: string;
  snapshot_json: string;
  status: "active" | "removed";
  source_channel: string;
  product_status: string | null;
  variant_status: string | null;
  available_for_sale: number | null;
  cart_status: string | null;
  created_at: string;
  updated_at: string;
  removed_at: string | null;
};

type ConsentRow = {
  id: string;
  buyer_id: string;
  purpose: NotificationPurpose;
  channel: "whatsapp";
  status: "granted" | "withdrawn";
  quiet_hours_start: string;
  quiet_hours_end: string;
  timezone: "Africa/Lagos";
  template_name: string;
  template_version: string;
  granted_at: string | null;
  withdrawn_at: string | null;
  created_at: string;
  updated_at: string;
};

export async function listBuyerSavedIntents(db: AppDatabase, buyerId: string): Promise<BuyerSavedIntent[]> {
  return (await savedIntentRows(db, "intent.buyer_id = $1 AND intent.status = 'active'", [buyerId])).map(mapIntent);
}

export async function saveBuyerIntent(
  db: AppDatabase,
  input:
    | { buyerId: string; intentType: "product"; productId: string; productVariantId?: string; label?: string; targetPrice?: number; sourceChannel?: string }
    | { buyerId: string; intentType: "search"; query: string; constraints?: Record<string, unknown>; label?: string; sourceChannel?: string }
    | { buyerId: string; intentType: "cart"; cartId: string; label?: string; sourceChannel?: string },
): Promise<BuyerSavedIntent> {
  const now = new Date().toISOString();
  const id = randomUUID();
  let productId: string | undefined;
  let productVariantId: string | undefined;
  let cartId: string | undefined;
  let normalizedQuery: string | undefined;
  let constraints: Record<string, unknown> = {};
  let snapshot: Record<string, unknown>;
  let label: string;

  if (input.intentType === "product") {
    const product = await db.queryOne<{ id: string; title: string; status: string; currency: string; variant_id: string | null; price: number | null }>(
      `SELECT product.id, product.title, product.status, product.currency, variant.id AS variant_id, variant.price
       FROM products product
       LEFT JOIN product_variants variant ON variant.product_id = product.id AND ($2::text IS NULL OR variant.id = $2)
       WHERE product.id = $1
       ORDER BY variant.created_at, variant.id LIMIT 1`,
      [input.productId, input.productVariantId ?? null],
    );
    if (!product || product.status !== "published") throw new Error("Only a visible published product can be saved.");
    if (input.productVariantId && product.variant_id !== input.productVariantId) throw new Error("The selected variant is unavailable or does not belong to the product.");
    productId = product.id;
    productVariantId = product.variant_id ?? undefined;
    label = optionalLabel(input.label) ?? product.title;
    constraints = input.targetPrice === undefined ? {} : { targetPrice: nonNegativeInteger(input.targetPrice, "Target price") };
    snapshot = { productId, productVariantId, price: product.price, currency: product.currency };
  } else if (input.intentType === "search") {
    normalizedQuery = normalizeSavedQuery(input.query);
    constraints = safeConstraints(input.constraints ?? {});
    label = optionalLabel(input.label) ?? normalizedQuery;
    snapshot = { normalizedQuery, constraints };
  } else {
    const cart = await db.queryOne<{ id: string; status: string; merchant_id: string; version: number; subtotal: number; currency: string }>(
      "SELECT id, status, merchant_id, version, subtotal, currency FROM carts WHERE id = $1 AND buyer_id = $2",
      [input.cartId, input.buyerId],
    );
    if (!cart || cart.status !== "active") throw new Error("Only the buyer's active cart can be saved.");
    const items = await db.query<{ product_variant_id: string; quantity: number; unit_price: number }>(
      "SELECT product_variant_id, quantity, unit_price FROM cart_items WHERE cart_id = $1 ORDER BY created_at, id",
      [cart.id],
    );
    if (!items.length) throw new Error("An empty cart cannot be saved.");
    cartId = cart.id;
    label = optionalLabel(input.label) ?? "Saved checkout";
    snapshot = { merchantId: cart.merchant_id, cartVersion: Number(cart.version), subtotal: Number(cart.subtotal), currency: cart.currency, items };
  }

  await db.execute(
    `INSERT INTO buyer_saved_intents (
      id, buyer_id, intent_type, label, product_id, product_variant_id, cart_id, normalized_query,
      constraints_json, snapshot_json, status, source_channel, created_at, updated_at, removed_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $12, $13, NULL)`,
    [id, input.buyerId, input.intentType, label!, productId ?? null, productVariantId ?? null, cartId ?? null,
      normalizedQuery ?? null, JSON.stringify(constraints), JSON.stringify(snapshot!), input.sourceChannel ?? "whatsapp", now, now],
  );
  const intent = await getBuyerSavedIntent(db, input.buyerId, id);
  await recordRetentionEvent(db, {
    eventType: "buyer_intent_saved",
    sourceType: "buyer_saved_intent",
    sourceId: id,
    idempotencyKey: `saved-intent:${id}:created`,
    actorUserId: input.buyerId,
    intentId: id,
    cartId,
    properties: { intentType: input.intentType },
  });
  return intent;
}

export async function removeBuyerSavedIntent(db: AppDatabase, buyerId: string, intentId: string): Promise<BuyerSavedIntent> {
  return await db.withAdvisoryLock(`saved-intent:${intentId}`, async () => await db.transaction(async (transaction) => {
    const before = await getBuyerSavedIntent(transaction, buyerId, intentId, true);
    if (before.status === "removed") return before;
    const now = new Date().toISOString();
    const changed = await transaction.execute(
      "UPDATE buyer_saved_intents SET status = 'removed', removed_at = $1, updated_at = $2 WHERE id = $3 AND buyer_id = $4 AND status = 'active'",
      [now, now, intentId, buyerId],
    );
    if (changed.changes !== 1) throw new Error("Saved intent changed before it could be removed.");
    await transaction.execute(
      `UPDATE buyer_notification_deliveries SET status = 'cancelled', updated_at = $1
       WHERE saved_intent_id = $2 AND buyer_id = $3 AND status = 'scheduled'`,
      [now, intentId, buyerId],
    );
    const after = await getBuyerSavedIntent(transaction, buyerId, intentId, true);
    await recordRetentionEvent(transaction, {
      eventType: "buyer_intent_removed",
      sourceType: "buyer_saved_intent",
      sourceId: intentId,
      idempotencyKey: `saved-intent:${intentId}:removed`,
      actorUserId: buyerId,
      intentId,
      properties: { intentType: after.intentType },
    });
    return after;
  }));
}

export async function getBuyerSavedIntent(db: AppDatabase, buyerId: string, id: string, includeRemoved = false): Promise<BuyerSavedIntent> {
  const rows = await savedIntentRows(db, `intent.id = $1 AND intent.buyer_id = $2${includeRemoved ? "" : " AND intent.status = 'active'"}`, [id, buyerId]);
  if (!rows[0]) throw new Error("Saved intent not found for this buyer.");
  return mapIntent(rows[0]);
}

export async function setBuyerNotificationConsent(
  db: AppDatabase,
  input: {
    buyerId: string;
    purpose: NotificationPurpose;
    granted: boolean;
    templateName: string;
    templateVersion: string;
    channel?: "whatsapp";
    now?: string;
  },
): Promise<NotificationConsent> {
  const channel = input.channel ?? "whatsapp";
  const templateName = required(input.templateName, "Approved notification template name");
  const templateVersion = required(input.templateVersion, "Approved notification template version");
  return await db.withAdvisoryLock(`notification-consent:${input.buyerId}:${input.purpose}:${channel}`, async () => await db.transaction(async (transaction) => {
    const now = input.now ?? new Date().toISOString();
    const existing = await transaction.queryOne<ConsentRow>(
      "SELECT * FROM buyer_notification_consents WHERE buyer_id = $1 AND purpose = $2 AND channel = $3",
      [input.buyerId, input.purpose, channel],
    );
    const status = input.granted ? "granted" : "withdrawn";
    if (!existing) {
      const id = randomUUID();
      await transaction.execute(
        `INSERT INTO buyer_notification_consents (
          id, buyer_id, purpose, channel, status, quiet_hours_start, quiet_hours_end, timezone,
          template_name, template_version, granted_at, withdrawn_at, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, '20:00', '08:00', 'Africa/Lagos', $6, $7, $8, $9, $10, $11)`,
        [id, input.buyerId, input.purpose, channel, status, templateName, templateVersion,
          input.granted ? now : null, input.granted ? null : now, now, now],
      );
    } else {
      await transaction.execute(
        `UPDATE buyer_notification_consents SET status = $1, template_name = $2, template_version = $3,
          granted_at = $4, withdrawn_at = $5, updated_at = $6 WHERE id = $7`,
        [status, templateName, templateVersion, input.granted ? now : existing.granted_at,
          input.granted ? null : now, now, existing.id],
      );
      if (!input.granted) {
        await transaction.execute(
          "UPDATE buyer_notification_deliveries SET status = 'cancelled', updated_at = $1 WHERE buyer_id = $2 AND consent_id = $3 AND status = 'scheduled'",
          [now, input.buyerId, existing.id],
        );
      }
    }
    const consent = await notificationConsentForBuyer(transaction, input.buyerId, input.purpose, channel);
    if (!consent) throw new Error("Notification consent could not be saved.");
    await recordRetentionEvent(transaction, {
      eventType: input.granted ? "notification_consent_granted" : "notification_consent_withdrawn",
      sourceType: "notification_consent",
      sourceId: consent.id,
      idempotencyKey: `notification-consent:${consent.id}:${status}:${now}`,
      actorUserId: input.buyerId,
      properties: { purpose: input.purpose, status },
      occurredAt: now,
    });
    return consent;
  }));
}

export async function notificationConsentForBuyer(
  db: AppDatabase,
  buyerId: string,
  purpose: NotificationPurpose,
  channel: "whatsapp" = "whatsapp",
): Promise<NotificationConsent | undefined> {
  const row = await db.queryOne<ConsentRow>(
    "SELECT * FROM buyer_notification_consents WHERE buyer_id = $1 AND purpose = $2 AND channel = $3",
    [buyerId, purpose, channel],
  );
  return row ? mapConsent(row) : undefined;
}

export async function fulfilRetentionPrivacyDeletion(db: AppDatabase, buyerId: string, now = new Date().toISOString()): Promise<void> {
  await db.execute(
    `UPDATE outbox_commands SET status = 'cancelled', error_type = 'PrivacyDeletion',
      error_message = 'Buyer withdrew retention notification state.', updated_at = $1
     WHERE id IN (SELECT outbox_command_id FROM buyer_notification_deliveries WHERE buyer_id = $2 AND outbox_command_id IS NOT NULL)
       AND status = 'pending' AND attempts = 0 AND provider_reference IS NULL`,
    [now, buyerId],
  );
  await db.execute("DELETE FROM buyer_notification_deliveries WHERE buyer_id = $1", [buyerId]);
  await db.execute("DELETE FROM buyer_notification_consents WHERE buyer_id = $1", [buyerId]);
  await db.execute("DELETE FROM buyer_saved_intents WHERE buyer_id = $1", [buyerId]);
}

async function savedIntentRows(db: AppDatabase, where: string, params: unknown[]): Promise<SavedIntentRow[]> {
  return await db.query<SavedIntentRow>(
    `SELECT intent.*,
            product.status AS product_status, variant.status AS variant_status,
            CASE WHEN variant.id IS NULL THEN NULL ELSE GREATEST(variant.quantity_available - variant.reserved_quantity, 0) END AS available_for_sale,
            cart.status AS cart_status
     FROM buyer_saved_intents intent
     LEFT JOIN products product ON product.id = intent.product_id
     LEFT JOIN product_variants variant ON variant.id = intent.product_variant_id
     LEFT JOIN carts cart ON cart.id = intent.cart_id
     WHERE ${where}
     ORDER BY intent.updated_at DESC, intent.id DESC`,
    params,
  );
}

function mapIntent(row: SavedIntentRow): BuyerSavedIntent {
  const currentlyAvailable = row.intent_type === "search"
    || (row.intent_type === "cart" ? row.cart_status === "active" : row.product_status === "published" && (!row.product_variant_id || (row.variant_status === "active" && Number(row.available_for_sale) > 0)));
  return {
    id: row.id,
    buyerId: row.buyer_id,
    intentType: row.intent_type,
    label: row.label,
    ...(row.product_id ? { productId: row.product_id } : {}),
    ...(row.product_variant_id ? { productVariantId: row.product_variant_id } : {}),
    ...(row.cart_id ? { cartId: row.cart_id } : {}),
    ...(row.normalized_query ? { normalizedQuery: row.normalized_query } : {}),
    constraints: JSON.parse(row.constraints_json) as Record<string, unknown>,
    snapshot: JSON.parse(row.snapshot_json) as Record<string, unknown>,
    status: row.status,
    sourceChannel: row.source_channel,
    currentlyAvailable,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.removed_at ? { removedAt: row.removed_at } : {}),
  };
}

function mapConsent(row: ConsentRow): NotificationConsent {
  if (row.timezone !== "Africa/Lagos") throw new Error(`Unsupported notification timezone: ${row.timezone}`);
  return {
    id: row.id,
    buyerId: row.buyer_id,
    purpose: row.purpose,
    channel: row.channel,
    status: row.status,
    quietHoursStart: row.quiet_hours_start,
    quietHoursEnd: row.quiet_hours_end,
    timezone: row.timezone,
    templateName: row.template_name,
    templateVersion: row.template_version,
    ...(row.granted_at ? { grantedAt: row.granted_at } : {}),
    ...(row.withdrawn_at ? { withdrawnAt: row.withdrawn_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeSavedQuery(value: string): string {
  const query = required(value, "Saved search").toLowerCase().replace(/\s+/g, " ");
  if (query.length > 200) throw new Error("Saved search must be 200 characters or fewer.");
  return query;
}

function safeConstraints(input: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set(["category", "minPrice", "maxPrice", "color", "size", "verifiedOnly"]);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key)) throw new Error(`Saved-search constraint is not supported: ${key}`);
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") throw new Error(`Saved-search constraint must be scalar: ${key}`);
    result[key] = value;
  }
  return result;
}

function optionalLabel(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  const label = value.trim();
  if (label.length > 100) throw new Error("Saved intent label must be 100 characters or fewer.");
  return label;
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer in minor units.`);
  return value;
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}
