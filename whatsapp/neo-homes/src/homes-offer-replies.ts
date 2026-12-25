import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { normalizeNigerianWhatsAppPhone } from "../../../platform/neo-api/src/shared/phone";
import {
  normalizeReplyText,
  offerIdFromControlId,
  resolveOfferReply,
  type PresentationResolution,
} from "../../../platform/neo-api/src/shared/presentation";
import { processHomesConnectionConversation } from "./homes-connection-conversation";
import type { HomesConversationFeatures, HomesSupplyConversationResult, processHomesSupplyConversation } from "./homes-conversation";
import { processHomesDemandConversation, rejectedOfferReply } from "./homes-demand-conversation";
import { HOMES_OFFER_PURPOSE, homesOfferId, readParticipantOffer, retireHomesOffer, type StoredHomesOffer } from "./homes-offers";
import { processHomesRenterConversation } from "./homes-renter-conversation";
import { homesReply } from "./homes-replies";

type JourneyInput = Parameters<typeof processHomesSupplyConversation>[1] & { features?: HomesConversationFeatures };
const PURPOSES: readonly string[] = Object.values(HOMES_OFFER_PURPOSE);

/**
 * Resolves a tap or a typed reply against a search-review, renter-list or contact-consent offer and
 * re-enters the owning handler with the value it already understands, so confirmation services stay
 * the only authority for a write. Undefined means the turn continues through normal routing.
 */
export async function resolveHomesJourneyReply(db: AppDatabase, input: JourneyInput): Promise<HomesSupplyConversationResult | undefined> {
  const body = input.event.body?.trim() ?? "";
  const tapped = input.event.messageType === "interactive" ? offerIdFromControlId(body) : undefined;
  const participant = await db.queryOne<{ id: string }>(
    "SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2",
    [input.tenantId, normalizeNigerianWhatsAppPhone(input.event.fromPhoneNumber)],
  );
  if (!participant) return undefined;
  const stored = await readParticipantOffer(db, { tenantId: input.tenantId, participantId: participant.id, offerId: tapped });
  if (!stored || !PURPOSES.includes(stored.offer.purpose)) return undefined;
  const now = input.now ?? new Date().toISOString();
  const { offer, target } = stored;

  // A typed reply only answers the offer still on screen, and never the one this same event rendered.
  if (!tapped) {
    if (stored.retired || offer.offerId === homesOfferId(input.sourceEventId)) return undefined;
    if (input.event.messageType !== "text") {
      await retireHomesOffer(db, input, target, offer.offerId, now);
      return undefined;
    }
  }

  const review = offer.purpose === HOMES_OFFER_PURPOSE.review;
  const search = review
    ? await db.queryOne<{ version: number; status: string }>("SELECT version, status FROM homes_search_subscriptions WHERE tenant_id = $1 AND id = $2 AND participant_id = $3", [input.tenantId, target.subscriptionId, participant.id])
    : undefined;
  const resolution: PresentationResolution = resolveOfferReply(offer, tapped ? { tappedId: body } : { text: body }, {
    participant: participant.id, workspace: input.tenantId, goal: target.subscriptionId,
    subjectVersion: review ? String(search?.version) : offer.version, currentOfferId: offer.offerId, now,
  });

  // A redelivered event whose review write already exists reports the state instead of a second outcome.
  if (review && search && resolution.status !== "resolved") {
    const replayed = await db.queryOne<{ id: string }>(
      "SELECT id FROM homes_search_events WHERE tenant_id = $1 AND subscription_id = $2 AND source_event_id = $3 AND event_type NOT LIKE 'search_offer_%' LIMIT 1",
      [input.tenantId, target.subscriptionId, input.sourceEventId],
    );
    if (replayed) return { outcome: `homes_search_${search.status}`, writes: 0, listingId: target.subscriptionId, message: homesReply(`Your Homes search is ${search.status}.`) };
  }

  if (resolution.status === "resolved") return await dispatch(db, input, stored, resolution.choice.action.args.reply as string, resolution.choice.effect === "read");
  if (resolution.status === "paginate") return undefined;

  // Declining (`read` choices on a review or consent) changes nothing, so it is honoured even when late.
  const late = resolution.status === "rejected" && (resolution.reason === "expired" || resolution.reason === "subject_version_changed");
  const named = offer.controls.flatMap((control) => control.kind === "choice" ? [{ control, choice: offer.interaction.choices[control.choiceIndex]! }] : [])
    .find(({ control, choice }) => tapped ? control.controlId === body : normalizeReplyText(choice.label) === normalizeReplyText(body));
  if (late && named && named.choice.effect === "read" && (review || offer.purpose === HOMES_OFFER_PURPOSE.interest || offer.purpose === HOMES_OFFER_PURPOSE.listerConsent)) {
    return await dispatch(db, input, stored, named.choice.action.args.reply as string, true);
  }

  if (tapped) return rejectedOfferReply(resolution.reason, target.subscriptionId);
  if (resolution.reason === "restricted_requires_exact") {
    return { outcome: "homes_offer_needs_exact_reply", writes: 0, listingId: target.subscriptionId,
      message: { messageType: "text", body: `To go ahead, reply "${resolution.label}" or tap its button. Nothing was changed.` } };
  }
  await retireHomesOffer(db, input, target, offer.offerId, now);
  // A search-action label is also a command ("pause search"), so it falls through to open a new review.
  if (late && named && !review) return rejectedOfferReply(resolution.reason, target.subscriptionId);
  return undefined;
}

async function dispatch(db: AppDatabase, input: JourneyInput, stored: StoredHomesOffer, reply: string, safe: boolean): Promise<HomesSupplyConversationResult | undefined> {
  const next = { ...input, event: { ...input.event, body: reply } };
  const unavailable = (): HomesSupplyConversationResult => ({
    outcome: "homes_search_offer_rejected", writes: 0, listingId: stored.target.subscriptionId,
    message: homesReply("That option is not available right now. Nothing was changed."),
  });
  switch (stored.offer.purpose) {
    case HOMES_OFFER_PURPOSE.options:
    case HOMES_OFFER_PURPOSE.visits:
      return await processHomesRenterConversation(db, next);
    case HOMES_OFFER_PURPOSE.review:
      if (!safe && input.features?.demand === false) return unavailable();
      return await processHomesDemandConversation(db, { ...next, skipOfferResolution: true });
    default:
      if (!safe && input.features?.matching === false) return unavailable();
      return await processHomesConnectionConversation(db, next);
  }
}
