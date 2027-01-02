import { formatNaira } from "../../../platform/neo-api/src/homes/homes-costs";
import { amountUncertainty, localMoneyTokens, maskPeriods, negation, scanLocalValues, parseLocalDate } from "../../../platform/neo-api/src/shared/local-values";
import { isWithheldMessage } from "../../../platform/neo-api/src/shared/secret-redaction";
import { neoBrand } from "../../../platform/neo-api/src/shared/brand";
import { confirmedChoices, neoIntroduction } from "../../../platform/neo-api/src/shared/confirmed-features";
import { processHomesRenterConversation } from "./homes-renter-conversation";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { normalizeNigerianWhatsAppPhone } from "../../../platform/neo-api/src/shared/phone";
import { canonicalEntryFromVerifiedRoute, type CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import type { UploadStorage } from "../../../platform/neo-api/src/shared/uploads";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload, WhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { processHomesDemandConversation, resolveHomesOfferTap } from "./homes-demand-conversation";
import { processHomesConnectionConversation } from "./homes-connection-conversation";
import { resolveHomesJourneyReply } from "./homes-offer-replies";
import { routeHomesDecline } from "./homes-refusals";
import { HOMES_ALERTS_PURPOSE, passHomesScreen, readHomesScreen, recordHomesReviewShown, retireHomesReview } from "./homes-offers";
import { offerIdFromControlId } from "../../../platform/neo-api/src/shared/presentation";
import { evaluateHomesListingMatches } from "../../../platform/neo-api/src/homes/homes-matching";
import {
  addHomesListingMedia,
  cancelHomesListingPublication,
  createOrResumeHomesListingDraft,
  findCurrentHomesListing,
  findOpenHomesListing,
  getHomesListingOwned,
  homesFeeKey,
  listHomesListingFees,
  listHomesListingMedia,
  publishHomesListing,
  listHomesUnclearListingFees,
  recordHomesUnclearListingFee,
  replaceHomesListingFee,
  setHomesListingLocation,
  stageHomesListingPublication,
  updateHomesListingDetails,
  withdrawHomesListing,
  type HomesListing,
  HOMES_MAX_VIDEO_BYTES,
  type HomesListingMediaClassification,
  type HomesListingScope,
  type HomesParticipant,
} from "../../../platform/neo-api/src/homes/homes-listings";
import { isHomesDemandIntent, isHomesSupplyIntent, rentPeriod } from "../../../platform/neo-api/src/homes/homes-language";
import { listRentalFeeTypes } from "../../../platform/neo-api/src/homes/homes-rental-costs";
import { homesReply } from "./homes-replies";
import { captureHomesListingDescription } from "../../../platform/neo-api/src/homes/homes-listing-intake";
import { isRentalListingDescription, listingRelationshipReply } from "./homes-listing-intake";

export const HOMES_SUPPLY_CONVERSATION_VERSION = "neo-homes-supply-conversation-v1" as const;

export type HomesSupplyConversationResult = {
  outcome: string;
  message: WhatsAppOutboundMessagePayload;
  listingId?: string;
  writes: 0 | 1;
};

export type HomesConversationFeatures = {
  supply: boolean;
  demand: boolean;
  matching: boolean;
  urgencyAccess?: boolean;
};

type HomesConversationInput = Parameters<typeof processHomesSupplyConversation>[1] & { features?: HomesConversationFeatures };

function withheldReply() {
  return result("homes_message_withheld", text("Please send your message or attachment again without passwords, PINs or verification codes. Nothing was saved."), undefined, 0);
}

export async function processHomesConversation(db: AppDatabase, input: HomesConversationInput): Promise<HomesSupplyConversationResult> {
  if (isWithheldMessage(input.event.body)) return withheldReply();
  const result = await routeHomesConversation(db, input);
  // Whichever handler sent a review, a typed refusal can now answer it.
  await recordHomesReviewShown(db, input, result.message, input.now ?? new Date().toISOString());
  return result;
}

async function routeHomesConversation(db: AppDatabase, input: HomesConversationInput): Promise<HomesSupplyConversationResult> {
  input = { ...input, canonical: homesCanonicalEntry(input) };
  const now = input.now ?? new Date().toISOString();
  const screen = await readHomesScreen(db, input);
  // The journey resolver retires its own offers on every turn; the alerts question is moved on here.
  if (screen?.kind === "offer" && screen.offer.offer.purpose === HOMES_ALERTS_PURPOSE) await passHomesScreen(db, input, screen.offer, now);
  // A review's buttons do not depend on this note, so any later turn retires it.
  if (screen?.kind === "review") await retireHomesReview(db, input, screen.review, now);
  const declined = await routeHomesDecline(db, input, screen, now);
  if (declined) {
    const next = { ...input, event: { ...input.event, body: declined.body } };
    const answered = declined.owner === "supply" ? await processHomesSupplyConversation(db, next)
      : declined.owner === "connection" ? await processHomesConnectionConversation(db, next)
        : await processHomesDemandConversation(db, { ...next, skipOfferResolution: true });
    if (answered) return answered;
  }
  // Consume an engine-rendered offer tap before any vertical routing so a stale/foreign tap is
  // never read as free text by the supply, connection, or renter handlers.
  const journey = await resolveHomesJourneyReply(db, input);
  if (journey) return journey;
  const offerBody = input.event.body?.trim() ?? "";
  if (input.event.messageType === "interactive" && offerIdFromControlId(offerBody) !== undefined) {
    const tapped = await resolveHomesOfferTap(db, input);
    if (tapped) return tapped;
  }
  const renter = await processHomesRenterConversation(db, input);
  if (renter) return renter;
  const features = input.features ?? { supply: true, demand: true, matching: true };
  const body = input.event.body?.trim() ?? "";
  // A publish review's own buttons belong to the listing even when a newer search draft is open.
  if (features.supply && /^confirm:homes:publish_listing:/.test(body)) return await processHomesSupplyConversation(db, input);
  if (features.supply && (body.startsWith("homes:listing-relationship:") || (!isHomesDemandIntent(body) && isRentalListingDescription(body)))) return await processHomesSupplyConversation(db, input);
  if (features.matching) {
    const connection = await processHomesConnectionConversation(db, input);
    if (connection) return connection;
  }
  if (features.supply && !isHomesDemandIntent(body) && !/^(?:homes:search|pause|delete|complete|resume my search)/i.test(body)) {
    const latest = await db.queryOne<{ kind: string }>(`SELECT kind FROM (
      SELECT 'listing' AS kind,l.updated_at FROM homes_listings l JOIN homes_participants p ON p.id=l.owner_participant_id AND p.tenant_id=l.tenant_id
        WHERE l.tenant_id=$1 AND l.conversation_identity=$2 AND p.canonical_phone=$3 AND l.status IN ('draft','review')
      UNION ALL SELECT 'search' AS kind,s.updated_at FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id AND p.tenant_id=s.tenant_id
        WHERE s.tenant_id=$1 AND s.conversation_identity=$2 AND p.canonical_phone=$3 AND s.status='draft'
    ) drafts ORDER BY updated_at DESC,kind LIMIT 1`, [input.tenantId, input.conversationIdentity, normalizeNigerianWhatsAppPhone(input.event.fromPhoneNumber)]);
    if (latest?.kind === "listing") return await processHomesSupplyConversation(db, input);
  }
  if (features.demand) {
    const demand = await processHomesDemandConversation(db, input);
    if (demand) return demand;
  }
  if (features.supply) return await processHomesSupplyConversation(db, input);
  return result("homes_feature_disabled", text("Neo is not accepting this request on this number yet. Nothing was saved."), undefined, 0);
}

// The signed ingress attaches the route binding to the event. Identity may be provisioned
// only when that binding is the exact Homes route and tenant this turn runs under.
// The source event is the worker's inbox event, so resolution can refuse a message erased mid-turn.
function homesCanonicalEntry(input: { tenantId: string; routeId: string; sourceEventId: string; event: WhatsAppInboundWebhookEvent }): CanonicalParticipantContext | undefined {
  const route = input.event.channelRoute;
  if (!route || route.domain !== "homes" || route.tenantId !== input.tenantId || route.routeId !== input.routeId) return undefined;
  return canonicalEntryFromVerifiedRoute(route, input.event.fromPhoneNumber, input.sourceEventId);
}

export async function processHomesSupplyConversation(
  db: AppDatabase,
  input: {
    tenantId: string;
    conversationIdentity: string;
    routeId: string;
    sourceEventId: string;
    traceId: string;
    event: WhatsAppInboundWebhookEvent;
    provider: WhatsAppProvider;
    uploadStorage?: UploadStorage;
    mediaConfig?: { baseUrl: string; secret: string };
    now?: string;
    canonical?: CanonicalParticipantContext;
  },
): Promise<HomesSupplyConversationResult> {
  if (isWithheldMessage(input.event.body)) return withheldReply();
  const now = input.now ?? new Date().toISOString();
  const body = input.event.body?.trim() ?? "";
  const existingParticipant = await findParticipant(db, input.tenantId, input.event.fromPhoneNumber);
  let listing = existingParticipant
    ? await (isWithdrawIntent(body) ? findCurrentHomesListing : findOpenHomesListing)(db, {
      tenantId: input.tenantId,
      ownerParticipantId: existingParticipant.id,
      conversationIdentity: input.conversationIdentity,
    })
    : undefined;
  let participant = existingParticipant;

  if (!listing && (isHomesSupplyIntent(body) || isRentalListingDescription(body))) {
    const created = await createOrResumeHomesListingDraft(db, {
      tenantId: input.tenantId,
      actorId: input.event.fromPhoneNumber,
      phoneNumber: input.event.fromPhoneNumber,
      conversationIdentity: input.conversationIdentity,
      sourceRouteId: input.routeId,
      sourceEventId: input.sourceEventId,
      traceId: input.traceId,
      now,
      canonical: input.canonical,
      inboundEventId: input.sourceEventId,
    });
    participant = created.participant;
    listing = created.listing;
    if (isRentalListingDescription(body)) {
      const scope = homesScope(input, participant, listing);
      const description = await captureHomesListingDescription(db, { ...scope, description: body, sourceEventId: input.sourceEventId, traceId: input.traceId, now, occurredAt: input.event.occurredAt });
      listing = description.listing;
      if (input.event.media && input.uploadStorage && input.provider.downloadMedia && (input.event.messageType === "image" || input.event.messageType === "video")) listing = await saveInboundListingMedia(db, input, scope, listing, now);
      const relationship = await listingRelationshipReply(db, scope, { body: "", sourceEventId: input.sourceEventId, unregistered: !existingParticipant });
      return result("homes_listing_relationship_needed", description.dateQuestion ? text(description.dateQuestion) : relationship ?? nextPrompt(listing, await missingFields(db, scope)), listing.id, 1);
    }
    return result("homes_listing_started", nextPrompt(listing, []), listing.id, 1);
  }

  if (!participant || !listing) {
    if (isHomesDemandIntent(body)) {
      return result("homes_demand_entry", text("Tell me the apartment you need, in your own words. For example: “2 bedroom around Gwarinpa, nothing pass ₦4m.”"), undefined, 0);
    }
    return result(/^(?:hi|hello|hey|help|menu)$/i.test(body) ? "homes_entry_menu" : "homes_entry_clarification", homesEntryMenu(), undefined, 0);
  }

  const scope = homesScope(input, participant, listing);
  const captured = await db.queryOne("SELECT id FROM homes_listing_events WHERE tenant_id=$1 AND listing_id=$2 AND event_type='listing_description_captured' LIMIT 1", [input.tenantId, listing.id]);
  if (captured && (input.event.messageType === "image" || input.event.messageType === "video")) {
    const relationship = await listingRelationshipReply(db, scope, { body: "", sourceEventId: input.sourceEventId });
    if (relationship) {
      if (input.uploadStorage && input.provider.downloadMedia && input.event.media) {
        listing = await saveInboundListingMedia(db, input, scope, listing, now);
        return result("homes_listing_media_saved_private", relationship, listing.id, 1);
      }
      return result("homes_listing_media_unavailable", text("Private media capture is unavailable right now. Please try the attachment again later. Your saved details remain private."), listing.id, 0);
    }
  }
  if (isRentalListingDescription(body)) {
    const description = await captureHomesListingDescription(db, { ...scope, description: body, sourceEventId: input.sourceEventId, traceId: input.traceId, now, occurredAt: input.event.occurredAt });
    listing = description.listing;
    if (input.event.media && input.uploadStorage && input.provider.downloadMedia && (input.event.messageType === "image" || input.event.messageType === "video")) listing = await saveInboundListingMedia(db, input, scope, listing, now);
    const relationship = await listingRelationshipReply(db, scope, { body: "", sourceEventId: input.sourceEventId });
    return result("homes_listing_details_saved", description.dateQuestion ? text(description.dateQuestion) : relationship ?? nextPrompt(listing, await missingFields(db, scope)), listing.id, 1);
  }
  if (captured) {
    const availabilityDate = !listing.availabilityDate && input.event.messageType === "text" ? parseLocalDate(body.replace(/\.$/, ""), { clock: () => new Date(input.event.occurredAt ?? now) }) : undefined;
    if (availabilityDate?.ok) {
      listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, availabilityDate: availabilityDate.value.date, sourceEventId: input.sourceEventId, traceId: input.traceId, now });
      const relationship = await listingRelationshipReply(db, scope, { body: "", sourceEventId: input.sourceEventId });
      return result("homes_listing_details_saved", relationship ?? nextPrompt(listing, await missingFields(db, scope)), listing.id, 1);
    }
    const relationship = await listingRelationshipReply(db, scope, { body, sourceEventId: input.sourceEventId });
    if (relationship) return result("homes_listing_relationship_needed", relationship, listing.id, 0);
    if (body.startsWith("homes:listing-relationship:")) return result("homes_listing_relationship_saved", nextPrompt(listing, await missingFields(db, scope)), listing.id, 1);
  }
  if (isWithdrawIntent(body)) {
    const withdrawn = await withdrawHomesListing(db, { ...scope, sourceEventId: input.sourceEventId, traceId: input.traceId, now });
    return result("homes_listing_withdrawn", text(`Your ${neoBrand("neo").name} listing has been withdrawn. It is no longer available for matching.`), withdrawn.id, 1);
  }

  const cancelToken = cancelConfirmationToken(body);
  if (cancelToken) {
    try {
      const cancelled = await cancelHomesListingPublication(db, { ...scope, token: cancelToken, sourceEventId: input.sourceEventId, traceId: input.traceId, now });
      return result("homes_listing_review_cancelled", text("Publication cancelled. Your listing is still a private draft. Send the detail you want to change."), cancelled.id, 1);
    } catch {
      return result("homes_listing_confirmation_rejected", homesReply("That publication action is no longer valid. I made no change.", [{ id: "resume", title: "Review listing" }]), listing.id, 0);
    }
  }

  const confirmationToken = publicationConfirmationToken(body);
  if (confirmationToken) {
    try {
      const published = await publishHomesListing(db, {
        ...scope,
        token: confirmationToken,
        confirmationEventId: input.sourceEventId,
        traceId: input.traceId,
        now,
      });
      if ((input as typeof input & { features?: HomesConversationFeatures }).features?.matching !== false && input.event.channelAddress) {
        await evaluateHomesListingMatches(db, {
          tenantId: input.tenantId,
          listingId: published.id,
          routeId: input.routeId,
          channelAddress: {
            businessAccountId: input.event.channelAddress.businessAccountId,
            phoneNumberId: input.event.channelAddress.phoneNumberId,
          },
          sourceEventId: input.sourceEventId,
          traceId: input.traceId,
          now,
          urgencyAccessEnabled: (input as typeof input & { features?: HomesConversationFeatures }).features?.urgencyAccess === true,
        });
      }
      return result("homes_listing_published", text(`Your listing is published on ${neoBrand("neo").name} for free. Your exact location and private media remain protected; ${neoBrand("neo").name} will only use approved listing details for relevant matching.`), published.id, 1);
    } catch {
      return result("homes_listing_confirmation_rejected", homesReply("That publication action is stale, expired, or not yours. Nothing was published.", [{ id: "resume", title: "Review listing" }]), listing.id, 0);
    }
  }

  let notice = "";
  try {
    const corrected = await applyCorrection(db, scope, listing, body, input.sourceEventId, input.traceId, now, (value) => { notice = value; });
    if (corrected) listing = corrected;
    if (input.event.messageType === "location" && input.event.location) {
      listing = await setHomesListingLocation(db, {
        ...scope,
        expectedVersion: listing.version,
        latitude: input.event.location.latitude,
        longitude: input.event.location.longitude,
        source: "whatsapp_shared_location",
        sourceEventId: input.sourceEventId,
        traceId: input.traceId,
        now,
      });
    } else if ((input.event.messageType === "image" || input.event.messageType === "video") && input.event.media) {
      if (!input.uploadStorage || !input.provider.downloadMedia) {
        return result("homes_listing_media_unavailable", text("Private media capture is unavailable right now. Nothing was saved. Please try again later."), listing.id, 0);
      }
      listing = await saveInboundListingMedia(db, input, scope, listing, now);
    } else if (!corrected && body && !isResumeIntent(body)) {
      const answered = await applyCurrentAnswer(db, scope, listing, body, input.sourceEventId, input.traceId, now);
      if (!answered) {
        const field = await currentMissingField(db, scope);
        return result("homes_listing_answer_invalid", homesReply(invalidAnswerPrompt(field), field === "associated fees" ? feeChoices : []), listing.id, 0);
      }
      if (typeof answered === "string") notice = answered;
    } else if (!corrected && body && !isResumeIntent(body)) {
      listing = await getHomesListingOwned(db, scope);
    }
  } catch (error) {
    return error instanceof SavedFeeClarification ? result("homes_listing_input_rejected", text(error.message), listing.id, 1)
      : result("homes_listing_input_rejected", text(safeInputError(error)), listing.id, 0);
  }

  const missing = await missingFields(db, scope);
  if (missing.length > 0) return result("homes_listing_progress", nextPrompt(listing, missing, notice), listing.id, 1);

  try {
    const expiresAt = new Date(Date.parse(now) + 15 * 60_000).toISOString();
    const staged = await stageHomesListingPublication(db, {
      ...scope,
      expectedVersion: listing.version,
      sourceEventId: `${input.sourceEventId}:review`,
      traceId: input.traceId,
      expiresAt,
      now,
    });
    if (`${staged.summary}\n\nPublish this listing?`.length > 1024) {
      return result("homes_listing_review_in_app", text(`Your itemised cost review is too long for a WhatsApp confirmation. Open this listing in the ${neoBrand("neo").name} app to review every charge and confirm publication.`), listing.id, 1);
    }
    return result("homes_listing_review_ready", {
      messageType: "interactive",
      body: `${staged.summary}\n\nPublish this listing?`,
      interactive: {
        type: "button",
        body: `${staged.summary}\n\nPublish this listing?`,
        footerText: "Exact location and media remain private.",
        buttons: [
          { id: staged.token, title: "Confirm publish" },
          { id: `cancel:${staged.token}`, title: "Keep private" },
        ],
      },
    }, listing.id, 1);
  } catch {
    return result("homes_listing_review_unavailable", homesReply("I could not open the current review safely. Nothing was published.", [{ id: "resume", title: "Review listing" }]), listing.id, 0);
  }
}

