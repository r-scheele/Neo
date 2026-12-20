import { requestHomesOperation } from "../../../platform/neo-api/src/homes/homes-renter-journey";
import type { CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { normalizeNigerianWhatsAppPhone } from "../../../platform/neo-api/src/shared/phone";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { HomesSupplyConversationResult } from "./homes-conversation";
import { homesReply } from "./homes-replies";
import {
  confirmHomesSearchAction,
  createOrResumeHomesSearchDraft,
  findHomesSearchDraft,
  getHomesSearchOwned,
  homesSearchMissingFields,
  listHomesSearches,
  setHomesSearchReferenceLocation,
  stageHomesSearchAction,
  updateHomesSearch,
  type HomesSearchAction,
  type HomesSearchScope,
  type HomesSearchSubscription,
} from "../../../platform/neo-api/src/homes/homes-searches";
import { evaluateHomesSearchMatches } from "../../../platform/neo-api/src/homes/homes-matching";
import { findHomesRequestedListings } from "../../../platform/neo-api/src/homes/homes-matching";
import { getHomesMobilePublishedListing } from "../../../platform/neo-api/src/homes/mobile-listings/service";
import { formatNaira, homesCostBreakdown } from "../../../platform/neo-api/src/homes/homes-costs";
import type { HomesParticipant } from "../../../platform/neo-api/src/homes/homes-listings";
import {
  extractHomesFollowUpDemandCriteria,
  extractHomesInitialDemandCriteria,
  isHomesDemandIntent,
  type HomesDemandCriteriaExtraction,
} from "../../../platform/neo-api/src/homes/homes-language";

export async function processHomesDemandConversation(
  db: AppDatabase,
  input: {
    tenantId: string; conversationIdentity: string; routeId: string; sourceEventId: string; traceId: string;
    event: WhatsAppInboundWebhookEvent; now?: string; features?: { matching: boolean; urgencyAccess?: boolean };
    canonical?: CanonicalParticipantContext;
  },
): Promise<HomesSupplyConversationResult | undefined> {
  let body = input.event.body?.trim() ?? "";
  const now = input.now ?? new Date().toISOString();
  let participant = await findParticipant(db, input.tenantId, input.event.fromPhoneNumber);
  let draft = participant ? await findHomesSearchDraft(db, { tenantId: input.tenantId, participantId: participant.id, conversationIdentity: input.conversationIdentity }) : undefined;
  const actionFromToken = searchActionToken(body);
  const requestedSearch = /^(?:find|show|search(?: for)?)(?: me)?(?: some| available)? (?:an? |more )?(?:apartments?|homes?|matches|flats?)(?: please)?[.!?]?$/i.test(body);
  if (draft && requestedSearch) body = "resume";
  if (!draft && participant && requestedSearch) {
    const current = (await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id })).find(search => search.status === "active" || search.status === "paused");
    if (current) return await requestedResults(db, input.tenantId, current, now);
  }

  if (body === "homes:search:keep") {
    const current = draft ?? (participant
      ? (await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id, includeDeleted: true })).find((item) => item.status === "active" || item.status === "paused")
      : undefined);
    const state = current?.status === "active" ? "active" : current?.status === "paused" ? "paused" : "private and not active";
    return response("homes_search_review_kept", homesReply(`No change was made. Your Homes search remains ${state}.`, [{ id: "resume", title: "Continue search" }]), 0, current?.id);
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

  if (!draft && participant && /^(?:I\s+)?(?:change|update|raise|lower|remove|rent|annual rent|total upfront|must|prefer|require)/i.test(body)) {
    const candidates=(await listHomesSearches(db,{tenantId:input.tenantId,participantId:participant.id})).filter(s=>s.status==='active'||s.status==='paused');
    if(candidates.length!==1)return response("homes_search_edit_ambiguous","Name the search you want to change. No search changed.",0);
    draft=candidates[0];
    const amountEdit=body.match(/^(?:raise|lower)(?: it| (?:the )?budget)?\s+to\s+(.+)$/i);
    if(amountEdit){if(draft.maxRentMinorUnits&&!draft.maxUpfrontMinorUnits)body=`rent ${amountEdit[1]} ${draft.maxRentPeriod}`;else if(draft.maxUpfrontMinorUnits&&!draft.maxRentMinorUnits)body=`total upfront ${amountEdit[1]}`;else return response('homes_search_edit_clarification','Which limit should change: rent only or Total package? Nothing changed.',0,draft.id);}
    if(/^remove\b/i.test(body))return response("homes_search_edit_clarification","Send the replacement area. Neo will not silently broaden your search.",0,draft.id);
  }

  if (!draft && !isHomesDemandIntent(body)) {
    if (!participant) return undefined;
    const searches = await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id });
    const current = searches.find((item) => item.status === "active" || item.status === "paused");
    if (!current || !/^(?:resume|continue|hi|hello|hey|menu)$/i.test(body)) return undefined;
    return response("homes_search_status", homesReply(`Your latest Homes search is ${current.status}.`, searchStatusChoices(current.status)), 0, current.id);
  }

  if (!draft) {
    const created = await createOrResumeHomesSearchDraft(db, {
      tenantId: input.tenantId, actorId: input.event.fromPhoneNumber, phoneNumber: input.event.fromPhoneNumber,
      conversationIdentity: input.conversationIdentity, sourceRouteId: input.routeId, sourceEventId: input.sourceEventId,
      traceId: input.traceId, now, canonical: input.canonical, inboundEventId: input.sourceEventId,
    });
    participant = created.participant;
    draft = created.subscription;
    const extraction = /^find an apartment$/i.test(body) ? { criteria: {} } : extractHomesFollowUpDemandCriteria(body, now);
    const extracted = extraction.criteria;
    if (Object.keys(extracted).length > 0) {
      draft = await updateHomesSearch(db, { ...searchScope(input, participant, draft), expectedVersion: draft.version, ...extracted, sourceEventId: `${input.sourceEventId}:criteria`, traceId: input.traceId, now });
    }
    const clarification = clarificationPrompt(extraction);
    if (clarification) return response("homes_search_clarification_needed", clarification, 1, draft.id);
    const missing = await homesSearchMissingFields(db, searchScope(input, participant, draft));
    if (missing.every(field => field === "notification consent")) return { ...await requestedResults(db, input.tenantId, draft, now), writes: 1 };
    return response("homes_search_started", demandPrompt(missing[0]), 1, draft.id);
  }

  if (/^(?:resume|continue|hi|hello|hey|help|menu)$/i.test(body) && draft.unresolvedBudgetMinorUnits) {
    const amount = draft.unresolvedBudgetMinorUnits / 100;
    return response("homes_search_clarification_needed", clarificationPrompt({ criteria: {}, ambiguousRentBudget: { amount, display: `₦${amount.toLocaleString("en-NG")}` } })!, 0, draft.id);
  }
  const scope = searchScope(input, participant!, draft);
  if (input.event.messageType === "location" && input.event.location) {
    draft = await setHomesSearchReferenceLocation(db, {
      ...scope, expectedVersion: draft.version, latitude: input.event.location.latitude, longitude: input.event.location.longitude,
      source: "whatsapp_shared_location", sourceEventId: input.sourceEventId, traceId: input.traceId, now,
    });
  } else if (input.event.messageType !== "text" && input.event.messageType !== "interactive") {
    return response("homes_search_input_unsupported", demandPrompt((await homesSearchMissingFields(db, scope))[0]), 0, draft.id);
  } else if (!/^(?:resume|continue|hi|hello|hey|help|menu)$/i.test(body)) {
    const missing = (await homesSearchMissingFields(db, scope))[0];
    if (missing === "notification consent" && /^(?:no|no thanks|not now|don't notify me|do not notify me)$/i.test(body)) {
      return await requestedResults(db, input.tenantId, draft, now, true);
    }
    try {
      const extracted = extractHomesFollowUpDemandCriteria(body, now, { allowBareBudget: missing === "maximum rent" || missing === "maximum upfront cash", budgetMeaning: missing === "maximum upfront cash" ? "upfront" : undefined, unresolvedBudgetMinorUnits: draft.unresolvedBudgetMinorUnits });
      const captured = Object.keys(extracted.criteria).length > 0;
      if (captured) {
        draft = await updateHomesSearch(db, {
          ...scope,
          expectedVersion: draft.version,
          ...extracted.criteria,
          sourceEventId: `${input.sourceEventId}:criteria`,
          traceId: input.traceId,
          now,
        });
      }
      const clarification = clarificationPrompt(extracted);
      if (clarification) return response("homes_search_clarification_needed", clarification, captured ? 1 : 0, draft.id);
      if (!captured) {
        const applied = await applyAnswer(db, scope, draft, body, input.sourceEventId, input.traceId, now);
        if (!applied) return response("homes_search_answer_invalid", demandPrompt((await homesSearchMissingFields(db, scope))[0]), 0, draft.id);
        draft = await getHomesSearchOwned(db, scope);
      }
    } catch (error) {
      return response("homes_search_input_rejected", `${error instanceof Error ? error.message : "I could not save that safely."} Nothing else changed.`, 0, draft.id);
    }
  }

  const missing = await homesSearchMissingFields(db, scope);
  if (missing.length === 1 && missing[0] === "notification consent") return { ...await requestedResults(db, input.tenantId, draft, now), writes: 1 };
  if (missing.length > 0) return response("homes_search_progress", demandPrompt(missing[0]), 1, draft.id);
  return await stageAction(db, input, participant!, draft, draft.status==='paused'?"resume_search":"activate_search", now);
}

