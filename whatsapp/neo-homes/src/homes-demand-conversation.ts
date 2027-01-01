import { homesStaffOwnsConversation, requestHomesOperation } from "../../../platform/neo-api/src/homes/homes-renter-journey";
import { declineHomesConfirmation } from "../../../platform/neo-api/src/homes/homes-confirmation-decline";
import type { CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { normalizeNigerianWhatsAppPhone } from "../../../platform/neo-api/src/shared/phone";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { HomesSupplyConversationResult } from "./homes-conversation";
import { homesReply, type HomesChoice } from "./homes-replies";
import {
  confirmHomesSearchAction,
  createOrResumeHomesSearchDraft,
  findHomesSearchDraft,
  getHomesSearchOwned,
  homesPendingBudget,
  homesSearchMissingFields,
  listHomesSearches,
  setHomesSearchReferenceLocation,
  stageHomesSearchAction,
  updateHomesSearch,
  type HomesSearchAction,
  type HomesSearchScope,
  type HomesSearchSubscription,
} from "../../../platform/neo-api/src/homes/homes-searches";
import { setHomesSearchAlertConsent } from "../../../platform/neo-api/src/homes/mobile-privacy-notifications/alert-consents";
import { readHomesNotificationPreferences } from "../../../platform/neo-api/src/homes/mobile-privacy-notifications/notifications";
import { apartmentAlertsStopped } from "../../../platform/neo-api/src/shared/notifications/preferences";
import { evaluateHomesSearchMatches } from "../../../platform/neo-api/src/homes/homes-matching";
import { findHomesRequestedListings } from "../../../platform/neo-api/src/homes/homes-matching";
import { getHomesMobilePublishedListing } from "../../../platform/neo-api/src/homes/mobile-listings/service";
import { formatNaira, homesCostBreakdown } from "../../../platform/neo-api/src/homes/homes-costs";
import type { HomesParticipant } from "../../../platform/neo-api/src/homes/homes-listings";
import {
  extractHomesFollowUpDemandCriteria,
  homesAreaUnreadNote,
  extractHomesInitialDemandCriteria,
  homesBudgetQuestion,
  homesLocalValueClarification,
  isHomesDemandIntent,
  readHomesSearchEdit,
  type HomesDemandCriteriaExtraction,
} from "../../../platform/neo-api/src/homes/homes-language";
import {
  normalizeReplyText,
  offerIdFromControlId,
  resolveOfferReply,
  type Interaction,
  type InteractionScope,
  type PresentationOffer,
  type RejectionReason,
} from "../../../platform/neo-api/src/shared/presentation";
import {
  HOMES_OFFER_PURPOSE,
  HOMES_OFFER_TTL_MS,
  hasDeclinedHomesAlerts,
  isHomesOfferDeclined,
  isHomesOfferRetired,
  HOMES_ALERTS_PURPOSE,
  recordHomesAlertsDeclined,
  renderHomesOffer,
  retireHomesOffer,
} from "./homes-offers";

/** The draft-search steps wired through the shared presentation engine. */
const MOVE_IN_DATE_OFFER_PURPOSE = "homes:search:set-move-in";
const CONSENT_OFFER_PURPOSE = HOMES_ALERTS_PURPOSE;
/** Typed words that decline the alerts question whenever it is the next thing missing. */
/** Names one saved search, its version and when the button expires, so an old button cannot act on another search. */
const ALERTS_TAP = /^homes:search:alerts:([0-9a-f-]{36}):(\d+):(\d+)$/i;
const ALERTS_ACCEPT = /^(?:yes,? )?notify me[.!]*$/i;
const ALERTS_DECLINE = /^(?:no|no thanks|not now|don't notify me|do not notify me)$/i;
/** Ordinal replies ("1st", "the 2nd", "the third one") resolve to a position and must not on this step. */
const ORDINAL_REPLY = /^(?:the\s+)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|1st|2nd|3rd|4th|5th|6th|7th|8th|9th|10th)(?:\s+(?:one|option|choice|item))?$/;

export async function processHomesDemandConversation(
  db: AppDatabase,
  input: {
    tenantId: string; conversationIdentity: string; routeId: string; sourceEventId: string; traceId: string;
    event: WhatsAppInboundWebhookEvent; now?: string; features?: { matching: boolean; urgencyAccess?: boolean; demand?: boolean };
    canonical?: CanonicalParticipantContext;
    /** True when the entry handler already resolved a tap; skips the typed offer resolution. */
    skipOfferResolution?: boolean;
  },
): Promise<HomesSupplyConversationResult | undefined> {
  let body = input.event.body?.trim() ?? "";
  const now = input.now ?? new Date().toISOString();
  const sourceTime = input.event.occurredAt ?? input.now;
  let participant = await findParticipant(db, input.tenantId, input.event.fromPhoneNumber);
  let draft = participant ? await findHomesSearchDraft(db, { tenantId: input.tenantId, participantId: participant.id, conversationIdentity: input.conversationIdentity }) : undefined;
  // Resolve an engine-rendered presentation offer before any other handling, so a matched
  // typed reply (number or exact label) performs no planner/model work; ordinals and anything
  // else fall through to today's behaviour (a tap is intercepted earlier, in the entry handler).
  if (draft && participant && input.skipOfferResolution !== true) {
    const offered = await resolveHomesSearchOfferReply(db, { tenantId: input.tenantId, sourceEventId: input.sourceEventId, traceId: input.traceId, event: input.event }, participant, draft, now);
    if (offered.kind === "declined") return rejectedOfferReply("declined", draft.id);
    if (offered.kind === "matched") body = offered.reply;
  }
  const actionFromToken = searchActionToken(body);
  const requestedSearch = /^(?:find|show|search(?: for)?)(?: me)?(?: some| available)? (?:an? |more )?(?:apartments?|homes?|matches|flats?)(?: please)?[.!?]?$/i.test(body);
  if (draft && requestedSearch) body = "resume";
  if (!draft && participant && requestedSearch) {
    const current = (await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id })).find(search => search.status === "active" || search.status === "paused");
    if (current) return await requestedResults(db, input, current, now);
  }

  const keep = body.match(/^homes:search:keep(?::([0-9a-f-]{36}))?$/i);
  if (keep) {
    const declined = keep[1] ? await declineHomesConfirmation(db, { tenantId: input.tenantId, confirmationId: keep[1], actorId: input.event.fromPhoneNumber, conversationIdentity: input.conversationIdentity, now }) : undefined;
    const searches = participant ? await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id, includeDeleted: true }) : [];
    const current = searches.find((item) => item.id === declined?.subjectId) ?? draft ?? searches.find((item) => item.status === "active" || item.status === "paused");
    if (declined?.status === "already_confirmed") {
      const choices = current?.status === "active" || current?.status === "paused" ? searchStatusChoices(current.status) : [{ id: "new home search", title: "New home search" }];
      return response("homes_search_review_kept", homesReply(`That was already confirmed, so “Not now” did not undo it.${current ? ` Your Homes search is ${current.status}.` : ""}`, choices), 0, current?.id);
    }
    const state = current?.status === "active" ? "active" : current?.status === "paused" ? "paused" : "private and not active";
    return response("homes_search_review_kept", homesReply(`No change was made. Your Homes search remains ${state}.`, [{ id: "resume", title: "Continue search" }]), declined?.status === "cancelled" ? 1 : 0, current?.id);
  }

  if (actionFromToken && participant) {
    const searches = await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id, includeDeleted: true });
    const tokenId = body.split(":")[3];
    const confirmation = tokenId ? await db.queryOne<{ subject_id: string }>("SELECT subject_id FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = 'homes'", [tokenId, input.tenantId]) : undefined;
    const search = searches.find((item) => item.id === confirmation?.subject_id);
    if (!search) return response("homes_search_confirmation_rejected", "That search action is invalid or not yours. Nothing changed.", 0);
    const scope = searchScope(input, participant, search);
    try {
      const updated = await confirmHomesSearchAction(db, { ...scope, urgencyAccessEnabled: input.features?.urgencyAccess === true, action: actionFromToken, token: body, confirmationEventId: input.sourceEventId, traceId: input.traceId, now });
      if (updated.status === "active" && input.features?.matching !== false && input.event.channelAddress) {
        const matches = await evaluateHomesSearchMatches(db, {
          tenantId: input.tenantId,
          subscriptionId: updated.id,
          routeId: input.routeId,
          channelAddress: {
            businessAccountId: input.event.channelAddress.businessAccountId,
            phoneNumberId: input.event.channelAddress.phoneNumberId,
          },
          sourceEventId: input.sourceEventId,
          traceId: input.traceId,
          now,
          urgencyAccessEnabled: input.features?.urgencyAccess === true,
        });
        if(matches.eligible.length===0)await requestHomesOperation(db,{tenantId:input.tenantId,participantId:participant.id},{kind:'sourcing',question:updated.hardRequirements?`Find options meeting these non-negotiable requirements: ${updated.hardRequirements}. Listing details are unconfirmed.`:'No current eligible supply. Please source options without broadening the confirmed search.',sourceEventId:`sourcing:${updated.id}:v${updated.version}`});
      }
      return response(`homes_search_${updated.status}`, updated.status === "active"
        ? "Your Homes search is active. Ordinary relevant matching is free; Neo will only alert you with your consent."
        : updated.status === "paused" ? "Your Homes search is paused. No new alerts will be sent for it."
          : updated.status==="completed" ? "Your Homes search is complete. No new discovery alerts will be sent." : "Your Homes search was deleted and its private criteria and reference location were cleared.", 1, updated.id);
    } catch {
      return response("homes_search_confirmation_rejected", "That search action is stale, expired, or not yours. Nothing changed.", 0, search.id);
    }
  }

  if (!draft && participant && /^(?:(?:pause|resume|delete|complete)(?: my)? search|pause this|I found somewhere)$/i.test(body)) {
    const verb = /^(?:complete|I found somewhere)/i.test(body) ? "complete_search" : body.toLowerCase().startsWith("pause") ? "pause_search" : body.toLowerCase().startsWith("delete") ? "delete_search" : "resume_search";
    const desiredStatus = verb === "pause_search" ? "active" : verb === "resume_search" ? "paused" : undefined;
    const search = (await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id })).find((item) => !desiredStatus || item.status === desiredStatus);
    if (!search) return response("homes_search_not_found", "I could not find a current search for that action. Nothing changed.", 0);
    return await stageAction(db, input, participant, search, verb, now);
  }

  if (!draft && participant && (/^(?:I\s+)?(?:change|update|raise|lower|remove|rent|annual rent|total upfront|must|prefer|require)/i.test(body) || readHomesSearchEdit(body, sourceTime, {}))) {
    const candidates=(await listHomesSearches(db,{tenantId:input.tenantId,participantId:participant.id})).filter(s=>s.status==='active'||s.status==='paused');
    if(candidates.length!==1)return response("homes_search_edit_ambiguous","Name the search you want to change. No search changed.",0);
    draft=candidates[0];
    const amountEdit=body.match(/^(?:raise|lower)(?: it| (?:the )?budget)?\s+to\s+(.+)$/i);
    if(amountEdit){if(draft.maxRentMinorUnits&&!draft.maxUpfrontMinorUnits)body=`rent ${amountEdit[1]} ${draft.maxRentPeriod}`;else if(draft.maxUpfrontMinorUnits&&!draft.maxRentMinorUnits)body=`total upfront ${amountEdit[1]}`;else return response('homes_search_edit_clarification','Which limit should change: rent only or Total package? Nothing changed.',0,draft.id);}
    if(/^remove\b/i.test(body))return response("homes_search_edit_clarification","Send the replacement area. Neo will not silently broaden your search.",0,draft.id);
  }

  const alertsTap = body.match(ALERTS_TAP);
  if (participant && (alertsTap || (!draft && ALERTS_ACCEPT.test(body)))) {
    const answer = await turnAlertsBackOn(db, input, participant, alertsTap, now);
    if (answer) return answer;
  }

  if (!draft && !isHomesDemandIntent(body)) {
    if (!participant) return undefined;
    const searches = await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id });
    const current = searches.find((item) => item.status === "active" || item.status === "paused");
    if (!current || !/^(?:resume|continue|hi|hello|hey|menu)$/i.test(body)) return undefined;
    const status = `Your latest Homes search is ${current.status}.`;
    const stopped = (await stoppedSearches(db, participant, input.tenantId, now)).find((search) => search.id === current.id);
    if (!stopped) {
      return response("homes_search_status", homesReply(status, searchStatusChoices(current.status)), 0, current.id);
    }
    const blocked = await apartmentAlertsStopped(db, participant.canonicalPhone, { at: now, eventId: input.sourceEventId });
    return response("homes_search_status", homesReply(`${status} ${blocked ? ALERTS_BLOCKED : "Its alerts are off because you stopped them. To turn them on again, tap Turn on alerts or reply “notify me”."}`,
      [...(blocked ? [] : [alertsButton(stopped, now, "Turn on alerts")]), ...searchStatusChoices(current.status)]), 0, current.id);
  }

  if (!draft) {
    const created = await createOrResumeHomesSearchDraft(db, {
      tenantId: input.tenantId, actorId: input.event.fromPhoneNumber, phoneNumber: input.event.fromPhoneNumber,
      conversationIdentity: input.conversationIdentity, sourceRouteId: input.routeId, sourceEventId: input.sourceEventId,
      traceId: input.traceId, now, canonical: input.canonical, inboundEventId: input.sourceEventId,
    });
    participant = created.participant;
    draft = created.subscription;
    const extraction = /^find an apartment$/i.test(body) ? { criteria: {} } : extractHomesFollowUpDemandCriteria(body, sourceTime);
    const extracted = extraction.criteria;
    if (Object.keys(extracted).length > 0) {
      draft = await updateHomesSearch(db, { ...searchScope(input, participant, draft), expectedVersion: draft.version, ...extracted, sourceEventId: `${input.sourceEventId}:criteria`, traceId: input.traceId, now });
    }
    const clarification = clarificationPrompt(extraction);
    const areaNote = homesAreaUnreadNote(extraction.areaUnread) ?? "";
    if (clarification) return response("homes_search_clarification_needed", withNote(areaNote, { messageType: "text", body: clarification }), 1, draft.id);
    const missing = await homesSearchMissingFields(db, searchScope(input, participant, draft));
    if (missing.every(field => field === "notification consent")) return { ...await requestedResults(db, input, draft, now), writes: 1 };
    return response("homes_search_started", withNote(areaNote, await renderDemandPrompt(db, input, participant, draft, missing[0], now)), 1, draft.id);
  }

  const scope = searchScope(input, participant!, draft);
  const before = draft;
  let note = "", shortNote = "";
  if (input.event.messageType === "location" && input.event.location) {
    draft = await setHomesSearchReferenceLocation(db, {
      ...scope, expectedVersion: draft.version, latitude: input.event.location.latitude, longitude: input.event.location.longitude,
      source: "whatsapp_shared_location", sourceEventId: input.sourceEventId, traceId: input.traceId, now,
    });
  } else if (input.event.messageType !== "text" && input.event.messageType !== "interactive") {
    return response("homes_search_input_unsupported", await renderDemandPrompt(db, input, participant!, draft, (await homesSearchMissingFields(db, scope))[0], now), 0, draft.id);
  } else if (!/^(?:resume|continue|hi|hello|hey|help|menu)$/i.test(body)) {
    const missing = (await homesSearchMissingFields(db, scope))[0];
    if (missing === "notification consent" && ALERTS_DECLINE.test(body)) {
      await declineConsentOffer(db, input, draft, now);
      // Someone talking to staff gets an acknowledgement, not search results.
      if (await homesStaffOwnsConversation(db, { tenantId: input.tenantId, participantId: participant!.id })) {
        return response("homes_search_saved_private", homesReply("Match alerts stay off. A staff member owns your support request.", [{ id: "support status", title: "Support status" }]), 0, draft.id);
      }
      return await requestedResults(db, input, draft, now, true);
    }
    try {
      const edit = readHomesSearchEdit(body, sourceTime, draft);
      if (edit && "unclear" in edit) {
        // The move-in question already has three buttons, so there the offered name replaces it.
        const prompt = edit.request && missing === "move-in date" ? homesReply("", [{ id: "resume", title: "Continue search" }]) : await renderDemandPrompt(db, input, participant!, draft, missing, now);
        return response("homes_search_answer_invalid", withNote(unchangedSearch(draft, edit.area), edit.request ? withChoice(prompt, { id: edit.request, title: "Use this name" }) : prompt), 0, draft.id);
      }
      const { unread = [], amountInWish = false, ...change } = edit ?? { criteria: {} };
      const leftOut = unread.length ? `I could not use ${new Intl.ListFormat("en").format(unread.map(part => quote(part)!))} in this change, so I left it out.` : "";
      if (edit && draft.referenceLatitude === undefined && changesNothing(draft, change)) {
        return response("homes_search_unchanged", withNote([`Your search is already set to that: ${searchDetails(draft)}.`, leftOut].filter(Boolean).join(" "), await renderDemandPrompt(db, input, participant!, draft, missing, now)), 0, draft.id);
      }
      const extracted: HomesDemandCriteriaExtraction = edit ? change : extractHomesFollowUpDemandCriteria(body, sourceTime, { allowBareBudget: missing === "maximum rent", areaAsked: missing === "desired area or reference location",
        budgetKnown: !!(draft.maxRentMinorUnits || draft.maxUpfrontMinorUnits), areaKnown: !!draft.areaLabel || draft.referenceLatitude !== undefined, pendingBudget: await homesPendingBudget(db, draft) });
      const captured = Object.keys(extracted.criteria).length > 0;
      if (captured) {
        draft = await updateHomesSearch(db, {
          ...scope,
          expectedVersion: draft.version,
          ...extracted.criteria,
          // A new start date replaces the whole window. An old end date would keep hiding homes.
          ...(extracted.criteria.moveInStart && !extracted.criteria.moveInEnd ? { moveInEnd: null } : {}),
          ...(edit?.criteria.areaLabel && draft.referenceLatitude !== undefined ? { clearReferenceLocation: true } : {}),
          sourceEventId: `${input.sourceEventId}:criteria`,
          traceId: input.traceId,
          now,
        });
      }
      const areaNote = homesAreaUnreadNote(extracted.areaUnread, draft.areaLabel);
      const limit = [rentLimit(draft) && `rent limit is still ${rentLimit(draft)}`, packageLimit(draft) && `budget is still ${packageLimit(draft)}`].filter(Boolean).join(" and ");
      const sameLimit = amountInWish && limit && rentLimit(before) === rentLimit(draft) && packageLimit(before) === packageLimit(draft) && !change.budgetQuestion;
      const rest = [leftOut, areaNote, sameLimit && `Your ${limit}. To change it, send “Change my budget to” and the amount.`].filter(Boolean).join(" ");
      note = [changedSearch(before, draft, !!edit), rest].filter(Boolean).join(" ");
      shortNote = [changedSearch(before, draft, !!edit, true), rest].filter(Boolean).join(" ");
      const clarification = clarificationPrompt(extracted);
      if (clarification) return response("homes_search_clarification_needed", withNote(note, { messageType: "text", body: clarification }), captured ? 1 : 0, draft.id);
      // The whole message is never the area when it named a place Neo could not read.
      if (!captured && extracted.areaUnread !== undefined) {
        return response("homes_search_answer_invalid", withNote(areaNote ?? unchangedSearch(draft), await renderDemandPrompt(db, input, participant!, draft, missing, now)), 0, draft.id);
      }
      if (!captured) {
        const applied = await applyAnswer(db, scope, draft, body, input.sourceEventId, input.traceId, now, sourceTime);
        if (!applied) {
          // After a "no", a bare "yes" is not consent: say what is.
          const nothingSaved = missing === "maximum rent" || /^(?:ok(?:ay)?|alright|fine|sure|yes|no|thanks?|thank you)[\s.!]*$/i.test(body) ? "" : unchangedSearch(draft);
          const unread = missing !== "notification consent" ? "I did not find a budget in that message, so nothing changed. "
            : await hasDeclinedHomesAlerts(db, scope.tenantId, draft.id) ? "To turn alerts on, reply \"notify me\"." : "";
          return response("homes_search_answer_invalid", withNote(nothingSaved, await renderDemandPrompt(db, input, participant!, draft, missing, now, unread)), 0, draft.id);
        }
        draft = await getHomesSearchOwned(db, scope);
      }
    } catch (error) {
      return response("homes_search_input_rejected", `${error instanceof Error ? error.message : "I could not save that safely."} Nothing else changed.`, 0, draft.id);
    }
  }

  const missing = await homesSearchMissingFields(db, scope);
  const pendingBudget = missing[0] === "maximum rent" ? await homesPendingBudget(db, draft) : undefined;
  if (pendingBudget) return response("homes_search_clarification_needed", withNote(note, { messageType: "text", body: homesBudgetQuestion(pendingBudget) }), note ? 1 : 0, draft.id);
  if (missing.length === 1 && missing[0] === "notification consent") {
    const results = await requestedResults(db, input, draft, now);
    return { ...results, message: withNote(note, results.message), writes: 1 };
  }
  if (missing.length > 0) return response("homes_search_progress", withNote(note, await renderDemandPrompt(db, input, participant!, draft, missing[0], now)), 1, draft.id);
  return await stageAction(db, input, participant!, draft, draft.status==='paused'?"resume_search":"activate_search", now, note, shortNote);
}

