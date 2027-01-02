import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import { notificationRouteBinding, withLegacyNotificationPolicy } from "./notifications/preferences";
import { enqueueOutboxCommand, getOutboxCommand, resolveOutboxReconciliation } from "./durable-queue";
import type { ChannelRoute, ChannelRouteDirectory } from "./platform/channel-routing";
import type { MetaWhatsAppStatusReceipt } from "./whatsapp-provider";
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

/**
 * The last check before a queued alert reaches the provider, and the record that it is about to. It sends only
 * on positive evidence: deleting a saved search or consent also deletes the delivery, while the queued command
 * survives, and an earlier attempt without proof of non-delivery is never repeated.
 */
export async function claimRetentionSend(db: AppDatabase, command: {
  id: string; aggregateId: string; idempotencyKey: string;
  payload: { message: { toPhoneNumber: string; template?: { name: string } } };
}): Promise<string | undefined> {
  const token = randomUUID();
  // One statement, so a delivery deleted, cancelled or claimed meanwhile cannot be marked or sent. A proven
  // failure that an operator replays keeps 'reconciling' or 'failed' on the delivery.
  const claimed = await db.execute(`UPDATE buyer_notification_deliveries delivery SET send_started_at = $1, send_token = $8
    FROM users buyer, buyer_notification_consents consent
    WHERE delivery.outbox_command_id = $2 AND delivery.buyer_id = $3
      AND delivery.status IN ('queued', 'reconciling', 'failed') AND delivery.send_started_at IS NULL
      AND 'notification:' || delivery.idempotency_key = $4 AND delivery.template_name = $5
      AND buyer.id = delivery.buyer_id AND buyer.identity_state = 'active' AND buyer.phone_number = $6
      AND consent.id = delivery.consent_id AND consent.buyer_id = delivery.buyer_id AND consent.status = 'granted'
      AND consent.template_name = delivery.template_name AND consent.template_version = delivery.template_version
      AND consent.purpose = $7::jsonb ->> delivery.trigger_type
      AND (delivery.saved_intent_id IS NULL OR EXISTS (SELECT 1 FROM buyer_saved_intents intent
        WHERE intent.id = delivery.saved_intent_id AND intent.buyer_id = delivery.buyer_id AND intent.status = 'active'))`,
  [new Date().toISOString(), command.id, command.aggregateId, command.idempotencyKey,
    command.payload.message.template?.name ?? null, command.payload.message.toPhoneNumber, JSON.stringify(PURPOSE_BY_TRIGGER), token]);
  if (claimed.changes !== 1) return undefined;
  // A reference left by an earlier, disproved attempt must not be compared with this attempt's receipt.
  await db.execute("UPDATE outbox_commands SET provider_reference = NULL WHERE id = $1", [command.id]);
  return token;
}

/** Checkout reminders are not saved search alerts and keep their own send rules. A missing delivery is not one. */
export async function isCheckoutReminder(db: AppDatabase, outboxCommandId: string): Promise<boolean> {
  return Boolean(await db.queryOne(
    "SELECT 1 FROM buyer_notification_deliveries WHERE outbox_command_id = $1 AND trigger_type = 'quote_expiry'", [outboxCommandId]));
}

/** An earlier attempt may have reached the provider and nothing has proved otherwise. */
export async function retentionSendUnproven(db: AppDatabase, outboxCommandId: string): Promise<boolean> {
  return Boolean(await db.queryOne(
    "SELECT 1 FROM buyer_notification_deliveries WHERE outbox_command_id = $1 AND send_started_at IS NOT NULL", [outboxCommandId]));
}

/** This attempt is proved not to have been sent. A later attempt has another token and is left alone. */
export async function releaseRetentionSend(db: AppDatabase, outboxCommandId: string, token: string): Promise<void> {
  await db.execute(`UPDATE buyer_notification_deliveries SET send_started_at = NULL, send_token = NULL
    WHERE outbox_command_id = $1 AND send_token = $2`, [outboxCommandId, token]);
}

/** Random and meaningless outside this database: the callback carries nothing about the buyer or the search. */
export const retentionCallbackData = (token: string) => `neo-retention:${token}`;

/**
 * Settles an unknown saved search alert from provider receipts. The caller has checked the webhook signature.
 * A receipt counts only for the exact attempt it names, on the account and number the alert was queued for, to
 * the same recipient, with a reference nothing else holds. `sent` only says WhatsApp accepted the message: it
 * binds the reference and the outcome stays unknown. Anything else changes nothing. Consent is never touched.
 */