async function requestedResults(db: AppDatabase, tenantId: string, search: HomesSearchSubscription, now: string, declined = false): Promise<HomesSupplyConversationResult> {
  const ids = await findHomesRequestedListings(db, { tenantId, criteria: search, now, limit: 3 });
  const summaries: string[] = [];
  for (const listingId of ids) {
    const listing = await getHomesMobilePublishedListing(db, { tenantId, listingId });
    if (!listing) continue;
    const costs = homesCostBreakdown(listing, listing.fees.map(fee => ({ ...fee, sourceEventId: fee.id })));
    summaries.push(`${listing.apartmentType ?? "Apartment"}, ${listing.areaLabel ?? "Area private"}\nRent: ${formatNaira(listing.rentMinorUnits!)} ${listing.rentPeriod === "monthly" ? "a month" : "a year"}\n${costs.complete ? `Total package: ${formatNaira(costs.knownUpfrontMinorUnits)}` : "Total package not confirmed"}\nAvailable: ${listing.availabilityDate}`);
  }
  const existing = search.status !== "draft";
  const body = [summaries.length ? "These available apartments fit the details you supplied:" : "I could not find a suitable available apartment for those details.", ...summaries,
    "Exact addresses, contacts and restricted media stay private.", existing ? "These are replies to your search. Your automatic alert preferences are unchanged." : declined ? "Your search stays private and is not active. Automatic WhatsApp alerts are off." : "Would you like to save this request and let Neo notify you with matching WhatsApp alerts?"].join("\n\n");
  return response(declined ? "homes_search_saved_private" : "homes_search_results", homesReply(body, existing ? [] : declined ? [{ id: "resume", title: "Search again" }] : [{ id: "notify me", title: "Enable match alerts" }, { id: "no thanks", title: "No alerts" }]), 0, search.id);
}