async function applyCurrentAnswer(
  db: AppDatabase,
  scope: HomesListingScope,
  listing: HomesListing,
  body: string,
  sourceEventId: string,
  traceId: string,
  now: string,
): Promise<boolean | string> {
  const missing = await currentMissingField(db, scope);
  if (missing === "canonical location") {
    await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, areaLabel: body, sourceEventId, traceId, now });
    return true;
  }
  if (missing === "apartment type") {
    await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: body, sourceEventId, traceId, now });
    return true;
  }
  if (missing === "rent and period") {
    const rent = parseRent(body);
    if (!rent) return false;
    await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, ...rent, sourceEventId, traceId, now });
    return true;
  }
  if (missing === "rent periods due upfront") {
    const periods = parseUpfrontPeriods(body, listing.rentPeriod);
    if (periods === undefined) return false;
    await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, rentPeriodsDueUpfront: periods, sourceEventId, traceId, now });
    return true;
  }
  if (missing === "associated fees") {
    const mutation = { ...scope, expectedVersion: listing.version, sourceEventId, traceId, now };
    if (isFeeCompletion(body)) {
      const unread = await listHomesUnclearListingFees(db, mutation, await listRentalFeeTypes(db));
      if (unread.length) {
        await recordHomesUnclearListingFee(db, mutation, { finishRequested: unread });
        throw new SavedFeeClarification(`I couldn't read ${unread.join(", ")}. Send the fee again or say No more fees to finish without it.`);
      }
      await updateHomesListingDetails(db, { ...mutation, feesConfirmed: true });
      return true;
    }
    return saveListingFees(db, mutation, body);
  }
  if (missing === "availability date") {
    const availabilityDate = parseDate(body);
    if (!availabilityDate) return false;
    await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, availabilityDate, sourceEventId, traceId, now });
    return true;
  }
  if (missing === "safe area label") {
    await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, areaLabel: body, sourceEventId, traceId, now });
    return true;
  }
  return false;
}

