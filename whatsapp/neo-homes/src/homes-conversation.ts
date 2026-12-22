import { formatNaira } from "../../../platform/neo-api/src/homes/homes-costs";
import { scanLocalValues, parseLocalDate, parseLocalMoney } from "../../../platform/neo-api/src/shared/local-values";
import { neoBrand } from "../../../platform/neo-api/src/shared/brand";
import { processHomesRenterConversation } from "./homes-renter-conversation";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { normalizeNigerianWhatsAppPhone } from "../../../platform/neo-api/src/shared/phone";
import { canonicalEntryFromVerifiedRoute, type CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import type { UploadStorage } from "../../../platform/neo-api/src/shared/uploads";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload, WhatsAppProvider } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { processHomesDemandConversation } from "./homes-demand-conversation";
import { processHomesConnectionConversation } from "./homes-connection-conversation";
import { evaluateHomesListingMatches } from "../../../platform/neo-api/src/homes/homes-matching";
import {
  addHomesListingMedia,
  cancelHomesListingPublication,
  createOrResumeHomesListingDraft,
  findCurrentHomesListing,
  findOpenHomesListing,
  getHomesListingOwned,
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
import { homesAmountChoice, isHomesDemandIntent, isHomesSupplyIntent } from "../../../platform/neo-api/src/homes/homes-language";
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

export async function processHomesConversation(
  db: AppDatabase,
  input: Parameters<typeof processHomesSupplyConversation>[1] & { features?: HomesConversationFeatures },
): Promise<HomesSupplyConversationResult> {
  input = { ...input, canonical: homesCanonicalEntry(input) };
  const renter = await processHomesRenterConversation(db, input);
  if (renter) return renter;
  const features = input.features ?? { supply: true, demand: true, matching: true };
  const body = input.event.body?.trim() ?? "";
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
    if (/^(?:hi|hello|hey|help|menu)$/i.test(body)) {
      return result("homes_entry_menu", homesEntryMenu(), undefined, 0);
    }
    return result(
      isHomesDemandIntent(body) ? "homes_demand_entry" : "homes_entry_clarification",
      text(isHomesDemandIntent(body)
        ? "Tell me the apartment you need, in your own words. For example: “2 bedroom around Gwarinpa, nothing pass ₦4m.”"
        : `I’m ${neoBrand("neo").name}. I can help you find an apartment or list one you are moving out of or represent. Tap a choice or tell me what you need.`),
      undefined,
      0,
    );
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

  try {
    const corrected = await applyCorrection(db, scope, listing, body, input.sourceEventId, input.traceId, now);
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
    } else if (!corrected && body && !isResumeIntent(body) && !(await applyCurrentAnswer(db, scope, listing, body, input.sourceEventId, input.traceId, now))) {
      const field = await currentMissingField(db, scope);
      return result("homes_listing_answer_invalid", homesReply(invalidAnswerPrompt(field), field === "associated fees" ? [{ id: "No fees", title: "No fees" }, { id: "No more fees", title: "No more fees" }] : []), listing.id, 0);
    } else if (!corrected && body && !isResumeIntent(body)) {
      listing = await getHomesListingOwned(db, scope);
    }
  } catch (error) {
    return result("homes_listing_input_rejected", text(safeInputError(error)), listing.id, error instanceof SavedFeeClarification ? 1 : 0);
  }

  const missing = await missingFields(db, scope);
  if (missing.length > 0) return result("homes_listing_progress", nextPrompt(listing, missing), listing.id, 1);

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
): Promise<boolean> {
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
      const unread = await listHomesUnclearListingFees(db, mutation);
      if (unread.length) {
        await recordHomesUnclearListingFee(db, mutation, { finishRequested: unread });
        throw new SavedFeeClarification(`I couldn't read ${unread.join(", ")}. Send the fee again or say No more fees to finish without it.`);
      }
      await updateHomesListingDetails(db, { ...mutation, feesConfirmed: true });
      return true;
    }
    if (!looksLikeFeeAttempt(body)) return false;
    await saveListingFee(db, mutation, body);
    return true;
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
): Promise<HomesListing | undefined> {
  const periodsMatch = body.match(/^(?:change|update|correct)\s+(?:the\s+)?upfront rent\s+(?:to\s+)?(.+)$/i);
  if (periodsMatch) {
    const periods = parseUpfrontPeriods(periodsMatch[1], listing.rentPeriod);
    if (periods === undefined) throw new Error("State the rent payment period, for example 2 years, or not yet confirmed.");
    return await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, rentPeriodsDueUpfront: periods, sourceEventId, traceId, now });
  }
  const feeMatch = body.match(/^(?:add|change|update|correct)\s+(?:the\s+)?fee\s+(.+)$/i);
  if (feeMatch) return saveListingFee(db, { ...scope, expectedVersion: listing.version, sourceEventId, traceId, now }, feeMatch[1]);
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