async function applyAnswer(db: AppDatabase, scope: HomesSearchScope, search: HomesSearchSubscription, body: string, sourceEventId: string, traceId: string, now: string): Promise<boolean> {
  const missing = (await homesSearchMissingFields(db, scope))[0];
  if (missing === "apartment type") {
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, apartmentType: body, sourceEventId, traceId, now }); return true;
  }
  if (missing === "desired area or reference location") {
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, areaLabel: body, sourceEventId, traceId, now }); return true;
  }
  if (missing === "maximum rent") {
    const amount = parseNaira(body);
    const period = /\b(?:month|monthly)\b/i.test(body) ? "monthly" : /\b(?:year|annual|yearly)\b/i.test(body) ? "annual" : undefined;
    if (!amount || !period || /\b(?:entire|total|all[ -]?in|upfront)\b/i.test(body)) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, maxRentMinorUnits: amount * 100, maxRentPeriod: period, sourceEventId, traceId, now }); return true;
  }
  if (missing === "maximum upfront cash") {
    const amount = parseNaira(body); if (!amount) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, maxUpfrontMinorUnits: amount * 100, sourceEventId, traceId, now }); return true;
  }
  if (missing === "move-in date") {
    const window = extractHomesInitialDemandCriteria(body, now);
    if (!window.moveInStart) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, moveInStart: window.moveInStart, ...(window.moveInEnd ? { moveInEnd: window.moveInEnd } : {}), sourceEventId, traceId, now }); return true;
  }
  if (missing === "notification consent") {
    if (!/^(?:yes|i agree|consent|notify me|yes,? notify me)$/i.test(body)) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, notificationConsent: true,
      notificationPreference: search.notificationPreference ?? "standard", expiresAt: new Date(Date.parse(now) + 30 * 24 * 60 * 60_000).toISOString(), sourceEventId, traceId, now }); return true;
  }
  return false;
}