const ALERTS_BLOCKED = "You stopped notifications, so Neo will not send alerts. To allow them again, reply START NOTIFICATIONS, then reply “notify me”.";

const alertsButton = (search: HomesSearchSubscription, now: string, title: string): HomesChoice =>
  ({ id: `homes:search:alerts:${search.id}:${search.version}:${Math.floor((Date.parse(now) + HOMES_OFFER_TTL_MS) / 1000)}`, title });

/**
 * Current Homes searches, newest first, whose agreement to alerts was given before the person's latest stop. A Commerce
 * property watch has its own permission and its own way back.
 */
async function stoppedSearches(db: AppDatabase, participant: HomesParticipant, tenantId: string, now: string): Promise<HomesSearchSubscription[]> {
  const current = new Set((await db.query<{ id: string }>(
    `SELECT id FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2 AND status IN ('active', 'paused')
       AND notification_consent AND commerce_watch_step IS NULL AND (expires_at IS NULL OR expires_at > $3)`, [tenantId, participant.id, now])).map(({ id }) => id));
  const stopped: HomesSearchSubscription[] = [];
  for (const search of await listHomesSearches(db, { tenantId, participantId: participant.id })) {
    if (current.has(search.id) && await apartmentAlertsStopped(db, participant.canonicalPhone,
      { at: search.notificationConsentAt, eventId: search.notificationConsentEventId })) stopped.push(search);
  }
  return stopped;
}