async function applyCorrection(
  db: AppDatabase,
  scope: HomesListingScope,
  listing: HomesListing,
  body: string,
  sourceEventId: string,
  traceId: string,
  now: string,
  say: (notice: string) => void,
): Promise<HomesListing | undefined> {
  const periodsMatch = body.match(/^(?:change|update|correct)\s+(?:the\s+)?upfront rent\s+(?:to\s+)?(.+)$/i);
  if (periodsMatch) {
    const periods = parseUpfrontPeriods(periodsMatch[1], listing.rentPeriod);
    if (periods === undefined) throw new Error("State the rent payment period, for example 2 years, or not yet confirmed.");
    return await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, rentPeriodsDueUpfront: periods, sourceEventId, traceId, now });
  }
  const feeMatch = body.match(/^(?:add|change|update|correct)\s+(?:the\s+)?fee\s+(.+)$/i);
  const savedFees = feeMatch && await saveListingFees(db, { ...scope, expectedVersion: listing.version, sourceEventId, traceId, now }, feeMatch[1]);
  if (savedFees) {
    say(savedFees);
    return getHomesListingOwned(db, scope);
  }
  const rentMatch = body.match(/^(?:change|update|correct)\s+(?:the\s+)?rent\s+(?:to\s+)?(.+)$/i);
  if (rentMatch) {
    const rent = parseRent(rentMatch[1]);
    if (!rent) throw new Error("Send the corrected rent with monthly or annual, for example ₦3,500,000 annual.");
    return await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, ...rent, sourceEventId, traceId, now });
  }
  const areaMatch = body.match(/^(?:change|update|correct)\s+(?:the\s+)?area\s+(?:to\s+)?(.+)$/i);
  if (areaMatch) return await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, areaLabel: areaMatch[1].trim(), sourceEventId, traceId, now });
  const typeMatch = body.match(/^(?:change|update|correct)\s+(?:the\s+)?(?:type|apartment type)\s+(?:to\s+)?(.+)$/i);
  if (typeMatch) return await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: typeMatch[1].trim(), sourceEventId, traceId, now });
  const dateMatch = body.match(/^(?:change|update|correct)\s+(?:the\s+)?(?:date|availability)\s+(?:to\s+)?(.+)$/i);
  if (dateMatch) {
    const availabilityDate = parseDate(dateMatch[1]);
    if (!availabilityDate) throw new Error("Send the corrected availability as YYYY-MM-DD.");
    return await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, availabilityDate, sourceEventId, traceId, now });
  }
  return undefined;
}

