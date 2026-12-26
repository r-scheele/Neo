import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { findUnofferedHomesReview } from "../../../platform/neo-api/src/homes/homes-confirmation-decline";
import { homesStaffOwnsConversation } from "../../../platform/neo-api/src/homes/homes-renter-journey";
import { findHomesSearchDraft, homesSearchMissingFields } from "../../../platform/neo-api/src/homes/homes-searches";
import { normalizeNigerianWhatsAppPhone } from "../../../platform/neo-api/src/shared/phone";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { HOMES_OFFER_PURPOSE, homesOfferId, isHomesRefusal, readParticipantOffer, retireHomesOffer } from "./homes-offers";

export type HomesDecline = { owner: "connection" | "demand" | "supply"; body: string };

const REVIEW_PURPOSES: readonly string[] = [HOMES_OFFER_PURPOSE.review, HOMES_OFFER_PURPOSE.interest, HOMES_OFFER_PURPOSE.listerConsent];
const SCREEN_PURPOSES: readonly string[] = Object.values(HOMES_OFFER_PURPOSE);

/**
 * Sends a decline to the handler that owns it, ahead of the staff hold and every other handler:
 * saying no shares and publishes nothing, so it is always honoured. Covers decline buttons and a
 * typed refusal of the review last shown. Undefined means the turn is routed as usual.
 */
export async function routeHomesDecline(db: AppDatabase, input: {
  tenantId: string; conversationIdentity: string; sourceEventId: string; traceId: string; event: WhatsAppInboundWebhookEvent; now?: string;
}): Promise<HomesDecline | undefined> {
  const body = input.event.body?.trim() ?? "";
  const button: HomesDecline | undefined = /^cancel:confirm:homes:publish_listing:/.test(body) ? { owner: "supply", body }
    : /^homes:search:keep(?::[0-9a-f-]{36})?$/i.test(body) ? { owner: "demand", body }
      : /^homes:(?:connection:not-now(?::[0-9a-f-]{36})?|(?:lister-)?decline:[0-9a-f-]{36})$/i.test(body) ? { owner: "connection", body }
        : undefined;
  const typed = input.event.messageType === "text";
  if (!button && !((typed || input.event.messageType === "interactive") && isHomesRefusal(body))) return undefined;

  const participant = await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2",
    [input.tenantId, normalizeNigerianWhatsAppPhone(input.event.fromPhoneNumber)]);
  if (!participant) return button;
  const scope = { tenantId: input.tenantId, participantId: participant.id };
  const now = input.now ?? new Date().toISOString();
  const latest = await readParticipantOffer(db, { ...scope, retryOf: input.sourceEventId });
  const shown = latest && !latest.retired && latest.offer.offerId !== homesOfferId(input.sourceEventId) ? latest : undefined;
  // Like any other turn, this one spends the offer that was on screen.
  const spend = async () => { if (shown && SCREEN_PURPOSES.includes(shown.offer.purpose)) await retireHomesOffer(db, input, shown.target, shown.offer.offerId, now); };
  if (button) { await spend(); return button; }

  if (typed && shown && REVIEW_PURPOSES.includes(shown.offer.purpose)) {
    const reply = shown.offer.interaction.choices.find((choice) => choice.effect === "read")?.action.args.reply;
    if (typeof reply === "string") {
      await spend();
      return { owner: shown.offer.purpose === HOMES_OFFER_PURPOSE.review ? "demand" : "connection", body: reply };
    }
  }

  const review = await findUnofferedHomesReview(db, { ...scope, actorId: input.event.fromPhoneNumber, conversationIdentity: input.conversationIdentity, now });
  if (review && !(shown && shown.createdAt > review.createdAt)) {
    await spend();
    return review.actionType === "publish_listing"
      ? { owner: "supply", body: `cancel:confirm:homes:publish_listing:${review.id}:${review.payloadDigest}` }
      : { owner: "connection", body: `homes:connection:not-now:${review.id}` };
  }

  // The match alerts question has no confirmation behind it; only the staff hold would swallow its "no".
  if (!await homesStaffOwnsConversation(db, scope)) return undefined;
  const draft = await findHomesSearchDraft(db, { ...scope, conversationIdentity: input.conversationIdentity });
  if (!draft) return undefined;
  const missing = await homesSearchMissingFields(db, { ...scope, actorId: input.event.fromPhoneNumber, subscriptionId: draft.id, conversationIdentity: input.conversationIdentity });
  return missing[0] === "notification consent" ? { owner: "demand", body } : undefined;
}