/** A stop outlives START, so a saved search needs a new agreement before its alerts return. Each one names its search. */
async function turnAlertsBackOn(db: AppDatabase, input: { tenantId: string; sourceEventId: string; traceId: string; features?: { matching: boolean } }, participant: HomesParticipant,
  tap: RegExpMatchArray | null, now: string): Promise<HomesSupplyConversationResult | undefined> {
  const done = (await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id }))
    .find((search) => search.notificationConsent && search.notificationConsentEventId === input.sourceEventId);
  const stopped = done ? [done] : await stoppedSearches(db, participant, input.tenantId, now);
  if (!tap && !stopped.length) return undefined;
  const search = done ?? (tap ? stopped.find((item) => item.id === tap[1]!.toLowerCase() && item.version === Number(tap[2]) && Date.parse(now) <= Number(tap[3]) * 1000) : stopped[0]);
  if (!search) return response("homes_search_alerts_stale", "That button is out of date, so nothing changed. Reply “notify me” to see which searches have alerts off.", 0);
  if (await apartmentAlertsStopped(db, participant.canonicalPhone, { at: now, eventId: input.sourceEventId })) {
    return response("homes_search_alerts_stopped", ALERTS_BLOCKED, 0, search.id);
  }
  if (!tap && stopped.length > 1) {
    const listed = stopped.slice(0, 9);
    return response("homes_search_alerts_choice", homesReply(["Which search should send alerts again? Nothing has changed yet.",
      ...listed.map((item, index) => `${index + 1}. ${searchDetails(item)}`)].join("\n"), listed.map((item, index) => alertsButton(item, now, `Turn on ${index + 1}`))), 0);
  }
  // A repeat of the same message finds its agreement saved, and only answers again.
  if (!done) await setHomesSearchAlertConsent(db, { tenantId: input.tenantId, participantId: participant.id, searchId: search.id,
    consent: true, sourceEventId: input.sourceEventId, traceId: input.traceId, now });
  // Say alerts are on only when nothing else would hold them back.
  const offInApp = (await readHomesNotificationPreferences(db, { tenantId: input.tenantId, participantId: participant.id })).some(({ kind, enabled }) => kind === "match_alert" && !enabled);
  const waiting = search.status === "paused" ? "The search is paused, so none will be sent until you reply “resume search”."
    : offInApp ? "Match alerts are off in your Homes app settings, so none will be sent until you turn them on there."
    : input.features?.matching === false ? "Homes alerts are not running right now, so none will be sent yet." : "";
  return response("homes_search_alerts_on", waiting ? `Neo saved that you want alerts for this search: ${searchDetails(search)}. ${waiting}`
    : `Alerts are on again for this search: ${searchDetails(search)}.`, done ? 0 : 1, search.id);
}

