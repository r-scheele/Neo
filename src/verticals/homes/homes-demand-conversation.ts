import type { AppDatabase } from "../../db";
import { normalizeNigerianWhatsAppPhone } from "../../phone";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload } from "../../whatsapp";
import type { HomesSupplyConversationResult } from "./homes-conversation";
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
} from "./homes-searches";
import { evaluateHomesSearchMatches } from "./homes-matching";
import type { HomesParticipant } from "./homes-listings";

export async function processHomesDemandConversation(
  db: AppDatabase,
  input: {
    tenantId: string; conversationIdentity: string; routeId: string; sourceEventId: string; traceId: string;
    event: WhatsAppInboundWebhookEvent; now?: string; features?: { matching: boolean };
  },
): Promise<HomesSupplyConversationResult | undefined> {
  const body = input.event.body?.trim() ?? "";
  const now = input.now ?? new Date().toISOString();
  let participant = await findParticipant(db, input.tenantId, input.event.fromPhoneNumber);
  let draft = participant ? await findHomesSearchDraft(db, { tenantId: input.tenantId, participantId: participant.id, conversationIdentity: input.conversationIdentity }) : undefined;
  const actionFromToken = searchActionToken(body);

  if (body === "homes:search:keep") {
    const current = draft ?? (participant
      ? (await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id, includeDeleted: true })).find((item) => item.status === "active" || item.status === "paused")
      : undefined);
    const state = current?.status === "active" ? "active" : current?.status === "paused" ? "paused" : "private and not active";
    return response("homes_search_review_kept", `No change was made. Your Homes search remains ${state}. Send “resume” to continue.`, 0, current?.id);
  }

  if (actionFromToken && participant) {
    const searches = await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id, includeDeleted: true });
    const tokenId = body.split(":")[3];
    const confirmation = tokenId ? await db.queryOne<{ subject_id: string }>("SELECT subject_id FROM platform_pending_confirmations WHERE id = $1 AND tenant_id = $2 AND domain = 'homes'", [tokenId, input.tenantId]) : undefined;
    const search = searches.find((item) => item.id === confirmation?.subject_id);
    if (!search) return response("homes_search_confirmation_rejected", "That search action is invalid or not yours. Nothing changed.", 0);
    const scope = searchScope(input, participant, search);
    try {
      const updated = await confirmHomesSearchAction(db, { ...scope, action: actionFromToken, token: body, confirmationEventId: input.sourceEventId, traceId: input.traceId, now });
      if (updated.status === "active" && input.features?.matching !== false && input.event.channelAddress) {
        await evaluateHomesSearchMatches(db, {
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
        });
      }
      return response(`homes_search_${updated.status}`, updated.status === "active"
        ? "Your Homes search is active. Ordinary relevant matching is free; Neo will only alert you with your consent."
        : updated.status === "paused" ? "Your Homes search is paused. No new alerts will be sent for it."
          : "Your Homes search was deleted and its private criteria and reference location were cleared.", 1, updated.id);
    } catch {
      return response("homes_search_confirmation_rejected", "That search action is stale, expired, or not yours. Nothing changed.", 0, search.id);
    }
  }

  if (!draft && participant && /^(?:pause|resume|delete)(?: my)? search$/i.test(body)) {
    const verb = body.toLowerCase().startsWith("pause") ? "pause_search" : body.toLowerCase().startsWith("delete") ? "delete_search" : "resume_search";
    const desiredStatus = verb === "pause_search" ? "active" : verb === "resume_search" ? "paused" : undefined;
    const search = (await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id })).find((item) => !desiredStatus || item.status === desiredStatus);
    if (!search) return response("homes_search_not_found", "I could not find a current search for that action. Nothing changed.", 0);
    return await stageAction(db, input, participant, search, verb, now);
  }

  if (!draft && !isDemandIntent(body)) {
    if (!participant) return undefined;
    const searches = await listHomesSearches(db, { tenantId: input.tenantId, participantId: participant.id });
    const current = searches.find((item) => item.status === "active" || item.status === "paused");
    if (!current || !/^(?:resume|continue|hi|hello|hey|menu)$/i.test(body)) return undefined;
    return response("homes_search_status", `Your latest Homes search is ${current.status}. Send “pause search”, “resume search”, “delete search”, or “new home search”.`, 0, current.id);
  }

  if (!draft) {
    const created = await createOrResumeHomesSearchDraft(db, {
      tenantId: input.tenantId, actorId: input.event.fromPhoneNumber, phoneNumber: input.event.fromPhoneNumber,
      conversationIdentity: input.conversationIdentity, sourceRouteId: input.routeId, sourceEventId: input.sourceEventId,
      traceId: input.traceId, now,
    });
    participant = created.participant;
    draft = created.subscription;
    const extracted = extractInitialCriteria(body);
    if (Object.keys(extracted).length > 0) {
      draft = await updateHomesSearch(db, { ...searchScope(input, participant, draft), expectedVersion: draft.version, ...extracted, sourceEventId: `${input.sourceEventId}:criteria`, traceId: input.traceId, now });
    }
    return response("homes_search_started", demandPrompt((await homesSearchMissingFields(db, searchScope(input, participant, draft)))[0]), 1, draft.id);
  }

  const scope = searchScope(input, participant!, draft);
  if (input.event.messageType === "location" && input.event.location) {
    draft = await setHomesSearchReferenceLocation(db, {
      ...scope, expectedVersion: draft.version, latitude: input.event.location.latitude, longitude: input.event.location.longitude,
      source: "whatsapp_shared_location", sourceEventId: input.sourceEventId, traceId: input.traceId, now,
    });
  } else if (input.event.messageType !== "text") {
    return response("homes_search_input_unsupported", demandPrompt((await homesSearchMissingFields(db, scope))[0]), 0, draft.id);
  } else if (!/^(?:resume|continue|hi|hello|hey)$/i.test(body)) {
    try {
      const applied = await applyAnswer(db, scope, draft, body, input.sourceEventId, input.traceId, now);
      if (!applied) return response("homes_search_answer_invalid", demandPrompt((await homesSearchMissingFields(db, scope))[0]), 0, draft.id);
      draft = await getHomesSearchOwned(db, scope);
    } catch (error) {
      return response("homes_search_input_rejected", `${error instanceof Error ? error.message : "I could not save that safely."} Nothing else changed.`, 0, draft.id);
    }
  }

  const missing = await homesSearchMissingFields(db, scope);
  if (missing.length > 0) return response("homes_search_progress", demandPrompt(missing[0]), 1, draft.id);
  return await stageAction(db, input, participant!, draft, "activate_search", now);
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
    const amount = parseNaira(body); if (!amount) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, maxRentMinorUnits: amount * 100, maxRentPeriod: /month/i.test(body) ? "monthly" : "annual", sourceEventId, traceId, now }); return true;
  }
  if (missing === "fee treatment") {
    const feeTreatment = /(?:include|including|total|plus).*(?:fee)|fees?.*(?:include|total|fit)/i.test(body) ? "rent_plus_disclosed_fees" : /rent only|exclude fees|before fees/i.test(body) ? "rent_only" : undefined;
    if (!feeTreatment) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, feeTreatment, sourceEventId, traceId, now }); return true;
  }
  if (missing === "move-in date") {
    const dates = [...body.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((match) => match[0]);
    if (!dates[0]) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, moveInStart: dates[0], ...(dates[1] ? { moveInEnd: dates[1] } : {}), sourceEventId, traceId, now }); return true;
  }
  if (missing === "distance or travel preference") {
    const distance = body.match(/(?:within|max(?:imum)?\s*)?\s*(\d+(?:\.\d+)?)\s*km\b/i);
    const travel = body.match(/(\d+)\s*(?:minutes?|mins?)\s*(driving|walking|transit)?/i);
    if (/^(?:skip|none|no limit|not important)$/i.test(body)) {
      await updateHomesSearch(db, { ...scope, expectedVersion: search.version, mobilityPreferenceConfirmed: true, sourceEventId, traceId, now }); return true;
    }
    if (distance) {
      await updateHomesSearch(db, { ...scope, expectedVersion: search.version, maxDistanceKm: Number(distance[1]), mobilityPreferenceConfirmed: true, sourceEventId, traceId, now }); return true;
    }
    if (travel) {
      await updateHomesSearch(db, { ...scope, expectedVersion: search.version, desiredTravelMinutes: Number(travel[1]), travelMode: (travel[2]?.toLowerCase() as "driving" | "walking" | "transit") ?? "driving", mobilityPreferenceConfirmed: true, sourceEventId, traceId, now }); return true;
    }
    return false;
  }
  if (missing === "notification preference") {
    const preference = /instant/i.test(body) ? "instant" : /standard|normal/i.test(body) ? "standard" : undefined;
    if (!preference) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, notificationPreference: preference, sourceEventId, traceId, now }); return true;
  }
  if (missing === "notification consent") {
    if (!/^(?:yes|i agree|consent|notify me|yes,? notify me)$/i.test(body)) return false;
    await updateHomesSearch(db, { ...scope, expectedVersion: search.version, notificationConsent: true,
      notificationPreference: search.notificationPreference, expiresAt: new Date(Date.parse(now) + 30 * 24 * 60 * 60_000).toISOString(), sourceEventId, traceId, now }); return true;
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

function demandPrompt(field?: string): string {
  return ({
    "apartment type": "What type of home do you need? For example: two-bedroom flat.",
    "desired area or reference location": "Which area do you want? You can type a neighbourhood or privately share a WhatsApp reference location.",
    "maximum rent": "What is your maximum rent? For example: ₦3,500,000 annual.",
    "fee treatment": "Should disclosed fees fit inside that maximum? Reply “include fees” or “rent only”.",
    "move-in date": "When can you move? Send YYYY-MM-DD, or a window like 2026-09-01 to 2026-09-30.",
    "distance or travel preference": "Any useful limit? Reply “within 10 km”, “30 minutes driving”, or “skip”. Travel is used only with supported provider evidence.",
    "notification preference": "Do you prefer standard or instant notifications? Ordinary relevant matching is free either way.",
    "notification consent": "May Neo notify you only about relevant matches for this search? Reply “Yes, notify me” to consent.",
  } as Record<string, string>)[field ?? ""] ?? "Send “resume” to continue your Homes search.";
}

function extractInitialCriteria(body: string): Partial<Pick<HomesSearchSubscription, "apartmentType" | "areaLabel" | "maxRentMinorUnits">> {
  const result: Partial<Pick<HomesSearchSubscription, "apartmentType" | "areaLabel" | "maxRentMinorUnits">> = {};
  const apartment = body.match(/\b((?:studio|self[- ]contained|one|two|three|four|1|2|3|4)[- ]?(?:bedroom)?\s*(?:flat|apartment|house|home)|(?:flat|apartment|house))\b/i);
  if (apartment) result.apartmentType = apartment[1].trim();
  const area = body.match(/\bin\s+([A-Za-z][A-Za-z, .'-]{2,60}?)(?=\s+(?:under|below|for|max|by|from)\b|$)/i);
  if (area) result.areaLabel = area[1].trim();
  const amount = parseNaira(body);
  if (amount && /₦|ngn|\b(?:under|below|max(?:imum)?|budget)\b/i.test(body)) { result.maxRentMinorUnits = amount * 100; (result as { maxRentPeriod?: "monthly" | "annual" }).maxRentPeriod = /month/i.test(body) ? "monthly" : "annual"; }
  return result;
}

function searchScope(input: { tenantId: string; conversationIdentity: string; event: WhatsAppInboundWebhookEvent }, participant: HomesParticipant, search: HomesSearchSubscription): HomesSearchScope {
  return { tenantId: input.tenantId, actorId: input.event.fromPhoneNumber, participantId: participant.id, subscriptionId: search.id, conversationIdentity: input.conversationIdentity };
}
async function findParticipant(db: AppDatabase, tenantId: string, phoneNumber: string): Promise<HomesParticipant | undefined> {
  const row = await db.queryOne<{ id: string; tenant_id: string; canonical_phone: string; created_at: string; updated_at: string }>("SELECT id, tenant_id, canonical_phone, created_at, updated_at FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2", [tenantId, normalizeNigerianWhatsAppPhone(phoneNumber)]);
  return row ? { id: row.id, tenantId: row.tenant_id, canonicalPhone: row.canonical_phone, createdAt: row.created_at, updatedAt: row.updated_at } : undefined;
}
function searchActionToken(body: string): HomesSearchAction | undefined { return body.match(/^confirm:homes:(activate_search|pause_search|resume_search|delete_search):/)?.[1] as HomesSearchAction | undefined; }
function isDemandIntent(body: string): boolean { return /\b(?:(?:looking|searching)\s+for|need|find|new home search)\b[\s\S]*\b(?:flat|house|home|place|apartment)\b/i.test(body); }
function parseNaira(value: string): number | undefined {
  const match = value.replace(/,/g, "").match(/(?:₦|ngn\s*)?(\d+(?:\.\d+)?)\s*([km])?/i); if (!match) return undefined;
  const multiplier = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
  const amount = Math.round(Number(match[1]) * multiplier); return Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;
}
function response(outcome: string, body: string, writes: 0 | 1, id?: string): HomesSupplyConversationResult {
  return { outcome, message: { messageType: "text", body } satisfies WhatsAppOutboundMessagePayload, writes, ...(id ? { listingId: id } : {}) };
}
