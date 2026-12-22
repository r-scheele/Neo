import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./db";
import { enqueueOutboxCommand, getInboxEvent, TransientProviderError } from "./durable-queue";
import { assertInboundEventNotErased, canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant, withCanonicalParticipantLock } from "./identity";
import type { WhatsAppSendCommandPayload } from "./provider-runtime";
import { consumeRateLimit, rateLimitDigest, type RateLimitRule } from "./rate-limit";
import type { WhatsAppInboundWebhookEvent } from "./whatsapp-contracts";

const paidWork = {
  ai: { max: 10, name: "whatsapp-ai", windowMs: 60_000 },
  speech: { max: 5, name: "whatsapp-speech", windowMs: 60_000 },
} satisfies Record<string, RateLimitRule>;
export const WHATSAPP_PAID_NOTICE = "whatsapp-paid-notice";
const notice = { max: 1, name: WHATSAPP_PAID_NOTICE, windowMs: 60_000 };

/** Call once when a claimed WhatsApp turn first tries paid work. Use the worker's inbox ID. */
export async function allowWhatsAppPaidWork(db: AppDatabase, input: {
  inboxEventId: string; kind: keyof typeof paidWork; secret: string | Buffer; now?: Date;
}): Promise<boolean> {
  const event = await getInboxEvent<WhatsAppInboundWebhookEvent>(db, input.inboxEventId);
  if (event.eventType !== "whatsapp_message" || event.status !== "processing") return false;
  const { channelRoute: route, channelAddress, fromPhoneNumber, messageType } = event.payload;
  if (!route?.enabled || route.channel !== "whatsapp" || route.provider !== event.provider
    || route.tenantId !== event.tenantId || route.domain !== event.domain || !channelAddress
    || route.accountId !== channelAddress.businessAccountId || route.addressId !== channelAddress.phoneNumberId
    || (input.kind === "speech" && messageType !== "audio")) return false;

  const entry = canonicalEntryFromVerifiedRoute(route, fromPhoneNumber, event.id);
  const actor = entry && await resolveCanonicalParticipant(db, entry);
  if (!actor) return false;
  const now = input.now ?? new Date();
  return await withCanonicalParticipantLock(db, actor.canonicalPhone, async (tx) => {
    await assertInboundEventNotErased(tx, event.id);
    if (!await tx.queryOne("SELECT id FROM users WHERE id = $1 AND identity_state = 'active'", [actor.userId])) return false;
    const stored = await tx.queryOne<{ allowed: boolean | null }>(
      `SELECT CASE WHEN $2 = 'ai' THEN paid_ai_allowed ELSE paid_speech_allowed END AS allowed
       FROM inbox_events WHERE id = $1 AND status = 'processing' FOR UPDATE`,
      [event.id, input.kind],
    );
    if (!stored) return false;
    if (stored.allowed !== null) return stored.allowed;
    const count = async (key: string, rule: RateLimitRule) => {
      try {
        return await consumeRateLimit(tx, key, rule, now);
      } catch {
        throw new TransientProviderError("WhatsApp rate-limit counter is unavailable.");
      }
    };
    const rule = paidWork[input.kind];
    const actorHash = rateLimitDigest(input.secret, rule.name, actor.userId);
    const decision = await count(`${rule.name}:${actorHash}`, rule);
    await tx.execute(
      `UPDATE inbox_events
       SET paid_ai_allowed = CASE WHEN $2 = 'ai' THEN $3 ELSE paid_ai_allowed END,
           paid_speech_allowed = CASE WHEN $2 = 'speech' THEN $3 ELSE paid_speech_allowed END
       WHERE id = $1`,
      [event.id, input.kind, decision.allowed],
    );
    if (decision.allowed) return true;

    const noticeHash = rateLimitDigest(input.secret, notice.name, actor.userId);
    const cooldown = await count(`${notice.name}:${noticeHash}`, notice);
    if (cooldown.allowed) {
      await enqueueOutboxCommand<WhatsAppSendCommandPayload>(tx, {
        tenantId: event.tenantId, domain: event.domain,
        commandContractVersion: event.domain === "homes" ? "neo-homes-provider-commands-v1" : "neo-commerce-provider-commands-v1",
        commandType: "whatsapp_send", provider: event.provider,
        aggregateType: WHATSAPP_PAID_NOTICE, aggregateId: actor.userId,
        idempotencyKey: `${notice.name}:${noticeHash}:${event.id}`,
        orderingSequence: 0, traceId: randomUUID(), now: now.toISOString(),
        payload: {
          sourceEventId: event.id, routeId: route.routeId,
          message: {
            toPhoneNumber: actor.canonicalPhone, channelAddress: { ...channelAddress, routeId: route.routeId },
            messageType: "text", body: "I couldn't process this message because you've reached the limit. Please try again in about a minute.",
          },
        },
      });
    }
    return false;
  });
}

/** The caller holds the participant lock in the erasure transaction. */
export async function eraseWhatsAppPaidNotices(db: AppDatabase, userId: string, now: string,
  scope: { domain: "commerce" } | { domain: "homes"; tenantId: string }) {
  const erased = await db.execute(
    `UPDATE outbox_commands SET privacy_erased_at = $1, canonical_payload_json = '{}', response_json = NULL,
       error_message = NULL, provider_reference = NULL, lease_owner = NULL, lease_expires_at = NULL,
       aggregate_id = 'erased:' || id, idempotency_key = 'erased:' || id, trace_id = 'erased:' || id,
       status = CASE WHEN status IN ('pending', 'retry', 'processing', 'reconciling') THEN 'cancelled' ELSE status END,
       error_type = CASE WHEN status = 'processing' THEN 'privacy_erased_in_flight'
         WHEN status IN ('pending', 'retry', 'reconciling') THEN 'privacy_erased' ELSE error_type END,
       updated_at = $1
     WHERE aggregate_type = $2 AND aggregate_id = $3 AND domain = $4 AND ($5::text IS NULL OR tenant_id = $5)`,
    [now, WHATSAPP_PAID_NOTICE, userId, scope.domain, scope.domain === "homes" ? scope.tenantId : null],
  );
  // Sequences are shared across domains. Keep the sequence while the other domain uses it.
  await db.execute(
    `DELETE FROM outbox_aggregate_sequences WHERE aggregate_type = $1 AND aggregate_id = $2
       AND NOT EXISTS (SELECT 1 FROM outbox_commands WHERE aggregate_type = $1 AND aggregate_id = $2)`,
    [WHATSAPP_PAID_NOTICE, userId],
  );
  return Number(erased.changes);
}