async function requestedResults(db: AppDatabase, input: { tenantId: string; sourceEventId: string; traceId: string; event: WhatsAppInboundWebhookEvent }, search: HomesSearchSubscription, now: string, declined = false): Promise<HomesSupplyConversationResult> {
  const ids = await findHomesRequestedListings(db, { tenantId: input.tenantId, criteria: search, now, limit: 3 });
  const summaries: string[] = [];
  for (const listingId of ids) {
    const listing = await getHomesMobilePublishedListing(db, { tenantId: input.tenantId, listingId });
    if (!listing) continue;
    const costs = homesCostBreakdown(listing, listing.fees.map(fee => ({ ...fee, sourceEventId: fee.id })));
    summaries.push(`${listing.apartmentType ?? "Apartment"}, ${listing.areaLabel ?? "Area private"}\nRent: ${formatNaira(listing.rentMinorUnits!)} ${listing.rentPeriod === "monthly" ? "a month" : "a year"}\n${costs.complete ? `Total package: ${formatNaira(costs.knownUpfrontMinorUnits)}` : "Total package not confirmed"}\nAvailable: ${listing.availabilityDate}`);
  }
  const existing = search.status !== "draft";
  const body = [summaries.length ? "These available apartments fit the details you supplied:" : "I could not find a suitable available apartment for those details.", ...summaries,
    "Exact addresses, contacts and restricted media stay private.", existing ? "These are replies to your search. Your automatic alert preferences are unchanged." : declined ? "Your search stays private and is not active. Automatic WhatsApp alerts are off." : "Would you like to save this request and let Neo notify you with matching WhatsApp alerts?"].join("\n\n");
  if (!existing && !declined && body.length <= 1024) {
    const scope = { participant: search.participantId, workspace: input.tenantId, goal: search.id };
    const expiresAt = new Date(Date.parse(now) + HOMES_OFFER_TTL_MS).toISOString();
    const rendered = await renderHomesOffer(db, input, offerTarget(search), consentInteraction(scope, String(search.version), expiresAt, body, { accept: "Enable match alerts", decline: "No alerts" }), now);
    if (rendered) return response("homes_search_results", rendered, 0, search.id);
  }
  // The question goes out as plain text, so an earlier "no" no longer answers it.
  if (!existing && !declined) await reopenConsentOffer(db, input, search, now);
  return response(declined ? "homes_search_saved_private" : "homes_search_results", homesReply(body, existing ? [] : declined ? [{ id: "resume", title: "Search again" }] : [{ id: "notify me", title: "Enable match alerts" }, { id: "no thanks", title: "No alerts" }]), 0, search.id);
}