async function saveInboundListingMedia(db: AppDatabase, input: Parameters<typeof processHomesSupplyConversation>[1], scope: HomesListingScope, listing: HomesListing, now: string): Promise<HomesListing> {
  if (!input.uploadStorage || !input.provider.downloadMedia || !input.event.media) throw new Error("Private media capture is unavailable.");
  const media = await listHomesListingMedia(db, scope);
  const classification = mediaClassification(input.event, media.map((item) => item.classification));
  const downloaded = await input.provider.downloadMedia(input.event.media, input.event.messageType === "video" ? { maxBytes: HOMES_MAX_VIDEO_BYTES } : undefined);
  const added = await addHomesListingMedia(db, input.uploadStorage, {
    ...scope,
    expectedVersion: listing.version,
    classification,
    provider: input.provider.name,
    providerMediaId: input.event.media.id,
    providerMessageId: input.event.providerMessageId,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    file: downloaded,
    now,
  });
  const room = input.event.body?.match(/\b(kitchen|bathroom|bedroom|living room)\b/i)?.[1]?.toLowerCase();
  if (room && !added.duplicate) await db.execute('UPDATE homes_listing_media SET room_label=$1 WHERE id=$2 AND tenant_id=$3', [room, added.media.id, input.tenantId]);
  return added.listing;
}

