import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";

export type RetentionEvent = {
  id: string;
  eventType: string;
  eventVersion: number;
  sourceType: string;
  sourceId: string;
  idempotencyKey: string;
  actorUserId?: string;
  merchantId?: string;
  orderId?: string;
  cartId?: string;
  intentId?: string;
  properties: Record<string, unknown>;
  occurredAt: string;
  createdAt: string;
};

type RetentionEventRow = {
  id: string;
  event_type: string;
  event_version: number;
  source_type: string;
  source_id: string;
  idempotency_key: string;
  actor_user_id: string | null;
  merchant_id: string | null;
  order_id: string | null;
  cart_id: string | null;
  intent_id: string | null;
  properties_json: string;
  occurred_at: string;
  created_at: string;
};

const UNSAFE_PROPERTY_KEY = /(?:phone|email|address|name|nin|bvn|account|token|secret|credential|message|transcript)/i;

export async function recordRetentionEvent(
  db: AppDatabase,
  input: {
    eventType: string;
    sourceType: string;
    sourceId: string;
    idempotencyKey: string;
    actorUserId?: string;
    merchantId?: string;
    orderId?: string;
    cartId?: string;
    intentId?: string;
    eventVersion?: number;
    properties?: Record<string, unknown>;
    occurredAt?: string;
  },
): Promise<{ event: RetentionEvent; duplicate: boolean }> {
  const properties = input.properties ?? {};
  assertSafeProperties(properties);
  const existing = await retentionEventByKey(db, input.idempotencyKey);
  if (existing) return { event: existing, duplicate: true };
  const now = new Date().toISOString();
  const id = randomUUID();
  try {
    await db.execute(
      `INSERT INTO commerce_retention_events (
        id, event_type, event_version, source_type, source_id, idempotency_key,
        actor_user_id, merchant_id, order_id, cart_id, intent_id, properties_json, occurred_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [id, required(input.eventType, "Retention event type"), input.eventVersion ?? 1,
        required(input.sourceType, "Retention source type"), required(input.sourceId, "Retention source id"),
        required(input.idempotencyKey, "Retention idempotency key"), input.actorUserId ?? null,
        input.merchantId ?? null, input.orderId ?? null, input.cartId ?? null, input.intentId ?? null,
        JSON.stringify(properties), input.occurredAt ?? now, now],
    );
    return { event: await getRetentionEvent(db, id), duplicate: false };
  } catch (error) {
    const duplicate = await retentionEventByKey(db, input.idempotencyKey);
    if (duplicate) return { event: duplicate, duplicate: true };
    throw error;
  }
}

export async function getRetentionEvent(db: AppDatabase, id: string): Promise<RetentionEvent> {
  const row = await db.queryOne<RetentionEventRow>("SELECT * FROM commerce_retention_events WHERE id = $1", [id]);
  if (!row) throw new Error(`Retention event not found: ${id}`);
  return mapRetentionEvent(row);
}

export async function retentionEventsForActor(db: AppDatabase, actorUserId: string): Promise<RetentionEvent[]> {
  return (await db.query<RetentionEventRow>(
    "SELECT * FROM commerce_retention_events WHERE actor_user_id = $1 ORDER BY occurred_at, id",
    [actorUserId],
  )).map(mapRetentionEvent);
}

async function retentionEventByKey(db: AppDatabase, idempotencyKey: string): Promise<RetentionEvent | undefined> {
  const row = await db.queryOne<RetentionEventRow>("SELECT * FROM commerce_retention_events WHERE idempotency_key = $1", [idempotencyKey]);
  return row ? mapRetentionEvent(row) : undefined;
}

function mapRetentionEvent(row: RetentionEventRow): RetentionEvent {
  return {
    id: row.id,
    eventType: row.event_type,
    eventVersion: Number(row.event_version),
    sourceType: row.source_type,
    sourceId: row.source_id,
    idempotencyKey: row.idempotency_key,
    ...(row.actor_user_id ? { actorUserId: row.actor_user_id } : {}),
    ...(row.merchant_id ? { merchantId: row.merchant_id } : {}),
    ...(row.order_id ? { orderId: row.order_id } : {}),
    ...(row.cart_id ? { cartId: row.cart_id } : {}),
    ...(row.intent_id ? { intentId: row.intent_id } : {}),
    properties: JSON.parse(row.properties_json) as Record<string, unknown>,
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
  };
}

function assertSafeProperties(properties: Record<string, unknown>, path = "properties"): void {
  for (const [key, value] of Object.entries(properties)) {
    if (UNSAFE_PROPERTY_KEY.test(key)) throw new Error(`Retention ${path}.${key} is not an allowed safe property.`);
    if (value && typeof value === "object" && !Array.isArray(value)) assertSafeProperties(value as Record<string, unknown>, `${path}.${key}`);
  }
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}