async function applyAnswer(db: AppDatabase, scope: HomesSearchScope, search: HomesSearchSubscription, body: string, sourceEventId: string, traceId: string, now: string, sourceTime: string | undefined): Promise<boolean> {
  // The title of an offer's button, typed instead of tapped, is not a detail of the search.
  if (/^\W*use this name\W*(?:(?:please|pls)\W*)?$/i.test(body)) return false;
  const missing = (await homesSearchMissingFields(db, scope))[0];
  if (missing === "apartment type") {
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, apartmentType: body, sourceEventId, traceId, now }); return true;
  }
  if (missing === "desired area or reference location") {
    // “In an estate” describes the home. It is not the name of an area.
    if (/^\s*(?:(?:in|around)\s+)?an?\s/i.test(body)) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, areaLabel: body, sourceEventId, traceId, now }); return true;
  }
  if (missing === "move-in date") {
    const window = extractHomesInitialDemandCriteria(body, sourceTime);
    if (!window.moveInStart) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, moveInStart: window.moveInStart, ...(window.moveInEnd ? { moveInEnd: window.moveInEnd } : {}), sourceEventId, traceId, now }); return true;
  }
  if (missing === "notification consent") {
    // After a "no", only words that ask for alerts turn them on.
    const accepted = await hasDeclinedHomesAlerts(db, scope.tenantId, search.id) ? ALERTS_ACCEPT : /^(?:yes|i agree|consent|notify me|yes,? notify me)$/i;
    if (!accepted.test(body)) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, notificationConsent: true,
      notificationPreference: search.notificationPreference ?? "standard", expiresAt: new Date(Date.parse(now) + 30 * 24 * 60 * 60_000).toISOString(), sourceEventId, traceId, now }); return true;
  }
  return false;
}

async function stageAction(db: AppDatabase, input: { tenantId: string; conversationIdentity: string; sourceEventId: string; traceId: string; event: WhatsAppInboundWebhookEvent }, participant: HomesParticipant, search: HomesSearchSubscription, action: HomesSearchAction, now: string, note = "", shortNote = note): Promise<HomesSupplyConversationResult> {
  const rest = note ? "Nothing else changed." : "Nothing changed.";
  try {
    const staged = await stageHomesSearchAction(db, {
      ...searchScope(input, participant, search), action, expectedVersion: search.version, sourceEventId: `${input.sourceEventId}:review`, traceId: input.traceId,
      expiresAt: new Date(Date.parse(now) + HOMES_OFFER_TTL_MS).toISOString(), now,
    });
    const scope = { participant: participant.id, workspace: input.tenantId, goal: search.id };
    const interaction = reviewActionInteraction(scope, String(search.version), new Date(Date.parse(now) + HOMES_OFFER_TTL_MS).toISOString(), staged.summary, searchActionLabel(action), staged.token);
    const rendered = await renderHomesOffer(db, input, offerTarget(search), interaction, now);
    if (rendered) return { outcome: "homes_search_review_ready", listingId: staged.subscription.id, writes: 1, // The review lists every detail, so a note too long for its buttons gives way.
      message: withNote(note.length + (rendered.body?.length ?? 0) > 1020 ? shortNote : note, rendered) };
    return response("homes_search_review_unavailable", withNote(note, { messageType: "text", body: `The search could not be reviewed safely. ${rest}` }), note ? 1 : 0, search.id);
  } catch (error) {
    return response("homes_search_review_unavailable", withNote(note, { messageType: "text", body: `${error instanceof Error ? error.message : "The search could not be reviewed."} ${rest}` }), note ? 1 : 0, search.id);
  }
}

/**
 * The specific confirm label for a search action. It must differ from the typed command ("delete
 * search"), so repeating a command opens a fresh review; the engine also rejects a bare "Confirm".
 */
function searchActionLabel(action: HomesSearchAction): string {
  return ({ activate_search: "Activate search", pause_search: "Confirm pause", resume_search: "Confirm resume", delete_search: "Confirm delete", complete_search: "Confirm complete" } as const)[action];
}

function clarificationPrompt(extracted: HomesDemandCriteriaExtraction): string | undefined {
  const localValueQuestion = homesLocalValueClarification(extracted);
  const questions = localValueQuestion ? [localValueQuestion] : [];
  if (extracted.proximityReference) {
    questions.push(`To use “close to ${extracted.proximityReference}”, please share that place as a WhatsApp location and tell me the maximum distance or travel time you would accept.`);
  }
  if (questions.length === 0) return undefined;
  const saved = [extracted.criteria.apartmentType, extracted.criteria.areaLabel].filter((value): value is string => Boolean(value));
  return `${saved.length > 0 ? `I saved ${saved.join(", ")}. ` : ""}${questions.join(" ")}`;
}

function demandPrompt(field?: string, unread = ""): WhatsAppOutboundMessagePayload {
  if (field === "move-in date") {
    const body = "When do you need it? You can also type a date.";
    return { messageType: "interactive", body, interactive: { type: "button", body, buttons: [
      { id: "Immediately", title: "Immediately" },
      { id: "This month", title: "This month" },
      { id: "Just looking", title: "Just looking" },
    ] } };
  }
  if (field === "notification consent") {
    const body = "Should Neo notify you only when a relevant apartment appears?";
    return { messageType: "interactive", body, interactive: { type: "button", body, buttons: [
      { id: "Notify me", title: "Notify me" },
      { id: "No thanks", title: "No thanks" },
    ] } };
  }
  const body = ({
    "apartment type": "What type of apartment do you need? For example: two-bedroom flat.",
    "desired area or reference location": "Which area do you want? You can type a neighbourhood or privately share a WhatsApp reference location.",
    "maximum rent": unread + "What is your budget? Say rent only with monthly or annual, or Total package for rent and included charges. For example: ₦3.5m rent a year, or ₦4m Total package.",
  } as Record<string, string>)[field ?? ""] ?? "Continue your apartment search when ready.";
  return homesReply(body, field ? [] : [{ id: "resume", title: "Continue search" }]);
}

const rentLimit = (search: HomesSearchSubscription) => search.maxRentMinorUnits ? `${formatNaira(search.maxRentMinorUnits)} a ${search.maxRentPeriod === "monthly" ? "month" : "year"}` : undefined;
const packageLimit = (search: HomesSearchSubscription) => search.maxUpfrontMinorUnits ? `${formatNaira(search.maxUpfrontMinorUnits)} Total package` : undefined;
const moveWindow = (search: HomesSearchSubscription) => search.moveInStart && `${search.moveInStart}${search.moveInEnd ? ` (until ${search.moveInEnd})` : ""}`;