export async function receiveVerifiedRetentionStatuses(
  db: AppDatabase, receipts: readonly MetaWhatsAppStatusReceipt[], routes: ChannelRouteDirectory | undefined,
  environment: string | undefined, now: string,
): Promise<boolean> {
  if (!routes || !environment) return false;
  const attempts = new Map<string, MetaWhatsAppStatusReceipt[]>();
  for (const receipt of receipts) {
    const token = /^neo-retention:([0-9a-f-]{36})$/.exec(receipt.callbackData)?.[1];
    if (token) attempts.set(token, [...attempts.get(token) ?? [], receipt]);
  }
  let found = false;
  for (const [token, matching] of attempts) {
    const [receipt] = matching;
    const failed = matching.some((item) => item.status === "failed");
    const delivered = matching.some((item) => item.status === "delivered" || item.status === "read");
    // One callback that says both failed and delivered, or names two messages or recipients, proves neither.
    if ((failed && delivered) || matching.some((other) => other.providerReference !== receipt.providerReference
      || other.recipient !== receipt.recipient || other.address.businessAccountId !== receipt.address.businessAccountId
      || other.address.phoneNumberId !== receipt.address.phoneNumberId)) continue;
    const route = [...routes.values()].find((candidate) => candidate.enabled && candidate.provider === "meta"
      && candidate.channel === "whatsapp" && candidate.environment === environment
      && candidate.accountId === receipt.address.businessAccountId && candidate.addressId === receipt.address.phoneNumberId);
    if (!route) continue;
    found = await db.transaction(async (tx) => {
      // Receipts that name one message wait for each other, so only one attempt can ever take its reference.
      await tx.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-retention:${receipt.providerReference}`]);
      const attempt = [token, notificationRouteBinding(route)];
      const named = await tx.queryOne<{ id: string; command_id: string }>(
        `SELECT id, outbox_command_id AS command_id FROM buyer_notification_deliveries
         WHERE send_token = $1 AND send_binding = $2 AND send_started_at IS NOT NULL`, attempt);
      if (!named) return false;
      await tx.queryOne("SELECT id FROM outbox_commands WHERE id = $1 FOR UPDATE", [named.command_id]);
      // The attempt may have failed and a new one started while this waited.
      if (!await tx.queryOne(`SELECT id FROM buyer_notification_deliveries
        WHERE send_token = $1 AND send_binding = $2 AND send_started_at IS NOT NULL AND id = $3 AND outbox_command_id = $4
        FOR UPDATE`, [...attempt, named.id, named.command_id])) return false;
      const command = await getOutboxCommand(tx, named.command_id);
      const { toPhoneNumber } = (command.payload as { message: { toPhoneNumber: string } }).message;
      if (command.aggregateType !== "retention_notification" || command.provider !== route.provider
        || toPhoneNumber !== `+${receipt.recipient}`
        || (command.providerReference && command.providerReference !== receipt.providerReference)) return false;
      if (await tx.queryOne(`SELECT 1 FROM buyer_notification_deliveries WHERE provider_reference = $1 AND id <> $2
        UNION ALL SELECT 1 FROM outbox_commands WHERE provider_reference = $1 AND id <> $3
        UNION ALL SELECT 1 FROM message_events WHERE provider_message_id = $1`,
      [receipt.providerReference, named.id, command.id])) return false;
      // The attempt has not recorded its own result yet. Failing the webhook makes the provider send it again.
      if ((failed || delivered) && ["pending", "processing", "retry"].includes(command.status)) {
        throw new Error("Saved search alert receipt arrived early.");
      }
      if (command.status !== "reconciling") return true;
      if (!failed && !delivered) {
        await tx.execute("UPDATE outbox_commands SET provider_reference = $1 WHERE id = $2", [receipt.providerReference, command.id]);
        return true;
      }
      await resolveOutboxReconciliation(tx, command.id, {
        outcome: failed ? "failed" : "succeeded", providerReference: receipt.providerReference,
        evidence: { verified: true, contractVersion: command.commandContractVersion!, providerReference: receipt.providerReference },
        actor: { actorType: "system", actorId: "neo-retention" }, note: "Verified WhatsApp saved search alert receipt", now,
      });
      if (failed) await releaseRetentionSend(tx, command.id, token);
      return true;
    }) || found;
  }
  return found;
}

export async function queueDueRetentionAlert(
  db: AppDatabase,
  input: {
    deliveryId: string; provider: string; activation: RetentionAlertActivation; now?: string;
    /** The route that will send it. Without one no receipt can ever settle an unknown result. */
    route?: ChannelRoute;
  },
): Promise<{ delivery: NotificationDelivery; duplicate: boolean }> {
  const blockers = activationBlockers(input.activation);
  if (blockers.length) throw new Error(`Retention alert delivery is blocked: ${blockers.join(", ")}.`);
  const { route } = input;
  if (route && !(route.enabled && route.channel === "whatsapp" && route.domain === "commerce" && route.provider === input.provider)) {
    throw new Error("The saved search alert route cannot send this alert.");
  }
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
        ...(route ? { routeId: route.routeId } : {}),
      },
      idempotencyKey: `notification:${before.idempotencyKey}`,
      orderingSequence: 0,
      provider: required(input.provider, "WhatsApp provider"),
      now,
    });
    await transaction.execute(
      `UPDATE buyer_notification_deliveries SET status = 'queued', outbox_command_id = $1, updated_at = $2, send_binding = $4
       WHERE id = $3 AND status = 'scheduled'`,
      [command.id, now, before.id, route ? notificationRouteBinding(route) : null],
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
