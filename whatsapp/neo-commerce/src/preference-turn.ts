import { assistantPreferenceReply, readAssistantPreferences, splitPreferenceRequest, type AssistantReplyPreferences } from "../../../platform/neo-api/src/neo-core/assistant-preferences";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import { applyNotificationCommand, parseNotificationCommand } from "../../../platform/neo-api/src/shared/notifications/preferences";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { preparePrivateTurn } from "./private-turn";

type PrivateTurn = NonNullable<Awaited<ReturnType<typeof preparePrivateTurn>>>;

/**
 * Saves, shows or forgets reply preferences, and hands anything else in the message to the turn that owns it.
 * The caller has checked the sender, the route and that the message was not forwarded.
 */
export async function preparePreferenceTurn(event: WhatsAppInboundWebhookEvent, now: string, inboxEventId: string | undefined,
  prepareRest: (event: WhatsAppInboundWebhookEvent) => Promise<PrivateTurn | undefined>,
): Promise<PrivateTurn | undefined> {
  const route = event.channelRoute;
  const request = event.messageType === "text" ? splitPreferenceRequest(event.body) : undefined;
  if (!route || !request) return;
  const stop = request.rest ? parseNotificationCommand(request.rest) : undefined;
  const rest: PrivateTurn | undefined = stop && ["stop_all", "stop_marketing", "stop_purpose"].includes(stop.kind)
    ? async (tx, userId) => ({ messageType: "text", body: await applyNotificationCommand(tx, userId, stop, now) })
    : request.rest ? await prepareRest({ ...event, body: request.rest }) : undefined;
  return async (tx, userId, focus) => {
    const context = canonicalEntryFromVerifiedRoute(route, event.fromPhoneNumber, inboxEventId);
    const saved = context && (await resolveCanonicalParticipant(tx, context))?.userId === userId
      ? await assistantPreferenceReply(tx, context, { body: event.body, forwarded: event.forwarded === true, messageType: event.messageType, now })
      : undefined;
    const body = saved ?? "I couldn’t verify this request. Your reply preferences are unchanged.";
    if (!request.rest) return { messageType: "text", body };
    if (!rest) return { messageType: "text", body: `${body}\n\nI haven’t done the rest of your message. Please send it on its own.` };
    const other = await rest(tx, userId, focus);
    const both = `${body}\n\n${other.body ?? other.interactive?.body ?? ""}`.trim();
    return { ...other, body: both, ...(other.interactive ? { interactive: { ...other.interactive, body: both } } : {}) };
  };
}

/** Saved reply defaults for this sender, or nothing when there are none. Homes routes and unknown senders have none. */
export async function replyPreferencesFor(db: AppDatabase, event: WhatsAppInboundWebhookEvent, now: string): Promise<AssistantReplyPreferences | undefined> {
  const context = event.channelRoute && canonicalEntryFromVerifiedRoute(event.channelRoute, event.fromPhoneNumber);
  const saved = context && await readAssistantPreferences(db, context, now);
  return saved && Object.keys(saved).length ? saved : undefined;
}