// Shortened, so a long wish does not push the buttons off the reply. The review shows all of it.
const quote = (text: string | undefined) => text && `“${text.length > 80 ? `${[...text].slice(0, 79).join("").trimEnd()}…` : text}”`;

/** What a message replaced, read from the records before and after it, so a reply never claims a change that was not saved. */
function changedSearch(before: HomesSearchSubscription, after: HomesSearchSubscription, explicit: boolean, short = false): string {
  const switched = !!(rentLimit(before) || packageLimit(before)) && (!!rentLimit(before) !== !!rentLimit(after) || !!packageLimit(before) !== !!packageLimit(after));
  const budget = (search: HomesSearchSubscription) => [rentLimit(search) && `${rentLimit(search)} rent`, packageLimit(search)].filter(Boolean).join(" and ") || undefined;
  const details = ([["area", before.areaLabel, after.areaLabel], ["home type", before.apartmentType, after.apartmentType],
    ...(switched ? [["budget", budget(before), budget(after)]] : [["rent limit", rentLimit(before), rentLimit(after)], ["budget", packageLimit(before), packageLimit(after)]]),
    ["move-in date", moveWindow(before), moveWindow(after)], ["must-have", quote(before.hardRequirements), quote(after.hardRequirements)], ["preference", quote(before.preferences), quote(after.preferences)]] as [string, string | undefined, string | undefined][]);
  const changes = details.filter(([, old, value]) => old && value && old !== value);
  const pinned = before.referenceLatitude !== undefined, moved = after.areaLabel !== before.areaLabel;
  const limits = before.maxDistanceKm || before.desiredTravelMinutes ? " and the distance or travel limit measured from it" : "";
  const pin = pinned && after.referenceLatitude === undefined ? `I removed the location pin you shared${limits}, so I now search by area.` : pinned && moved ? "I still search around the location pin you shared." : "";
  const said = changes.length ? `I changed your ${new Intl.ListFormat("en").format(changes.map(([name, old, value]) => `${name} from ${old} to ${value}`))}.${before.areaLabel && before.areaLabel === after.areaLabel ? ` Your area is still ${after.areaLabel}.` : ""}` : pin && moved ? `Your area is now ${after.areaLabel}.` : "";
  // A first value has nothing to compare with. Name it after an explicit change, or beside another change, so the reply is complete.
  const first = details.filter(([name, old, value]) => !old && value && (explicit ? name !== "area" || !pinned : said && /^(?:must-have|preference)$/.test(name)));
  const added = first.length ? `I saved ${new Intl.ListFormat("en").format(first.map(([name, , value]) => `the ${name} ${value}`))}.` : "";
  if (short) return [said || added ? "I changed your search. This review shows its new details." : "", pin].filter(Boolean).join(" ");
  return [said, added, pin].filter(Boolean).join(" ");
}

/** True when every detail asked for is already saved, so an active search is not paused for nothing. */
function changesNothing(search: HomesSearchSubscription, { criteria, ...questions }: HomesDemandCriteriaExtraction): boolean {
  const same = (key: string, value: unknown) => String((search as Record<string, unknown>)[key]).toLowerCase() === String(value).toLowerCase();
  return !Object.values(questions).some(Boolean) && Object.entries(criteria).every(([key, value]) => same(key, value)) && (!criteria.moveInStart || same("moveInEnd", criteria.moveInEnd));
}

function searchDetails(search: HomesSearchSubscription): string {
  const limits = [rentLimit(search), packageLimit(search)].filter(Boolean).join(" and ");
  return [search.apartmentType, search.areaLabel && `in ${search.areaLabel}`, limits && `up to ${limits}`].filter(Boolean).join(" ");
}

function unchangedSearch(search: HomesSearchSubscription, possibleArea?: string): string {
  const details = searchDetails(search);
  return `I did not change your search.${details ? ` It is still: ${details}.` : ""} ${possibleArea ? `If the area you want is called “${possibleArea}”, tap Use this name.` : "To change it, send one new area, price or date, for example “Change the area to Wuse”."}`;
}

function withChoice(message: WhatsAppOutboundMessagePayload, choice: HomesChoice): WhatsAppOutboundMessagePayload {
  const buttons = message.interactive?.type === "button" ? message.interactive.buttons : [];
  return homesReply(message.body ?? "", [...buttons, choice]);
}

/** Puts a note before a reply. Like homesReply, a reply too long for buttons goes out as text. */
function withNote(note: string, message: WhatsAppOutboundMessagePayload): WhatsAppOutboundMessagePayload {
  const body = [note, message.body].filter(Boolean).join("\n\n");
  if (!note) return message;
  if (body.length > 1024) return { messageType: "text", body };
  return { ...message, body, ...(message.interactive ? { interactive: { ...message.interactive, body } } : {}) };
}

function searchStatusChoices(status: string) {
  return [{ id: status === "paused" ? "resume search" : "pause search", title: status === "paused" ? "Resume search" : "Pause search" }, { id: "delete search", title: "Delete search" }, { id: "new home search", title: "New home search" }, { id: "my options", title: "Current options" }];
}

/** The move-in date choice step as a semantic Interaction. Choices stage a value ("prepare"), never authorise. */
function moveInDateInteraction(scope: InteractionScope, version: string, expiresAt: string): Interaction {
  return {
    version,
    purpose: MOVE_IN_DATE_OFFER_PURPOSE,
    body: "When do you need it? You can also type a date.",
    choices: [
      { key: "immediately", label: "Immediately", action: { id: MOVE_IN_DATE_OFFER_PURPOSE, args: { moveIn: "immediately" } }, effect: "prepare" },
      { key: "this-month", label: "This month", action: { id: MOVE_IN_DATE_OFFER_PURPOSE, args: { moveIn: "this_month" } }, effect: "prepare" },
      { key: "just-looking", label: "Just looking", action: { id: MOVE_IN_DATE_OFFER_PURPOSE, args: { moveIn: "just_looking" } }, effect: "prepare" },
    ],
    scope,
    expiresAt,
  };
}

/**
 * The consent step as a restricted Interaction. Choices record consent to be messaged, so they use
 * the `consequential` effect: only a tap (control id) or the exact label resolves. `action.args.reply`
 * carries the value the existing parser recognises (`notify me` / `no thanks`), so the existing
 * parser/confirmation stays the sole authority for the write.
 */
function consentInteraction(scope: InteractionScope, version: string, expiresAt: string, body: string, labels: { accept: string; decline: string }): Interaction {
  return {
    version,
    purpose: CONSENT_OFFER_PURPOSE,
    body,
    choices: [
      { key: "consent", label: labels.accept, action: { id: CONSENT_OFFER_PURPOSE, args: { reply: "notify me" } }, effect: "consequential" },
      { key: "decline", label: labels.decline, action: { id: CONSENT_OFFER_PURPOSE, args: { reply: "no thanks" } }, effect: "consequential" },
    ],
    scope,
    expiresAt,
  };
}

