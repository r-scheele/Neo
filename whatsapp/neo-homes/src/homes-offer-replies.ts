import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { homesStaffOwnsConversation } from "../../../platform/neo-api/src/homes/homes-renter-journey";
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
import { homesStaffOwnedReply, processHomesRenterConversation } from "./homes-renter-conversation";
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
  const scope = { tenantId: input.tenantId, participantId: participant.id };
  const now = input.now ?? new Date().toISOString();
  const latest = await readParticipantOffer(db, { ...scope, retryOf: input.sourceEventId });
  const tappedOffer = tapped ? await readParticipantOffer(db, { ...scope, offerId: tapped }) : undefined;
  // The offer still on screen, if it is ours and not the one this same event rendered.
  const shown = latest && !latest.retired && PURPOSES.includes(latest.offer.purpose) && latest.offer.offerId !== homesOfferId(input.sourceEventId) ? latest : undefined;
  // Every turn spends it, except a number typed at a confirmation, which is asked for again below.
  const spend = async () => { if (shown) await retireHomesOffer(db, input, shown.target, shown.offer.offerId, now); };

  // Staff ownership blocks every tap (confirm, consent or list) as it blocks the typed handlers,
  // except saying no.
  if (tapped && !(tappedOffer && tapsDecline(tappedOffer, body)) && await homesStaffOwnsConversation(db, scope)) { await spend(); return homesStaffOwnedReply(); }
  // Typing the confirm label of a review whose confirmation was declined says so instead of falling through.
  if (!tapped && input.event.messageType === "text" && latest?.retired && await confirmationCancelled(db, input.tenantId, latest, body)) {
    return { outcome: "homes_confirmation_closed", writes: 0, listingId: latest.target.subscriptionId,
      message: homesReply("That confirmation is no longer open. Nothing was changed.") };
  }
  const stored = tapped ? tappedOffer : shown;
  if (!stored || !PURPOSES.includes(stored.offer.purpose) || (!tapped && input.event.messageType !== "text")) {
    await spend();
    return undefined;
  }
  const { offer, target } = stored;

  const review = offer.purpose === HOMES_OFFER_PURPOSE.review;
  const search = review
    ? await db.queryOne<{ version: number; status: string }>("SELECT version, status FROM homes_search_subscriptions WHERE tenant_id = $1 AND id = $2 AND participant_id = $3", [input.tenantId, target.subscriptionId, participant.id])
    : undefined;
  const resolution: PresentationResolution = resolveOfferReply(offer, tapped ? { tappedId: body } : { text: body }, {
    participant: participant.id, workspace: input.tenantId, goal: target.subscriptionId,
    subjectVersion: review ? String(search?.version) : offer.version, currentOfferId: offer.offerId, now,
  });

  const needsExact = !tapped && resolution.status === "rejected" && resolution.reason === "restricted_requires_exact";
  if (!needsExact) await spend();

  // A redelivered event whose review write already exists reports the state instead of a second outcome.
  if (review && search && resolution.status !== "resolved") {
    const replayed = await db.queryOne<{ id: string }>(
      "SELECT id FROM homes_search_events WHERE tenant_id = $1 AND subscription_id = $2 AND source_event_id = $3 AND event_type NOT LIKE 'search_offer_%' LIMIT 1",
      [input.tenantId, target.subscriptionId, input.sourceEventId],
    );
    if (replayed) return { outcome: `homes_search_${search.status}`, writes: 0, listingId: target.subscriptionId, message: homesReply(`Your Homes search is ${search.status}.`) };
  }

  const staffOwned = async () => !tapped && await homesStaffOwnsConversation(db, scope);
  if (resolution.status === "resolved") {
    if (!declines(offer.purpose, resolution.choice) && await staffOwned()) return homesStaffOwnedReply();
    return await dispatch(db, input, stored, await replyFor(db, input.tenantId, resolution.choice.action.args), resolution.choice.effect === "read");
  }
  if (resolution.status === "paginate") return undefined;

  // Declining (`read` choices on a review or consent) changes nothing, so it is honoured even when late.
  const late = resolution.status === "rejected" && (resolution.reason === "expired" || resolution.reason === "subject_version_changed");
  // Matched on the offer's choices, not its buttons: a long review is numbered text with no controls.
  const control = tapped ? offer.controls.find((item) => item.kind === "choice" && item.controlId === body) : undefined;
  const named = control?.kind === "choice" ? offer.interaction.choices[control.choiceIndex]
    : tapped ? undefined : offer.interaction.choices.find((choice) => normalizeReplyText(choice.label) === normalizeReplyText(body));
  if (late && named && declines(offer.purpose, named)) {
    return await dispatch(db, input, stored, await replyFor(db, input.tenantId, named.action.args), true);
  }

  if (tapped) return rejectedOfferReply(resolution.reason, target.subscriptionId);
  if (needsExact && resolution.reason === "restricted_requires_exact") {
    if (await staffOwned()) return homesStaffOwnedReply();
    return { outcome: "homes_offer_needs_exact_reply", writes: 0, listingId: target.subscriptionId,
      message: { messageType: "text", body: `To go ahead, reply "${resolution.label}" or tap its button. Nothing was changed.` } };
  }
  if (late && named) return rejectedOfferReply(resolution.reason, target.subscriptionId);
  return undefined;
}

/** A review's or a contact consent's "Not now". */
function declines(purpose: string, choice: { effect: string }): boolean {
  return choice.effect === "read" && (purpose === HOMES_OFFER_PURPOSE.review || purpose === HOMES_OFFER_PURPOSE.interest || purpose === HOMES_OFFER_PURPOSE.listerConsent);
}

/** Whether the tapped button says no, including to the match alerts question. */
function tapsDecline(stored: StoredHomesOffer, controlId: string): boolean {
  const control = stored.offer.controls.find((item) => item.kind === "choice" && item.controlId === controlId);
  const choice = control?.kind === "choice" ? stored.offer.interaction.choices[control.choiceIndex] : undefined;
  return !!choice && (declines(stored.offer.purpose, choice) || choice.action.args.reply === "no thanks");
}

/** Whether `body` is the exact confirm label of an offer whose pending confirmation was cancelled. */
async function confirmationCancelled(db: AppDatabase, tenantId: string, stored: StoredHomesOffer, body: string): Promise<boolean> {
  const confirmationId = stored.offer.interaction.choices.find((choice) =>
    normalizeReplyText(choice.label) === normalizeReplyText(body))?.action.args.confirmationId;
  return typeof confirmationId === "string" && !!(await db.queryOne<{ id: string }>(
    "SELECT id FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = 'homes' AND status = 'cancelled'",
    [confirmationId, tenantId],
  ));
}

/** The value the owning handler understands; a confirmation token is rebuilt from its record. */
async function replyFor(db: AppDatabase, tenantId: string, args: Readonly<Record<string, unknown>>): Promise<string> {
  if (typeof args.reply === "string") return args.reply;
  const row = await db.queryOne<{ id: string; action_type: string; payload_digest: string }>(
    "SELECT id, action_type, payload_digest FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = 'homes'",
    [args.confirmationId, tenantId],
  );
  return row ? `confirm:homes:${row.action_type}:${row.id}:${row.payload_digest}` : "";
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
