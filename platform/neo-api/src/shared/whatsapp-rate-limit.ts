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
const notice = { max: 1, name: "whatsapp-paid-notice", windowMs: 60_000 };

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
        aggregateType: "conversation", aggregateId: event.conversationKey,
        idempotencyKey: `${notice.name}:${noticeHash}:${event.id}`,
        orderingSequence: 0, traceId: event.traceId, now: now.toISOString(),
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