async function missingFields(db: AppDatabase, scope: HomesListingScope): Promise<string[]> {
  const listing = await getHomesListingOwned(db, scope);
  const media = await listHomesListingMedia(db, scope);
  const missing: string[] = [];
  const capturedCosts = await db.queryOne("SELECT listing_id FROM homes_rental_cost_drafts WHERE tenant_id=$1 AND listing_id=$2 AND owner_participant_id=$3", [scope.tenantId, scope.listingId, scope.ownerParticipantId]);
  if (listing.latitude === undefined || listing.longitude === undefined) missing.push("canonical location");
  if (!listing.apartmentType) missing.push("apartment type");
  if (!listing.rentMinorUnits || !listing.rentPeriod) missing.push("rent and period");
  if (!capturedCosts && listing.rentPeriodsDueUpfront === undefined) missing.push("rent periods due upfront");
  if (!capturedCosts && !listing.feesConfirmed) missing.push("associated fees");
  if (!listing.availabilityDate) missing.push("availability date");
  if (!listing.areaLabel) missing.push("safe area label");
  if (!media.some((item) => item.classification === "interior" || item.classification === "walkthrough")) missing.push("interior photo or walkthrough");
  if (!media.some((item) => item.classification === "exterior" || item.classification === "surroundings")) missing.push("exterior or surroundings media");
  if (!listing.rentalCosts) missing.push("cost breakdown review");
  return missing;
}

async function currentMissingField(db: AppDatabase, scope: HomesListingScope): Promise<string> {
  return (await missingFields(db, scope))[0] ?? "review";
}

const feeChoices = [{ id: "No fees", title: "No fees" }, { id: "No more fees", title: "No more fees" }];

function nextPrompt(listing: HomesListing, missing: string[], notice = ""): WhatsAppOutboundMessagePayload {
  const field = missing[0] ?? (listing.latitude === undefined ? "canonical location" : "review");
  const body = notice && field === "associated fees" ? `${notice} Add another fee, or choose No more fees.` : `${notice} ${{
    "canonical location": "Share the property's WhatsApp location while you are at the property, or pin it on the map. The exact coordinates stay private.",
    "apartment type": "What type of home is it? For example: two-bedroom flat, self-contained room, or detached house.",
    "rent and period": "What is the rent and period? For example: ₦3,500,000 annual or ₦450,000 monthly.",
    "rent periods due upfront": `How many ${listing.rentPeriod === "monthly" ? "months" : "years"} of rent are included in Total package? For example: 1 ${listing.rentPeriod === "monthly" ? "month" : "year"}. Choose Unknown if not confirmed.`,
    "associated fees": "Add each charge with its amount, schedule, inclusion, payment timing and refundability. Example: Service charge ₦250,000 annual 1 year included non-refundable. Charges paid separately remain visible. Unknown details stay unconfirmed.",
    "cost breakdown review": `Open this listing in the ${neoBrand("neo").name} app and review its itemised Total package and charges paid separately before publication.`,
    "availability date": "When is it available? Send the date as YYYY-MM-DD.",
    "safe area label": "What area can Neo show to seekers? Give an area only, such as Gwarinpa, Abuja. Do not send the exact address.",
    "interior photo or walkthrough": "Send a private interior photo or short walkthrough video. It will not be echoed back into chat.",
    "exterior or surroundings media": "Now send a private exterior or surroundings photo/video. It will not be echoed back into chat.",
    review: "Review your listing when ready.",
  }[field] ?? "Continue your listing when ready."}`.trim();
  return homesReply(body, field === "associated fees" ? feeChoices : field === "rent periods due upfront" ? [{ id: "unknown", title: "Unknown" }] : field === "review" ? [{ id: "resume", title: "Review listing" }] : []);
}

function invalidAnswerPrompt(field: string): string {
  if (field === "canonical location") return "Please use WhatsApp’s location attachment to share or pin the property location.";
  if (field === "rent and period") return "Send the rent with monthly or annual, for example ₦3,500,000 annual.";
  if (field === "associated fees") return "Add another named fee with its fixed amount and terms, or choose when there are no more fees.";
  if (field === "availability date") return "Send the availability date as YYYY-MM-DD.";
  if (field.includes("media") || field.includes("walkthrough")) return "Please attach the requested photo or video.";
  return `Please send the ${field}.`;
}

function homesScope(
  input: { tenantId: string; conversationIdentity: string; event: WhatsAppInboundWebhookEvent },
  participant: HomesParticipant,
  listing: HomesListing,
): HomesListingScope {
  return {
    tenantId: input.tenantId,
    actorId: input.event.fromPhoneNumber,
    ownerParticipantId: participant.id,
    listingId: listing.id,
    conversationIdentity: input.conversationIdentity,
  };
}

async function findParticipant(db: AppDatabase, tenantId: string, phoneNumber: string): Promise<HomesParticipant | undefined> {
  const phone = normalizeNigerianWhatsAppPhone(phoneNumber);
  const row = await db.queryOne<{ id: string; tenant_id: string; canonical_phone: string; created_at: string; updated_at: string }>(
    "SELECT id, tenant_id, canonical_phone, created_at, updated_at FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2",
    [tenantId, phone],
  );
  return row ? { id: row.id, tenantId: row.tenant_id, canonicalPhone: row.canonical_phone, createdAt: row.created_at, updatedAt: row.updated_at } : undefined;
}