function nextPrompt(listing: HomesListing, missing: string[]): WhatsAppOutboundMessagePayload {
  const field = missing[0] ?? (listing.latitude === undefined ? "canonical location" : "review");
  const body = ({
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
  }[field] ?? "Continue your listing when ready.");
  return homesReply(body, field === "associated fees" ? [{ id: "No fees", title: "No fees" }, { id: "No more fees", title: "No more fees" }] : field === "rent periods due upfront" ? [{ id: "unknown", title: "Unknown" }] : field === "review" ? [{ id: "resume", title: "Review listing" }] : []);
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
  const period = /\b(?:month|monthly|per month)\b/i.test(value) ? "monthly" : /\b(?:year|yearly|annual|annually|per year)\b/i.test(value) ? "annual" : undefined;
  const amount = parseListingAmount(value);
  return period && amount ? { rentMinorUnits: amount, rentPeriod: period } : undefined;
}

function parseUpfrontPeriods(value: string, rentPeriod?: "monthly" | "annual"): number | undefined {
  if (/^unknown$/i.test(value.trim())) return 0;
  const match = value.trim().match(/^(\d+)\s*(months?|years?|periods?)?(?:\s+(?:of rent\s+)?upfront)?$/i);
  if (!match) return undefined;
  if (match[2] && !/^period/i.test(match[2]) && (rentPeriod === "monthly" ? !/^month/i.test(match[2]) : !/^year/i.test(match[2]))) return undefined;
  const periods = Number(match[1]);
  return Number.isSafeInteger(periods) && periods > 0 && periods <= 24 ? periods : undefined;
}