async function stageAction(db: AppDatabase, input: { tenantId: string; conversationIdentity: string; sourceEventId: string; traceId: string; event: WhatsAppInboundWebhookEvent }, participant: HomesParticipant, search: HomesSearchSubscription, action: HomesSearchAction, now: string): Promise<HomesSupplyConversationResult> {
  try {
    const staged = await stageHomesSearchAction(db, {
      ...searchScope(input, participant, search), action, expectedVersion: search.version, sourceEventId: `${input.sourceEventId}:review`, traceId: input.traceId,
      expiresAt: new Date(Date.parse(now) + 15 * 60_000).toISOString(), now,
    });
    return {
      outcome: "homes_search_review_ready", listingId: staged.subscription.id, writes: 1,
      message: { messageType: "interactive", body: `${staged.summary}\n\nConfirm this action?`, interactive: {
        type: "button", body: `${staged.summary}\n\nConfirm this action?`, footerText: "Ordinary relevant matching remains free.",
        buttons: [{ id: staged.token, title: "Confirm" }, { id: "homes:search:keep", title: "Not now" }],
      } },
    };
  } catch (error) {
    return response("homes_search_review_unavailable", `${error instanceof Error ? error.message : "The search could not be reviewed."} Nothing changed.`, 0, search.id);
  }
}

function clarificationPrompt(extracted: HomesDemandCriteriaExtraction): string | undefined {
  const questions: string[] = [];
  if (extracted.ambiguousRentBudget) {
    questions.push(`Is ${extracted.ambiguousRentBudget.display} your rent limit or your Total package limit? For rent, include monthly or annual, for example “rent ${extracted.ambiguousRentBudget.display} per year”.`);
  }
  if (extracted.proximityReference) {
    questions.push(`To use “close to ${extracted.proximityReference}”, please share that place as a WhatsApp location and tell me the maximum distance or travel time you would accept.`);
  }
  if (questions.length === 0) return undefined;
  const saved = [extracted.criteria.apartmentType, extracted.criteria.areaLabel].filter((value): value is string => Boolean(value));
  return `${saved.length > 0 ? `I saved ${saved.join(", ")}. ` : ""}${questions.join(" ")}`;
}

function demandPrompt(field?: string): WhatsAppOutboundMessagePayload {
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
    "maximum rent": "What is your budget? Say rent only with monthly or annual, or Total package for rent and included charges. For example: ₦3.5m rent a year, or ₦4m Total package.",
    "maximum upfront cash": "What is your Maximum Total package for rent and included charges? For example: ₦4m Total package.",
  } as Record<string, string>)[field ?? ""] ?? "Continue your apartment search when ready.";
  return homesReply(body, field ? [] : [{ id: "resume", title: "Continue search" }]);
}

function searchStatusChoices(status: string) {
  return [{ id: status === "paused" ? "resume search" : "pause search", title: status === "paused" ? "Resume search" : "Pause search" }, { id: "delete search", title: "Delete search" }, { id: "new home search", title: "New home search" }, { id: "my options", title: "Current options" }];
}

function searchScope(input: { tenantId: string; conversationIdentity: string; event: WhatsAppInboundWebhookEvent }, participant: HomesParticipant, search: HomesSearchSubscription): HomesSearchScope {
  return { tenantId: input.tenantId, actorId: input.event.fromPhoneNumber, participantId: participant.id, subscriptionId: search.id, conversationIdentity: input.conversationIdentity };
}
async function findParticipant(db: AppDatabase, tenantId: string, phoneNumber: string): Promise<HomesParticipant | undefined> {
  const row = await db.queryOne<{ id: string; tenant_id: string; canonical_phone: string; created_at: string; updated_at: string }>("SELECT id, tenant_id, canonical_phone, created_at, updated_at FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2", [tenantId, normalizeNigerianWhatsAppPhone(phoneNumber)]);
  return row ? { id: row.id, tenantId: row.tenant_id, canonicalPhone: row.canonical_phone, createdAt: row.created_at, updatedAt: row.updated_at } : undefined;
}
function searchActionToken(body: string): HomesSearchAction | undefined { return body.match(/^confirm:homes:(activate_search|pause_search|resume_search|delete_search|complete_search):/)?.[1] as HomesSearchAction | undefined; }
function parseNaira(value: string): number | undefined {
  const match = value.replace(/,/g, "").match(/(?:₦|ngn\s*)?(\d+(?:\.\d+)?)\s*([km])?/i); if (!match) return undefined;
  const multiplier = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
  const amount = Math.round(Number(match[1]) * multiplier); return Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;
}
function response(outcome: string, message: string | WhatsAppOutboundMessagePayload, writes: 0 | 1, id?: string): HomesSupplyConversationResult {
  return { outcome, message: typeof message === "string" ? { messageType: "text", body: message } : message, writes, ...(id ? { listingId: id } : {}) };
}