function mediaClassification(event: WhatsAppInboundWebhookEvent, existing: HomesListingMediaClassification[]): HomesListingMediaClassification {
  const caption = event.body?.toLowerCase() ?? "";
  if (/exterior|outside|building|compound/.test(caption)) return "exterior";
  if (/surrounding|street|neighbourhood|neighborhood/.test(caption)) return "surroundings";
  if (/walkthrough|tour/.test(caption) || event.messageType === "video" && !existing.some((item) => item === "interior" || item === "walkthrough")) return "walkthrough";
  if (!existing.some((item) => item === "interior" || item === "walkthrough")) return "interior";
  return event.messageType === "video" ? "surroundings" : "exterior";
}

export function parseRent(value: string): { rentMinorUnits: number; rentPeriod: "monthly" | "annual" } | undefined {
  const period = rentPeriod(value, true);
  const amount = parseListingAmount(value);
  return period && amount ? { rentMinorUnits: amount, rentPeriod: period } : undefined;
}

function parseUpfrontPeriods(value: string, rentPeriod?: "monthly" | "annual"): number | undefined {
  if (/^unknown$/i.test(value.trim())) return 0;
  const match = value.trim().match(/^(\d+)(?:\s*(months?|years?|periods?))?(?:\s+(?:of rent\s+)?upfront)?$/i);
  if (!match) return undefined;
  if (match[2] && !/^period/i.test(match[2]) && (rentPeriod === "monthly" ? !/^month/i.test(match[2]) : !/^year/i.test(match[2]))) return undefined;
  const periods = Number(match[1]);
  return Number.isSafeInteger(periods) && periods > 0 && periods <= 24 ? periods : undefined;
}

