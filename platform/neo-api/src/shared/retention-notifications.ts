import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import { withLegacyNotificationPolicy } from "./notifications/preferences";
import { enqueueOutboxCommand } from "./durable-queue";
import { notificationConsentForBuyer, type NotificationPurpose } from "./saved-intents";

export type RetentionAlertTrigger = "restock" | "price" | "quote_expiry" | "seller_added_item";

export type NotificationDelivery = {
  id: string;
  buyerId: string;
  savedIntentId?: string;
  consentId: string;
  triggerType: RetentionAlertTrigger;
  triggerReference: string;
  idempotencyKey: string;
  channel: "whatsapp";
  templateName: string;
  templateVersion: string;
  status: "scheduled" | "queued" | "delivered" | "failed" | "reconciling" | "cancelled";
  scheduledFor: string;
  outboxCommandId?: string;
  providerReference?: string;
  outcome: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type RetentionAlertActivation = {
  alertsEnabled: boolean;
  privacyFulfilmentComplete: boolean;
  templateApproved: boolean;
  exactTargetCertified: boolean;
};

export type RetentionAlertFact =
  | { triggerType: "restock"; variantId: string; previousAvailable: number; currentAvailable: number }
  | { triggerType: "price"; variantId: string; previousPrice: number; currentPrice: number; targetPrice?: number }
  | { triggerType: "quote_expiry"; cartId: string; quoteId: string; expiresAt: string }
  | { triggerType: "seller_added_item"; productId: string; normalizedQuery: string; matchedExplicitConstraints: true };

type DeliveryRow = {
  id: string;
  buyer_id: string;
  saved_intent_id: string | null;
  consent_id: string;
  trigger_type: RetentionAlertTrigger;
  trigger_reference: string;
  idempotency_key: string;
  channel: "whatsapp";
  template_name: string;
  template_version: string;
  status: NotificationDelivery["status"];
  scheduled_for: string;
  outbox_command_id: string | null;
  provider_reference: string | null;
  outcome_json: string;
  created_at: string;
  updated_at: string;
};

const PURPOSE_BY_TRIGGER: Record<RetentionAlertTrigger, NotificationPurpose> = {
  restock: "restock_alert",
  price: "price_alert",
  quote_expiry: "checkout_reminder",
  seller_added_item: "saved_search_match",
};

export async function scheduleRetentionAlert(
  db: AppDatabase,
  input: {
    buyerId: string;
    savedIntentId?: string;
    fact: RetentionAlertFact;
    activation: RetentionAlertActivation;
    now?: string;
  },
): Promise<{ delivery?: NotificationDelivery; duplicate: boolean; blockedReasons: string[] }> {
  const blockedReasons = activationBlockers(input.activation);
  if (blockedReasons.length) return { duplicate: false, blockedReasons };
  assertAuthoritativeTransition(input.fact);
  const purpose = PURPOSE_BY_TRIGGER[input.fact.triggerType];
  const consent = await notificationConsentForBuyer(db, input.buyerId, purpose);
  if (!consent || consent.status !== "granted") return { duplicate: false, blockedReasons: ["purpose_specific_consent_missing"] };
  if (input.savedIntentId) {
    const intent = await db.queryOne<{ id: string; buyer_id: string; status: string; intent_type: string; product_variant_id: string | null; cart_id: string | null; normalized_query: string | null }>(
      "SELECT id, buyer_id, status, intent_type, product_variant_id, cart_id, normalized_query FROM buyer_saved_intents WHERE id = $1",
      [input.savedIntentId],
    );
    if (!intent || intent.buyer_id !== input.buyerId || intent.status !== "active") return { duplicate: false, blockedReasons: ["active_owned_intent_missing"] };
    assertIntentMatchesFact(intent, input.fact);
  } else if (input.fact.triggerType !== "quote_expiry") {
    return { duplicate: false, blockedReasons: ["saved_intent_required"] };
  }

  const triggerReference = triggerReferenceFor(input.fact);
  const idempotencyKey = `retention-alert:${input.buyerId}:${input.savedIntentId ?? "checkout"}:${input.fact.triggerType}:${triggerReference}`;
  return await withLegacyNotificationPolicy(db, input.buyerId, async (transaction, blocked) => {
    if (blocked) return { duplicate: false, blockedReasons: ["neo_notification_opt_out"] };
    const existing = await transaction.queryOne<DeliveryRow>("SELECT * FROM buyer_notification_deliveries WHERE idempotency_key = $1", [idempotencyKey]);
    if (existing) return { delivery: mapDelivery(existing), duplicate: true, blockedReasons: [] };
    const now = input.now ?? new Date().toISOString();
    if (input.savedIntentId) {
      const recentIntent = await transaction.queryOne<{ id: string }>(
        `SELECT id FROM buyer_notification_deliveries
         WHERE saved_intent_id = $1 AND status NOT IN ('cancelled', 'failed') AND created_at > $2 LIMIT 1`,
        [input.savedIntentId, new Date(Date.parse(now) - 24 * 60 * 60 * 1000).toISOString()],
      );
      if (recentIntent) return { duplicate: false, blockedReasons: ["intent_24_hour_limit"], delivery: undefined };
    }
    const recentBuyer = await transaction.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM buyer_notification_deliveries
       WHERE buyer_id = $1 AND status NOT IN ('cancelled', 'failed') AND created_at > $2`,
      [input.buyerId, new Date(Date.parse(now) - 7 * 24 * 60 * 60 * 1000).toISOString()],
    );
    if (Number(recentBuyer?.count ?? 0) >= 3) return { duplicate: false, blockedReasons: ["buyer_7_day_limit"], delivery: undefined };

    const scheduledFor = outsideLagosQuietHours(now);
    const id = randomUUID();
    await transaction.execute(
      `INSERT INTO buyer_notification_deliveries (
        id, buyer_id, saved_intent_id, consent_id, trigger_type, trigger_reference, idempotency_key,
        channel, template_name, template_version, status, scheduled_for, outbox_command_id,
        provider_reference, outcome_json, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'whatsapp', $8, $9, 'scheduled', $10, NULL, NULL, $11, $12, $13)`,
      [id, input.buyerId, input.savedIntentId ?? null, consent.id, input.fact.triggerType, triggerReference,
        idempotencyKey, consent.templateName, consent.templateVersion, scheduledFor,
        JSON.stringify({ eligibility: "consented", purpose, frequencyPolicy: "neo-retention-v1" }), now, now],
    );
    return { delivery: await getNotificationDelivery(transaction, id), duplicate: false, blockedReasons: [] };
  });
}

export async function queueDueRetentionAlert(
  db: AppDatabase,
  input: { deliveryId: string; provider: string; activation: RetentionAlertActivation; now?: string },
): Promise<{ delivery: NotificationDelivery; duplicate: boolean }> {
  const blockers = activationBlockers(input.activation);
  if (blockers.length) throw new Error(`Retention alert delivery is blocked: ${blockers.join(", ")}.`);
  const initial = await getNotificationDelivery(db, input.deliveryId);
  return await withLegacyNotificationPolicy(db, initial.buyerId, async (transaction, blocked) => {
    const before = await getNotificationDelivery(transaction, input.deliveryId);
    if (blocked) return { delivery: before, duplicate: before.status !== "scheduled" };
    if (before.status === "queued") return { delivery: before, duplicate: true };
    if (before.status === "cancelled") return { delivery: before, duplicate: true };
    if (before.status !== "scheduled") throw new Error("Only a scheduled retention alert can be queued.");
    const now = input.now ?? new Date().toISOString();
    if (Date.parse(before.scheduledFor) > Date.parse(now)) throw new Error("Retention alert is still inside quiet hours or not yet due.");
    const consent = await notificationConsentForBuyer(transaction, before.buyerId, PURPOSE_BY_TRIGGER[before.triggerType]);
    if (!consent || consent.id !== before.consentId || consent.status !== "granted") {
      await transaction.execute("UPDATE buyer_notification_deliveries SET status = 'cancelled', updated_at = $1 WHERE id = $2 AND status = 'scheduled'", [now, before.id]);
      return { delivery: await getNotificationDelivery(transaction, before.id), duplicate: false };
    }
    if (consent.templateName !== before.templateName || consent.templateVersion !== before.templateVersion) throw new Error("The approved template version changed before delivery; reschedule from current consent.");
    const user = await transaction.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE id = $1", [before.buyerId]);
    if (!user) throw new Error("Notification buyer no longer exists.");
    const { command, duplicate } = await enqueueOutboxCommand(transaction, {
      commandType: "whatsapp_send",
      aggregateType: "retention_notification",
      aggregateId: before.buyerId,
      payload: {
        message: {
          toPhoneNumber: user.phone_number,
          messageType: "template",
          template: { name: before.templateName, languageCode: "en" },
        },
        sourceEventId: before.idempotencyKey,
      },
      idempotencyKey: `notification:${before.idempotencyKey}`,
      orderingSequence: 0,
      provider: required(input.provider, "WhatsApp provider"),
      now,
    });
    await transaction.execute(
      "UPDATE buyer_notification_deliveries SET status = 'queued', outbox_command_id = $1, updated_at = $2 WHERE id = $3 AND status = 'scheduled'",
      [command.id, now, before.id],
    );
    return { delivery: await getNotificationDelivery(transaction, before.id), duplicate };
  });
}

export async function getNotificationDelivery(db: AppDatabase, id: string): Promise<NotificationDelivery> {
  const row = await db.queryOne<DeliveryRow>("SELECT * FROM buyer_notification_deliveries WHERE id = $1", [id]);
  if (!row) throw new Error(`Notification delivery not found: ${id}`);
  return mapDelivery(row);
}

function assertAuthoritativeTransition(fact: RetentionAlertFact): void {
  if (fact.triggerType === "restock" && !(fact.previousAvailable <= 0 && fact.currentAvailable > 0)) throw new Error("Restock alerts require an unavailable-to-available inventory transition.");
  if (fact.triggerType === "price") {
    const reachedTarget = fact.targetPrice !== undefined && fact.previousPrice > fact.targetPrice && fact.currentPrice <= fact.targetPrice;
    const dropped = fact.targetPrice === undefined && fact.currentPrice < fact.previousPrice;
    if (!reachedTarget && !dropped) throw new Error("Price alerts require a target crossing or a price drop below the saved snapshot.");
  }
  if (fact.triggerType === "quote_expiry" && Date.parse(fact.expiresAt) <= 0) throw new Error("Quote-expiry alerts require a valid quote expiry.");
  if (fact.triggerType === "seller_added_item" && fact.matchedExplicitConstraints !== true) throw new Error("Saved-search alerts require an explicit constraint match.");
}

function assertIntentMatchesFact(
  intent: { intent_type: string; product_variant_id: string | null; cart_id: string | null; normalized_query: string | null },
  fact: RetentionAlertFact,
): void {
  if ((fact.triggerType === "restock" || fact.triggerType === "price") && (intent.intent_type !== "product" || intent.product_variant_id !== fact.variantId)) {
    throw new Error("The inventory or price transition does not match the saved product variant.");
  }
  if (fact.triggerType === "quote_expiry" && (intent.intent_type !== "cart" || intent.cart_id !== fact.cartId)) throw new Error("The expiring quote does not match the saved cart.");
  if (fact.triggerType === "seller_added_item" && (intent.intent_type !== "search" || intent.normalized_query !== fact.normalizedQuery)) throw new Error("The new product does not match the exact saved search.");
}

function activationBlockers(activation: RetentionAlertActivation): string[] {
  return [
    !activation.alertsEnabled ? "feature_disabled" : undefined,
    !activation.privacyFulfilmentComplete ? "privacy_fulfilment_incomplete" : undefined,
    !activation.templateApproved ? "template_not_approved" : undefined,
    !activation.exactTargetCertified ? "exact_target_not_certified" : undefined,
  ].filter((reason): reason is string => Boolean(reason));
}

function outsideLagosQuietHours(now: string): string {
  const current = new Date(now);
  if (Number.isNaN(current.getTime())) throw new Error("Notification scheduling time is invalid.");
  const lagos = new Date(current.getTime() + 60 * 60 * 1000);
  const hour = lagos.getUTCHours();
  if (hour >= 20) {
    lagos.setUTCDate(lagos.getUTCDate() + 1);
    lagos.setUTCHours(8, 0, 0, 0);
    return new Date(lagos.getTime() - 60 * 60 * 1000).toISOString();
  }
  if (hour < 8) {
    lagos.setUTCHours(8, 0, 0, 0);
    return new Date(lagos.getTime() - 60 * 60 * 1000).toISOString();
  }
  return current.toISOString();
}

function triggerReferenceFor(fact: RetentionAlertFact): string {
  if (fact.triggerType === "restock") return `${fact.variantId}:${fact.previousAvailable}:${fact.currentAvailable}`;
  if (fact.triggerType === "price") return `${fact.variantId}:${fact.previousPrice}:${fact.currentPrice}:${fact.targetPrice ?? "drop"}`;
  if (fact.triggerType === "quote_expiry") return `${fact.quoteId}:${fact.expiresAt}`;
  return `${fact.productId}:${fact.normalizedQuery}`;
}

function mapDelivery(row: DeliveryRow): NotificationDelivery {
  return {
    id: row.id,
    buyerId: row.buyer_id,
    ...(row.saved_intent_id ? { savedIntentId: row.saved_intent_id } : {}),
    consentId: row.consent_id,
    triggerType: row.trigger_type,
    triggerReference: row.trigger_reference,
    idempotencyKey: row.idempotency_key,
    channel: row.channel,
    templateName: row.template_name,
    templateVersion: row.template_version,
    status: row.status,
    scheduledFor: row.scheduled_for,
    ...(row.outbox_command_id ? { outboxCommandId: row.outbox_command_id } : {}),
    ...(row.provider_reference ? { providerReference: row.provider_reference } : {}),
    outcome: JSON.parse(row.outcome_json) as Record<string, unknown>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}
