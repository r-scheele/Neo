import { assistantPreferenceReply, readAssistantPreferences, splitPreferenceRequest, type AssistantReplyPreferences } from "../../../platform/neo-api/src/neo-core/assistant-preferences";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import { parseNotificationCommand } from "../../../platform/neo-api/src/shared/notifications/preferences";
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
  // STOP is ordered against START when a message is received, and only as a whole message. Applying it here could undo a newer START.
  const stop = parseNotificationCommand(request.rest)?.kind.startsWith("stop_");
  const rest = request.rest && !stop ? await prepareRest({ ...event, body: request.rest }) : undefined;
  return async (tx, userId, focus) => {
    const context = canonicalEntryFromVerifiedRoute(route, event.fromPhoneNumber, inboxEventId);
    const saved = context && (await resolveCanonicalParticipant(tx, context))?.userId === userId
      ? await assistantPreferenceReply(tx, context, { body: event.body, forwarded: event.forwarded === true, messageType: event.messageType, now })
      : undefined;
    const body = saved ?? "I couldn’t verify this request. Your reply preferences are unchanged.";
    if (!request.rest) return { messageType: "text", body };
    if (stop) return { messageType: "text", body: `${body}\n\nI haven’t changed your notifications. To turn them off, send this on its own: ${request.rest}` };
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