export function isFeeCompletion(value: string): boolean {
  return /^(?:(?:no|none)(?:\s+(?:at all|here))?|no (?:(?:more|other|additional) )?(?:fees?|charges?|extras?)(?: here| at all)?|nothing(?: else| more)?|that(?:['’]s| is) all|(?:all )?done|finished)(?:[, ]+(?:thanks|thank you))?[.!?]*$/i.test(value.trim());
}

class SavedFeeClarification extends Error {}

type ListingFee = { label: string; amountMinorUnits: number; cadence: "one_time" | "monthly" | "annual" | "unknown"; dueTiming: "upfront" | "later" | "unknown"; refundable?: boolean; periodsDueUpfront?: number };

const feeAction = "(?:add|include|put|record|change|update)";
const politeStart = new RegExp(String.raw`^\s*(?:(?:please|pls|abeg|kindly|also|and|then)\s+)*(?:(?:(?:can you|could you|will you|would you|i want to|i(?:['’]d| would) like to|let me)\s+)?${feeAction}\s+)?(?:(?:the|a|an|fee)\s+)*`, "i");
const question = /^(?:can|could|would|do|does|how|what|when|where|which|why|is|are|should)\b/i;
const feeTerms = /\b(?:one[ -]?time|non[ -]?refundable|refundable|upfront|included|(?:paid )?separately|later)\b/gi;
const feePeriodUnit = String.raw`months?|years?|periods?`;
const feePeriodCount = new RegExp(String.raw`(?:\b(?:with|for)\s+)?(?<![\w₦#.,-])(\d+)\s*(${feePeriodUnit})\b`, "gi");
const feePeriodWord = new RegExp(String.raw`\b(?:${feePeriodUnit})\b`, "i");

function maskFeeCounts(value: string): string {
  return value.replace(feePeriodCount, count => " ".repeat(count.length));
}

const uncertaintyTail = new RegExp(amountUncertainty.source + ".*$", "is");
const leading = String.raw`(?:\W|(?:the|a|for|of|is|na|it|under|about|around)\b)+`;
const trailing = String.raw`(?:[\s:=–—-]|\b(?:is|na|of|at|to|for|price|costs?|about|around|under|NGN|N)\b)`;
// The last part starts only at the first word of a run. The first part takes a text that is nothing but such words.
const connector = new RegExp(String.raw`^(?=(${leading}))\1(?:${trailing}+$)?|(?<!${trailing})${trailing}+$`, "gi");


function feeLabel(value: string): string {
  value = maskFeeCounts(value);
  const tidy = (part: string) => maskPeriods(part.replace(uncertaintyTail, "")).replace(feeTerms, " ").replace(/\s+/g, " ").replace(connector, "").replace(/\s+/g, " ").trim().slice(0, 100);
  const first = localMoneyTokens(value)[0];
  const written = first && /^[a-z]/i.test(first[0]) && !/\d/.test(first[0]) ? first : undefined;
  const name = written ? tidy(value.slice(0, written.index)) || tidy(value.slice(written.index + written[0].length))
    : tidy(value.replace(/[₦#\d].*$/s, "")) || tidy(value.replace(/^[^₦#\d]*[₦#\d][\d,.]*\s*(?:%|(?:percent|naira|thousand|million|k|m)\b)?/i, "").replace(/[₦#\d].*$/s, ""));
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const everyUncertainty = new RegExp(amountUncertainty.source, "gi");

/**
 * Says for each position whether the text before it names a fee. A label needs no more than the text up to its second amount,
 * so only the first amounts can change the answer, and the text is not read again for every amount in the message.
 */
function namedBefore(piece: string): (position: number) => boolean {
  const value = maskFeeCounts(piece);
  const steps = [...localMoneyTokens(value).slice(0, 3), ...[...value.matchAll(/[₦#\d]/g)].slice(0, 2)].map(({ index }) => index);
  const known = new Map<number, { named: boolean; reads: number }>();
  return (position) => {
    // A text that is cut before a digit inside a word, as in "naira5k", holds an amount that the whole text does not. It is kept apart.
    const passed = steps.filter(step => step < position).length + (/\w/.test(piece[position - 1] ?? "") ? 0.5 : 0), last = known.get(passed);
    // Between two steps, a name can still come from other words, such as "one yearly million", but not later than at the third read.
    if (last?.reads === 3) return last.named;
    const named = !!feeLabel(piece.slice(0, position));
    known.set(passed, { named, reads: (last?.reads ?? 0) + 1 });
    return named;
  };
}

/** Reads every fee in a message. A fee whose amount is not exact is returned as unread, never dropped. `undefined` means the message names no fee. */
export function readListingFees(body: string, feeNames: string[], unanswered: string[] = []): { fees: ListingFee[]; unread: { label: string; question?: string }[] } | undefined {
  const aliases = new Set(feeNames.map(name => name.toLowerCase().replace(/\s+(?:fees?|charge|deposit)$/, "").replace(/[^\w /&-]/g, "")).filter(Boolean));
  const names = [...aliases].join("|");
  const feeNoun = String.raw`(?:fees?|charges?|deposits?|lev(?:y|ies)|bills?)`;
  const known = new RegExp(String.raw`\b(?:${names ? `${names}|` : ""}${feeNoun})\b`, "i");
  const terms = String.raw`(?:${feeTerms.source}|${amountUncertainty.source})`;
  const termRun = new RegExp(String.raw`(?:\s+${terms})*`, "iy");
  const nextFee = new RegExp(String.raw`^(?:\s*(?:%|percent\b))?(?:\s+${terms})*\s+(?!${terms})(?=(${names ? `(?:${names})\\b|` : ""}[a-z][a-z' -]{0,80}\s+${feeNoun}\b))`, "i");
  const message = body.replace(politeStart, "").replace(/\?\s*$/, "");
  if (question.test(message)) return undefined;

  const tokens = localMoneyTokens(message);
  const pieces: string[] = [];
  let start = 0, token = 0, tokenEnd = 0;
  for (const match of message.matchAll(/[;\n]|(?<!\d),|,(?!\s*\d)|\+|&|\b(?:and|plus)\b/gi)) {
    for (; token < tokens.length && tokens[token]!.index < match.index; token++) tokenEnd = Math.max(tokenEnd, tokens[token]!.index + tokens[token]![0].length);
    if (match.index < tokenEnd) continue;
    pieces.push(message.slice(start, match.index), match[0]);
    start = match.index + match[0].length;
  }
  pieces.push(message.slice(start));

  // A part without its own label joins the part before it. The texts of one part are put together at the end.
  const parts: { texts: string[]; length: number }[] = [];
  const oneSpace = (value: string) => value.replace(/\s+/g, " ");
  const whole = ({ texts }: { texts: string[] }) => texts.length > 1 ? oneSpace(texts.join(" ")) : texts[0]!;
  let separator = "";
  for (const piece of pieces) {
    if (/^(?:[;\n,+&]|and|plus)$/i.test(piece)) { separator = piece; continue; }
    if (!piece.trim()) continue;
    const masked = maskPeriods(maskFeeCounts(piece));
    const amounts = localMoneyTokens(masked);
    const ends = [...amounts, ...masked.matchAll(everyUncertainty)].sort((a, b) => a.index - b.index);
    const breaks = new Set<number>();
    let runEnd = 0, next: number | undefined, named: ReturnType<typeof namedBefore> | undefined;
    for (const match of ends) {
      const end = match.index + match[0].length;
      // Every term in a run of terms is followed by the same fee.
      if (end >= runEnd) {
        const gap = nextFee.exec(masked.slice(end));
        // A fragment beginning with an unresolved payment term is not a new fee label.
        next = gap && !feePeriodWord.test(gap[1]!) ? end + gap[0].length : undefined;
        termRun.lastIndex = end;
        runEnd = end + termRun.exec(masked)![0].length;
      }
      if (next !== undefined && (named ??= namedBefore(piece))(match.index)) breaks.add(next);
    }
    const cuts = [0, ...[...breaks].sort((a, b) => a - b), piece.length];
    for (const part of cuts.slice(1).flatMap((cut, index) => piece.slice(cuts[index], cut).split("\n")).map(value => value.replace(politeStart, "").trim())) {
      const last = parts.at(-1), label = feeLabel(part);
      // A label has about 100 characters at most, so a longer part is not a name that another name can join.
      const previous = last && last.length < 200 && /^(?:and|&)$/i.test(separator) ? whole(last) : undefined;
      const compound = `${previous} ${separator} ${label}`.toLowerCase();
      const reverse = `${label} ${separator} ${previous}`.toLowerCase();
      const joinsName = !!previous && !localMoneyTokens(previous).length && feeLabel(previous).length === previous.length
        && (aliases.has(compound) || aliases.has(reverse) || (!known.test(previous) && !known.test(label)));
      if (last && (joinsName || !label)) {
        if (last.texts.length === 1) last.length = (last.texts[0] = oneSpace(last.texts[0]!)).length;
        for (const text of joinsName ? [separator, part] : [part]) {
          if (text || last.texts.at(-1)) last.length += 1 + (last.texts[last.texts.length] = oneSpace(text)).length;
        }
      } else parts.push({ texts: [part], length: part.length });
    }
  }
  const waiting = unanswered[0];
  const fees: ListingFee[] = [], unread: { label: string; question?: string }[] = [];
  for (let part of parts.map(whole)) {
    const waived = /^(?:no|without)\s+(.+)$/i.exec(part);
    if (waived && !scanLocalValues(part, "listing").amounts.length && known.test(part) && !amountUncertainty.test(part)) part = `${waived[1]} 0`;
    const amountText = maskFeeCounts(part);
    let amount: number | undefined, choice: string | undefined;
    try { if (!/%|\bpercent\b|\beach\b|\d,\s+\d/i.test(maskPeriods(amountText))) amount = parseListingAmount(amountText, true); } catch (error) { choice = (error as Error).message; }
    const label = feeLabel(part);
    if (waiting?.startsWith("₦") && part.length === label.length && known.test(label)) {
      part = `${label} ${waiting}`;
      amount = parseListingAmount(part, true);
    }
    if (amount === undefined && !/\d/.test(part) && !known.test(part)) continue;
    const waitingLabel = waiting && !waiting.startsWith("₦") ? waiting : undefined;
    const name = label || waitingLabel;
    const counts = [...part.matchAll(feePeriodCount)];
    const cadence = rentPeriod(amountText, true) ?? (/\bone[ -]?time\b/i.test(part) ? "one_time" : "unknown");
    const dueTiming = /\b(?:upfront|included)\b/i.test(part) ? "upfront" : /\b(?:later|separately)\b/i.test(part) ? "later" : "unknown";
    const periodsDueUpfront = counts.length === 1 && dueTiming === "upfront"
      ? parseUpfrontPeriods(`${counts[0]![1]} ${counts[0]![2]}`, cadence === "monthly" ? "monthly" : "annual") : undefined;
    if (counts.length && periodsDueUpfront === undefined) choice = "How many fee periods are due upfront? Send the fee again with that number.";
    if (!name || amount === undefined || choice) {
      unread.push({ label: name ?? (amount === undefined ? part.slice(0, 100) : formatNaira(amount)), ...(choice ? { question: choice } : {}) });
      continue;
    }
    const refundable = /\bnon[ -]?refundable\b/i.test(part) ? false : /\brefundable\b/i.test(part) ? true : undefined;
    fees.push({ label: name, amountMinorUnits: amount, cadence, dueTiming,
      ...(periodsDueUpfront !== undefined ? { periodsDueUpfront } : {}), ...(refundable !== undefined ? { refundable } : {}) });
  }
  return fees.length || unread.length ? { fees, unread } : undefined;
}

async function saveListingFees(db: AppDatabase, scope: HomesListingScope & {
  expectedVersion: number; sourceEventId: string; traceId: string; now: string;
}, body: string): Promise<string | false> {
  const feeTypes = await listRentalFeeTypes(db);
  const feeNames = feeTypes.filter(type => !type.customNameRequired).flatMap(type => [type.displayName, type.shortName ?? type.displayName, ...type.aliases]);
  const read = readListingFees(body, feeNames, await listHomesUnclearListingFees(db, scope, feeTypes, "before"));
  if (!read) return false;
  const before = new Set((await listHomesListingFees(db, scope)).map(fee => homesFeeKey(fee.label, feeTypes)));
  const done = read.fees.map(({ label, amountMinorUnits }) => amountMinorUnits ? `Saved ${label} ${formatNaira(amountMinorUnits)}.`
    : before.has(homesFeeKey(label, feeTypes)) ? `Removed ${label}.` : `${label} is not on this listing.`).join(" ");
  const unanswered = await db.transaction(async tx => {
    let { expectedVersion } = scope;
    for (const [index, fee] of read.fees.entries()) {
      ({ version: expectedVersion } = await replaceHomesListingFee(tx, { ...scope, ...fee, expectedVersion, removeIfZero: true, feeTypes, sourceEventId: index ? `${scope.sourceEventId}:${index}` : scope.sourceEventId }));
    }
    if (read.unread.length) await recordHomesUnclearListingFee(tx, { ...scope, expectedVersion }, { labels: read.unread.map(({ label }) => label) });
    return listHomesUnclearListingFees(tx, scope, feeTypes, "after");
  });
  const first = unanswered[0];
  if (!first) return done;
  const choice = read.unread.find(({ label }) => label === first)?.question;
  throw new SavedFeeClarification([done, choice ?? (first.startsWith("₦") ? `What is ${first} for? Send the fee name and amount, like: Legal fee ${first}.`
    : `I couldn't read the amount for ${unanswered.join(", ")}. Add ₦ before the exact amount, like: ${first} ₦100,000.`)].filter(Boolean).join(" "));
}

function parseListingAmount(value: string, allowZero = false): number | undefined {
  if (negation.test(value) || amountUncertainty.test(value)) return undefined;
  const { amounts } = scanLocalValues(value, "listing");
  const [amount] = amounts;
  if (!amount) return undefined;
  if (amount.range || amounts.length > 1) {
    const choices = amounts.flatMap(({ money }) => !money.ok ? [] : money.value.qualifier === "range" ? [money.value.minimumMinorUnits, money.value.maximumMinorUnits] : [money.value.minorUnits]);
    throw new Error(`Which listing amount do you mean, ${choices.map(formatNaira).join(" or ")}?`);
  }
  return amount.qualifier === "exact" && amount.money.ok && amount.money.value.qualifier === "exact" && (allowZero || amount.money.value.minorUnits > 0)
    ? amount.money.value.minorUnits : undefined;
}

function parseDate(value: string): string | undefined {
  const dateText = value.trim().replace(/\.$/, "");
  const exact = dateText.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!exact) return undefined;
  const date = new Date(`${exact[1]}-${exact[2]}-${exact[3]}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== dateText ? undefined : dateText;
}

function publicationConfirmationToken(value: string): string | undefined {
  const trimmed = value.trim();
  return /^confirm:homes:publish_listing:[0-9a-f-]{36}:[0-9a-f]{64}$/i.test(trimmed) ? trimmed : undefined;
}

function cancelConfirmationToken(value: string): string | undefined {
  const trimmed = value.trim();
  const token = trimmed.startsWith("cancel:") ? trimmed.slice("cancel:".length) : undefined;
  return token && publicationConfirmationToken(token) ? token : undefined;
}

function isWithdrawIntent(value: string): boolean { return /^(?:withdraw|remove|delete)(?: my)? listing$/i.test(value.trim()); }
function isResumeIntent(value: string): boolean { return /^(?:resume|continue|hi|hello|hey|help|menu)$/i.test(value.trim()); }
function safeInputError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /Homes|media|listing|rent|date|fee|changed/i.test(message) ? `${message} Nothing else was changed.` : "I could not save that safely. Nothing else was changed; please try again.";
}
function text(body: string): WhatsAppOutboundMessagePayload { return { messageType: "text", body }; }
function homesEntryMenu(): WhatsAppOutboundMessagePayload {
  const choices = confirmedChoices([
    { feature: "home_search", id: "Find an apartment", title: "Find an apartment" },
    { feature: "home_listing", id: "List an apartment", title: "List an apartment" },
  ]);
  const body = neoIntroduction(choices.length > 0);
  if (choices.length === 0) return text(body);
  return { messageType: "interactive", body, interactive: { type: "button", body, buttons: [...choices, { id: "help", title: "Help" }] } };
}
function result(outcome: string, message: WhatsAppOutboundMessagePayload, listingId: string | undefined, writes: 0 | 1): HomesSupplyConversationResult {
  return { outcome, message, ...(listingId ? { listingId } : {}), writes };
}