/** Renders the current missing-field prompt, through the engine for the move-in date and consent steps. */
async function renderDemandPrompt(
  db: AppDatabase,
  input: { tenantId: string; sourceEventId: string; traceId: string; event: WhatsAppInboundWebhookEvent },
  participant: HomesParticipant,
  draft: HomesSearchSubscription,
  field: string | undefined,
  now: string,
  unread = "",
): Promise<WhatsAppOutboundMessagePayload> {
  if (draft.status !== "draft") return demandPrompt(field, unread);
  const scope = { participant: participant.id, workspace: input.tenantId, goal: draft.id };
  const version = String(draft.version);
  const expiresAt = new Date(Date.parse(now) + HOMES_OFFER_TTL_MS).toISOString();
  let interaction: Interaction | undefined;
  if (field === "move-in date") interaction = moveInDateInteraction(scope, version, expiresAt);
  else if (field === "notification consent") interaction = consentInteraction(scope, version, expiresAt, ["Should Neo notify you only when a relevant apartment appears?", unread].filter(Boolean).join("\n\n"), { accept: "Notify me", decline: "No thanks" });
  if (!interaction) return demandPrompt(field, unread);
  return (await renderHomesOffer(db, input, offerTarget(draft), interaction, now)) ?? demandPrompt(field, unread);
}

function offerTarget(search: HomesSearchSubscription) {
  return { subscriptionId: search.id, participantId: search.participantId, version: search.version };
}

/** The activation/pause/resume/delete/complete review. Confirming is restricted: tap or exact label only. */
function reviewActionInteraction(scope: InteractionScope, version: string, expiresAt: string, summary: string, label: string, token: string): Interaction {
  return {
    version,
    purpose: HOMES_OFFER_PURPOSE.review,
    body: `${summary}\n\nConfirm this action?`,
    footer: "Ordinary relevant matching remains free.",
    choices: [
      { key: "confirm", label, action: { id: HOMES_OFFER_PURPOSE.review, args: { reply: token } }, effect: "consequential" },
      { key: "keep", label: "Not now", action: { id: HOMES_OFFER_PURPOSE.review, args: { reply: `homes:search:keep:${token.split(":")[3]}` } }, effect: "read" },
    ],
    scope,
    expiresAt,
  };
}

type OfferTurn = { tenantId: string; sourceEventId: string; traceId: string; event: Pick<WhatsAppInboundWebhookEvent, "fromPhoneNumber"> };

async function declineConsentOffer(db: AppDatabase, input: OfferTurn, draft: HomesSearchSubscription, now: string): Promise<void> {
  const current = await readHomesSearchOffer(db, { tenantId: input.tenantId, subscriptionId: draft.id });
  await recordHomesAlertsDeclined(db, input, offerTarget(draft), now);
  if (current?.offer.purpose === CONSENT_OFFER_PURPOSE) await retireHomesOffer(db, input, offerTarget(draft), current.offer.offerId, now, { declined: true });
}

async function reopenConsentOffer(db: AppDatabase, input: OfferTurn, search: HomesSearchSubscription, now: string): Promise<void> {
  const current = await readHomesSearchOffer(db, { tenantId: input.tenantId, subscriptionId: search.id });
  if (current?.declined) await retireHomesOffer(db, input, offerTarget(search), current.offer.offerId, now);
}

/**
 * Reads the draft's current move-in or consent offer; undefined when none exists, it is unparsable,
 * or a newer review offer replaced it (the journey resolver owns those). `declined` means the
 * latest retirement was the customer saying no.
 */
async function readHomesSearchOffer(db: AppDatabase, input: { tenantId: string; subscriptionId: string; retryOf?: string }): Promise<{ offer: PresentationOffer; retired: boolean; declined: boolean } | undefined> {
  const rendered = await db.queryOne<{ metadata_json: string }>(
    `SELECT metadata_json FROM homes_search_events
     WHERE tenant_id = $1 AND subscription_id = $2 AND event_type = 'search_offer_rendered'
     ORDER BY subscription_version DESC, created_at DESC, id DESC LIMIT 1`,
    [input.tenantId, input.subscriptionId],
  );
  if (!rendered) return undefined;
  try {
    const offer = JSON.parse(rendered.metadata_json) as PresentationOffer;
    if (offer.purpose !== MOVE_IN_DATE_OFFER_PURPOSE && offer.purpose !== CONSENT_OFFER_PURPOSE) return undefined;
    return {
      offer,
      retired: await isHomesOfferRetired(db, input.tenantId, input.subscriptionId, offer.offerId, input.retryOf),
      declined: await isHomesOfferDeclined(db, input.tenantId, input.subscriptionId, offer.offerId),
    };
  } catch {
    return undefined;
  }
}

type HomesSearchOfferResolution =
  | { kind: "matched"; reply: string }
  | { kind: "declined" }
  | { kind: "none" };

/**
 * Resolves the latest draft offer against a typed reply. A resolved choice is handed back as the
 * value the existing parser recognises so the existing version-checked write path applies it;
 * ordinals never resolve; any other reply retires the offer and falls through unchanged (a tap is
 * intercepted earlier, in `processHomesConversation`).
 */
async function resolveHomesSearchOfferReply(
  db: AppDatabase,
  input: { tenantId: string; sourceEventId: string; traceId: string; event: WhatsAppInboundWebhookEvent },
  participant: HomesParticipant,
  draft: HomesSearchSubscription,
  now: string,
): Promise<HomesSearchOfferResolution> {
  const current = await readHomesSearchOffer(db, { tenantId: input.tenantId, subscriptionId: draft.id });
  if (!current) return { kind: "none" };
  const { offer } = current;

  const body = input.event.body?.trim() ?? "";
  if (current.retired) {
    // The exact label of an answer they turned down must not be taken as a fresh yes.
    const turnedDown = current.declined && input.event.messageType === "text" && offer.interaction.choices.some((choice) =>
      !isDeclineChoice(choice) && normalizeReplyText(choice.label) === normalizeReplyText(body));
    return turnedDown ? { kind: "declined" } : { kind: "none" };
  }
  // Ordinals ("1st", "the 2nd", "the third one") keep today's behaviour on this step.
  if (input.event.messageType !== "interactive" && ORDINAL_REPLY.test(normalizeReplyText(body))) return { kind: "none" };

  const resolution = resolveOfferReply(offer, { text: body }, {
    participant: participant.id,
    workspace: input.tenantId,
    goal: draft.id,
    subjectVersion: String(draft.version),
    currentOfferId: offer.offerId,
    now,
  });

  if (resolution.status === "resolved") return { kind: "matched", reply: resolvedBody(resolution.choice) };
  // A reply that asks anything else retires the offer so a later "1"/"the first" cannot pick today.
  // A typed "no" is recorded as one here: the first retirement of a turn is the one that is kept.
  await retireHomesOffer(db, input, offerTarget(draft), offer.offerId, now, offer.purpose === CONSENT_OFFER_PURPOSE && ALERTS_DECLINE.test(body) ? { declined: true } : undefined);
  return { kind: "none" };
}