export function isFeeCompletion(value: string): boolean {
  return /^(?:(?:no|none)(?:\s+(?:at all|here))?|no (?:(?:more|other|additional) )?(?:fees?|charges?|extras?)(?: here| at all)?|nothing(?: else| more)?|that(?:['’]s| is) all|(?:all )?done|finished)(?:[, ]+(?:thanks|thank you))?[.!?]*$/i.test(value.trim());
}

export function looksLikeFeeAttempt(value: string): boolean {
  return (/\d/.test(value) || (!/\?\s*$/.test(value) && /\b(?:legal|agency|agent|broker|service|maintenance|caution|security|fees?|charges?|deposit)\b/i.test(value)))
    && !/^(?:can|could|would|do|does|how|what|when|where|which|why|is|are|should)\b/i.test(value.trim());
}

function listingFeeLabel(value: string): string {
  return value.replace(/[₦\d].*$/s, "")
    .replace(/\b(?:monthly|annual|annually|one[ -]time|non[ -]?refundable|refundable|upfront|later)\b/gi, "")
    .replace(/\s*(?:(?:\bprice(?: is| na| of)?|\bis|\bna|\bNGN|\bN)|[:=-]+)\s*$/i, "").trim();
}

class SavedFeeClarification extends Error {}

async function saveListingFee(db: AppDatabase, scope: HomesListingScope & {
  expectedVersion: number; sourceEventId: string; traceId: string; now: string;
}, body: string): Promise<HomesListing> {
  let fee: ReturnType<typeof parseFee>;
  try {
    fee = parseFee(body);
  } catch (error) {
    await recordHomesUnclearListingFee(db, scope, { label: listingFeeLabel(body).replace(/\s+(?:amount pending|unknown(?: yet)?|pending|is negotiable|uncertain)[.!]*$/i, "").slice(0, 100) });
    throw new SavedFeeClarification(error instanceof Error ? error.message : "I couldn't read the fee.");
  }
  return replaceHomesListingFee(db, { ...scope, ...fee, removeIfZero: true });
}

export function parseFee(value: string): { label: string; amountMinorUnits: number; cadence: "one_time" | "monthly" | "annual" | "unknown"; dueTiming: "upfront" | "later" | "unknown"; refundable?: boolean; periodsDueUpfront?: number } {
  const amount = parseListingAmount(value, true);
  if (amount === undefined) throw new Error("I couldn't read the fee amount. Add ₦ before the exact amount, like: Legal fee ₦100,000.");
  const cadence = /\b(?:month|monthly|per month)\b/i.test(value) ? "monthly" : /\b(?:year|annual|annually|per year)\b/i.test(value) ? "annual" : /\bone[ -]time\b/i.test(value) ? "one_time" : "unknown";
  const dueTiming = /\b(?:upfront|included)\b/i.test(value) ? "upfront" : /\b(?:later|paid separately)\b/i.test(value) ? "later" : "unknown";
  const refundable = /\bnon[ -]?refundable\b/i.test(value) ? false : /\brefundable\b/i.test(value) ? true : undefined;
  const label = listingFeeLabel(value);
  if (!label) throw new Error("I couldn't read the fee name. Send the name and exact amount, like: Legal fee ₦100,000.");
  const periodMatch = value.match(/\b(\d+)\s+(months?|years?|periods?)\s+(?:due\s+)?(?:upfront|included)\b/i);
  const periodsDueUpfront = periodMatch ? parseUpfrontPeriods(`${periodMatch[1]} ${periodMatch[2]}`, cadence === "monthly" ? "monthly" : "annual") : undefined;
  if (periodMatch && periodsDueUpfront === undefined) throw new Error("I couldn't read how many fee periods are due upfront. Send the fee again with that number.");
  return { label, amountMinorUnits: amount, cadence, dueTiming, ...(periodsDueUpfront !== undefined ? { periodsDueUpfront } : {}), ...(refundable !== undefined ? { refundable } : {}) };
}

function parseListingAmount(value: string, allowZero = false): number | undefined {
  const [amount, extra] = scanLocalValues(value, "listing").amounts;
  const other = amount?.range ?? extra;
  if (amount && other) {
    const range = amount.range && parseLocalMoney(`${amount.token} to ${other.token}`, { declaredCurrency: amount.declared || other.declared });
    const choices = range && range.ok && range.value.qualifier === "range"
      ? [range.value.minimumMinorUnits, range.value.maximumMinorUnits].map(formatNaira) : [amount, other].map(homesAmountChoice);
    throw new Error(`Which listing amount do you mean, ${choices.join(" or ")}?`);
  }
  if (!amount || amount.qualifier !== "exact") return undefined;
  const parsed = parseLocalMoney(amount.token, { declaredCurrency: amount.declared });
  return parsed.ok && parsed.value.qualifier === "exact" && (allowZero || parsed.value.minorUnits > 0)
    ? parsed.value.minorUnits : undefined;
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
  const body = `Hi, I’m ${neoBrand("neo").name}. Tell me what you need, or choose an option below.`;
  return { messageType: "interactive", body, interactive: { type: "button", body, buttons: [
    { id: "Find an apartment", title: "Find an apartment" },
    { id: "List an apartment", title: "List an apartment" },
    { id: "help", title: "Help" },
  ] } };
}
function result(outcome: string, message: WhatsAppOutboundMessagePayload, listingId: string | undefined, writes: 0 | 1): HomesSupplyConversationResult {
  return { outcome, message, ...(listingId ? { listingId } : {}), writes };
}