/** The body fed back to the existing parser: a consent choice carries its parser value, otherwise the label. */
function resolvedBody(choice: { action: { args: Readonly<Record<string, unknown>> }; label: string }): string {
  const reply = choice.action.args.reply;
  return typeof reply === "string" && reply.trim() !== "" ? reply : choice.label;
}

function isDeclineChoice(choice: { action: { id: string; args: Readonly<Record<string, unknown>> } }): boolean {
  return choice.action.id === CONSENT_OFFER_PURPOSE && choice.action.args.reply === "no thanks";
}

/** Input shape shared by the demand handler and the tap interception. */
export type HomesDemandInput = {
  tenantId: string; conversationIdentity: string; routeId: string; sourceEventId: string; traceId: string;
  event: WhatsAppInboundWebhookEvent; now?: string; features?: { matching: boolean; urgencyAccess?: boolean; demand?: boolean };
  canonical?: CanonicalParticipantContext;
  /** True when the entry handler already resolved a tap; skips the typed offer resolution. */
  skipOfferResolution?: boolean;
};

/**
 * Consumes an engine-rendered offer tap before any vertical routing, with or without a draft: a
 * resolvable tap is applied through the demand flow; a stale/foreign/expired tap replies accurately
 * and writes nothing; a replayed tap continues as a replay instead of reporting a change.
 */
export async function resolveHomesOfferTap(db: AppDatabase, input: HomesDemandInput): Promise<HomesSupplyConversationResult | undefined> {
  const now = input.now ?? new Date().toISOString();
  const body = input.event.body?.trim() ?? "";
  const offerId = input.event.messageType === "interactive" ? offerIdFromControlId(body) : undefined;
  if (offerId === undefined) return undefined;

  const participant = await findParticipant(db, input.tenantId, input.event.fromPhoneNumber);
  const draft = participant ? await findHomesSearchDraft(db, { tenantId: input.tenantId, participantId: participant.id, conversationIdentity: input.conversationIdentity }) : undefined;
  if (!participant || !draft || draft.status !== "draft") return rejectedOfferReply("unknown_id");

  // A replayed tap event (its write already exists, either raw or with the `:criteria` suffix)
  // continues as a replay instead of reporting a change, before the offer is re-matched.
  const replayed = await db.queryOne<{ id: string }>(
    "SELECT id FROM homes_search_events WHERE tenant_id = $1 AND subscription_id = $2 AND source_event_id IN ($3, $4) LIMIT 1",
    [input.tenantId, draft.id, input.sourceEventId, `${input.sourceEventId}:criteria`],
  );
  if (replayed) return await processHomesDemandConversation(db, { ...input, skipOfferResolution: true, event: { ...input.event, body: "resume" } });

  const current = await readHomesSearchOffer(db, { tenantId: input.tenantId, subscriptionId: draft.id, retryOf: input.sourceEventId });
  if (!current || current.offer.offerId !== offerId) return rejectedOfferReply("unknown_id");
  const { offer } = current;

  // A decline is always honored, even when the offer expired or demand is off: declining never
  // enables alerts and a customer must always be able to opt out. The accept direction stays gated below.
  const tappedChoice = offer.controls.find((control) => control.kind === "choice" && control.controlId === body);
  if (tappedChoice && tappedChoice.kind === "choice") {
    const choice = offer.interaction.choices[tappedChoice.choiceIndex]!;
    if (isDeclineChoice(choice) && offer.version === String(draft.version)) {
      return await processHomesDemandConversation(db, { ...input, skipOfferResolution: true, event: { ...input.event, body: "no thanks" } });
    }
  }

  if (current.retired) return rejectedOfferReply(current.declined ? "declined" : "unknown_id");

  const resolution = resolveOfferReply(offer, { tappedId: body }, {
    participant: participant.id, workspace: input.tenantId, goal: draft.id,
    subjectVersion: String(draft.version), currentOfferId: offer.offerId, now,
  });
  if (resolution.status === "resolved") {
    // With demand off, a non-decline tap must not record consent (or any other demand write).
    if (input.features?.demand === false) {
      return response("homes_search_offer_rejected",
        homesReply("That option is not available right now. Nothing was changed.", [{ id: "resume", title: "Continue search" }]),
        0, draft.id);
    }
    return await processHomesDemandConversation(db, { ...input, skipOfferResolution: true, event: { ...input.event, body: resolvedBody(resolution.choice) } });
  }
  if (resolution.status === "paginate") return undefined;
  return rejectedOfferReply(resolution.reason);
}

export function rejectedOfferReply(reason: RejectionReason | "declined", subscriptionId?: string): HomesSupplyConversationResult {
  return response("homes_search_offer_rejected",
    homesReply(`${rejectionNotice(reason)} Nothing was changed.`, [{ id: "resume", title: "Continue search" }]),
    0, subscriptionId);
}

function rejectionNotice(reason: RejectionReason | "declined"): string {
  switch (reason) {
    case "declined": return "You turned that down.";
    case "expired": return "That option has expired.";
    case "foreign_participant":
    case "foreign_workspace":
    case "foreign_goal": return "That option does not belong to this conversation.";
    case "unknown_id": return "That button was not recognised.";
    case "superseded":
    case "subject_version_changed": return "That option is no longer available.";
    default: return "That option is not available.";
  }
}

function searchScope(input: { tenantId: string; conversationIdentity: string; event: WhatsAppInboundWebhookEvent }, participant: HomesParticipant, search: HomesSearchSubscription): HomesSearchScope {
  return { tenantId: input.tenantId, actorId: input.event.fromPhoneNumber, participantId: participant.id, subscriptionId: search.id, conversationIdentity: input.conversationIdentity };
}
async function findParticipant(db: AppDatabase, tenantId: string, phoneNumber: string): Promise<HomesParticipant | undefined> {
  const row = await db.queryOne<{ id: string; tenant_id: string; canonical_phone: string; created_at: string; updated_at: string }>("SELECT id, tenant_id, canonical_phone, created_at, updated_at FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2", [tenantId, normalizeNigerianWhatsAppPhone(phoneNumber)]);
  return row ? { id: row.id, tenantId: row.tenant_id, canonicalPhone: row.canonical_phone, createdAt: row.created_at, updatedAt: row.updated_at } : undefined;
}
function searchActionToken(body: string): HomesSearchAction | undefined { return body.match(/^confirm:homes:(activate_search|pause_search|resume_search|delete_search|complete_search):/)?.[1] as HomesSearchAction | undefined; }
function response(outcome: string, message: string | WhatsAppOutboundMessagePayload, writes: 0 | 1, id?: string): HomesSupplyConversationResult {
  return { outcome, message: typeof message === "string" ? { messageType: "text", body: message } : message, writes, ...(id ? { listingId: id } : {}) };
}
