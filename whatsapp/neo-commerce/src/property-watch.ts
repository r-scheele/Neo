import type { OpenItem } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { recordFocus, resolveFocus, type ConversationFocus } from "../../../platform/neo-api/src/shared/conversation-focus";
import { createHash } from "node:crypto";
import { isCanonicalParticipantContext, type CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { getNotificationPermission, getNotificationPreferences, notificationParticipant, syncNotificationInbox } from "../../../platform/neo-api/src/shared/notifications/preferences";
import {
  cancelDomainConfirmation, claimDomainConfirmation, completeDomainConfirmation,
  createDomainConfirmation, defineDomainConfirmationRegistration, findOpenDomainConfirmation, type PlatformConfirmation,
} from "../../../platform/neo-api/src/shared/platform/domain-confirmation";
import { areaNamed, changedHomeType, extractHomesFollowUpDemandCriteria, homeKind, sameHomeKind, isHomesDemandIntent, isHomesSupplyIntent, readHomesDetails, readHomesSearchEdit } from "../../../platform/neo-api/src/homes/homes-language";
import { publicHomesAreaLabel, publicHomesApartmentReference } from "../../../platform/neo-api/src/homes/homes-listings";
import { formatNaira } from "../../../platform/neo-api/src/homes/homes-costs";
import { findHomesRequestedListings } from "../../../platform/neo-api/src/homes/homes-matching";
import { getHomesMobilePublishedListing } from "../../../platform/neo-api/src/homes/mobile-listings/service";
import {
  confirmHomesSearchAction, createOrResumeHomesSearchDraft, getHomesSearchOwned,
  stageHomesSearchAction, updateHomesSearch, type HomesSearchAction, type HomesSearchSubscription,
} from "../../../platform/neo-api/src/homes/homes-searches";
import { reminderReviewCancel } from "./task-conversation";

/** `shows` names the search version and the open question in Neo's reply. It is saved with that message, so a quote can be matched to it. */
export type TurnFocus = { sessionId: string; current?: ConversationFocus; next?: ConversationFocus; shows?: string[];
  /** The private workflow that answered this turn. */
  answeredBy?: "property" | "reminder" };
/** `item`: the open item it is about, as named in `openItemsFor`. `rent`: the most for a year, in kobo. `others`: anything else they want in the home. */
/** `starts`: a home that is not open yet. */
export type HomeChange = { starts?: true; item?: string; area?: string; kind?: string; rent?: number; others?: string };
type Turn = {
  focus?: TurnFocus;
  inboundEventId?: string;
  context?: CanonicalParticipantContext;
  registerWatch?: (tx: AppDatabase, watch: HomesSearchSubscription) => Promise<void>;
  tenantId: string; routeId: string; homesBrowseTenantId?: string; userId: string; eventId: string; now: string;
  text?: string; choiceId?: string; deliveryAvailable?: boolean;
  /** What the planner understood this message to want for a home Neo has open. It is shown and asked about, never saved or changed by itself. */
  homeChange?: HomeChange;
  /** The person no longer wants Neo to look for a home. `item` is the open item they mean, when the planner could tell. Neo asks before it stops. */
  homeStop?: { item?: string };
};
type Intent = Omit<Turn, "userId" | "eventId" | "now"> & { phone: string; userId?: string; now?: string };
type Reply = { body: string; choices?: { id: string; title: string }[] };
type Step = "kind" | "details" | "results" | "move" | "review" | "watching";
const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const propertyWatchIdentity = (input: Pick<Turn, "tenantId" | "routeId">, userId: string) => "pw:" + hash(input.tenantId, input.routeId, userId);
const watch = /\b(?:watch out|notify me|let me know|keep looking|alert me)\b/i;
function interestIntent(text: string) {
  const words = text.toLowerCase().replace(/[\s,.!?]+/g, " ").trim().replace(/^(?:ok|okay) /, "");
  // Only references to the current topic qualify. A named subject must go through normal routing.
  const follow = words.replace(/^(?:please|pls|abeg) /, "").replace(/^(?:can|could|would|will) you /, "")
    .replace(/ (?:please|pls|abeg)$/, "").replace(/ for me$/, "");
  if (/^(?:anything new|any news)(?: yet)?$/.test(follow)
      || /^check(?: (?:it|am|this|this one))?(?: (?:again|now))?$/.test(follow)
      || /^(?:any |what are the |what is the )?updates?(?: on (?:it|this|this one))?$/.test(follow)
      || /^(?:did you find|have you found|found) (?:anything|one|something)(?: yet)?$/.test(follow)) return "check";
  if (/^(?:notify|message|alert) me (?:about|on|for) (?:it|this|this one|this search)$/.test(follow)) return "request";
  if (/^(?:which|what) customer(?: plea\p{L}*| are you talking about)?$/u.test(words)) return "confusion";
  if (/^(?:please )?(?:create|set up|set|enable|turn on) (?:an? |the )?alerts? for (?:this|it|this search)(?: please)?$/.test(words)) return "request";
  const status = /^(?:is my interest registered|do you have my interest registered|did you save my (?:apartment|rental|property) search|are you watching for me)(?: |$)/.exec(words);
  if (status?.[0] === words) return "status";
  const request = status ? words.slice(status[0].length).replace(/^and /, "") : words;
  if (/^(?:(?:(?:can|will|could) )?you )?(?:please )?(?:message|notify|alert) me when (?:one|it) (?:is|becomes) available$/.test(request)) return "request";
}
const findOne = /^(?:please,? )?let me know when you find one[.!?]?$/i;
export const stopMonitoring = /^(?:please,? )?stop monitoring (?:the |my )?(?:apartment|flat)(?:,? please)?[.!]?$/i;
const stopLooking = /^(?:please,? )?stop looking for (?:the |my |an? )?(?:apartment|flat)\b/i;
const cancel = /^(?:(?:please,? )?stop looking for (?:the |my |an? )?(?:apartment|flat)(?:,? i(?:['’]ve)? found one)?(?:,? please)?|(?:stop|cancel|delete) (?:my |the )?(?:property|apartment) watch)[.!]?$/i;
const catalogue = /^are there any properties listed on neo(?: yet)?[?.!]*$/i;
const updates = /^(?:any updates on (?:the |my )?apartment|show (?:my )?property watch)[?.!]?$/i;
const pause = /^pause (?:my |the )?(?:property|apartment) alerts[.!]?$/i;
const resume = /^resume (?:my |the )?(?:property|apartment) alerts[.!]?$/i;
const noExactAddress = "I can’t search by exact address. ";
const isExactAddress = (area: string | undefined) => !!area && !publicHomesAreaLabel(area);
/** `unconfirmed`: a detail came from the planner, so a complete home is shown for a yes before it is saved. */
type HomeDetails = { areaLabel?: string; apartmentType?: string; maxRentMinorUnits?: number; preferences?: string; unconfirmed?: true };
/**
 * `property_kind` version 0 asks “rent, buy or short stay?” and version 1 asks for the details of the home. Everything given so far waits in `given`,
 * so nothing is saved until it is complete. `area` is a name the person still has to confirm.
 * `other` is what the home would be if an unclear message is about it. It counts only after a yes.
 */
type PromptPayload = { version: number; askPermission?: true; given?: HomeDetails; area?: string; other?: HomeDetails };
const promptCodec = {
  payloadSchemaVersion: "property-prompt-v1" as const,
  validate({ version, given, area, other }: PromptPayload) {
    if (!Number.isSafeInteger(version) || version < 0 || [given?.areaLabel, other?.areaLabel, area].some(label => label !== undefined && !publicHomesAreaLabel(label))
        || [given?.maxRentMinorUnits, other?.maxRentMinorUnits].some(amount => amount !== undefined && (!Number.isSafeInteger(amount) || amount <= 0))) throw new Error("Invalid property prompt.");
  },
};
const prompts = defineDomainConfirmationRegistration<"homes", "property_kind" | "property_watch" | "replace_search", PromptPayload>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "property-prompt-v1",
  codecs: { property_kind: promptCodec, property_watch: promptCodec, replace_search: promptCodec },
});
function kindScope(input: Intent | Turn, userId: string) {
  return { tenantId: input.homesBrowseTenantId!, actorId: userId, sessionId: propertyWatchIdentity(input, userId),
    subjectId: input.routeId, actionType: "property_kind" as const };
}
const editRent = /^(?:actually[ ,]+make it|(?:please )?(?:change|update|set|raise|lower|reduce) (?:my |the )?(?:apartment|rental|rent|flat) (?:budget|limit) to)\s+(₦\s*\d[\d,]*(?:\.\d+)?\s*(?:m|k|million)?)(?:\s+(?:a year|per year|yearly|annually))?\s*[.!]?$/i;
const rentAnswer = /^(confirm rent|keep old rent)[.!]?$/i;
const rentChange = defineDomainConfirmationRegistration<"homes", "change_rent", { version: number; amount: number }>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "property-rent-v1",
  codecs: { change_rent: { payloadSchemaVersion: "property-rent-change-v1", validate({ version, amount }) {
    if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(version) || version < 1)
      throw new Error("Invalid property rent change.");
  } } },
});
const rentButtons = (token: string) => ["Confirm rent", "Keep old rent"].map(title => ({
  title, id: "pw:rent:" + hash(token, title).slice(0, 32),
}));
// A changed area waits for the same explicit answer as a changed rent.
const editAnswer = /^(confirm change|keep old search)[.!]?$/i;
type SearchEdit = { areaLabel: string; apartmentType?: string; maxRentMinorUnits?: number; preferences?: string };
const searchChange = defineDomainConfirmationRegistration<"homes", "change_search", { version: number; edit: SearchEdit }>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "property-search-v1",
  codecs: { change_search: { payloadSchemaVersion: "property-search-change-v1", validate({ version, edit }) {
    if (!Number.isSafeInteger(version) || version < 1 || !publicHomesAreaLabel(edit?.areaLabel)
        || (edit.maxRentMinorUnits !== undefined && (!Number.isSafeInteger(edit.maxRentMinorUnits) || edit.maxRentMinorUnits <= 0)))
      throw new Error("Invalid property search change.");
  } } },
});
const editButtons = (token: string) => ["Confirm change", "Keep old search"].map(title => ({
  title, id: "pw:edit:" + hash(token, title).slice(0, 32),
}));
/** The homes a question showed. A button pressed after one of them changed does nothing. */
type ShownHomes = { search?: { id: string; version: number }; other?: string };
// A change waits here while Neo asks which home it is for.
const whichAnswer = /^(the new one|my saved search)[.!]?$/i;
const whichHome = defineDomainConfirmationRegistration<"homes", "which_home", HomeDetails & { about?: ShownHomes }>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "property-which-home-v1",
  codecs: { which_home: { payloadSchemaVersion: "property-which-home-v1", validate({ areaLabel, maxRentMinorUnits }) {
    if (isExactAddress(areaLabel) || (maxRentMinorUnits !== undefined && (!Number.isSafeInteger(maxRentMinorUnits) || maxRentMinorUnits <= 0))) throw new Error("Invalid property change.");
  } } },
});
const whichScope = (input: Intent | Turn, userId: string) => ({ ...kindScope(input, userId), actionType: "which_home" as const });
const whichButtons = (token: string) => ["The new one", "My saved search"].map(title => ({ title, id: "pw:which:" + hash(token, title).slice(0, 32) }));
// Neo asks this before it stops looking, whatever words the person used. `pause`: alerts are on, so they can be paused instead.
const stopHome = defineDomainConfirmationRegistration<"homes", "stop_home", ShownHomes & { pause?: true }>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "property-stop-home-v1",
  codecs: { stop_home: { payloadSchemaVersion: "property-stop-home-v1", validate({ search, other }) {
    if (!(search || other) || (search && (!search.id || !Number.isSafeInteger(search.version) || search.version < 1))) throw new Error("Invalid property stop.");
  } } },
});
const stopScope = (input: Intent | Turn, userId: string) => ({ ...kindScope(input, userId), actionType: "stop_home" as const });
const stopButtons = (token: string, { search, other, pause }: ShownHomes & { pause?: true }) =>
  (search && other ? ["Stop both", "Only the new one", "Only my saved one"] : ["Stop looking", ...(pause ? ["Pause alerts"] : []), "Keep looking"])
    .map(title => ({ title, id: "pw:stop:" + hash(token, title).slice(0, 32) }));
const namesHome = /\b(?:apartment|flat|house|home|rental|property|duplex|bungalow|studio|bed(?:room)?s?)\b/i;
/** “Actually in Lekki” and “I meant Lekki” correct the area when what follows is written as a name. */
function corrected(text: string) {
  const place = /^(?:(?:no|sorry|actually)[\s,]+)*(?:(?:no|sorry|actually)[\s,]+in|i meant?(?:\s+in)?)\s+(\S.*)$/is.exec(text)?.[1];
  return place && /^\p{Lu}/u.test(place) ? "Change the area to " + place : undefined;
}
/** A request to change the area. Nothing else is claimed here, so a move-in date or a product search keeps its own route. */
function areaEdit(text: string, now: string | undefined, saved: { areaLabel?: string; apartmentType?: string } = {}) {
  const correction = corrected(text), edit = readHomesSearchEdit(correction ?? text, now, saved);
  // “Change my move-in date to soon” is not a question about the area.
  if (!edit || ("unclear" in edit ? correction || !(edit.area || /\b(?:area|location|neighbou?rhood|search)\b/i.test(text)) : !edit.criteria.areaLabel)) return;
  // “Change my search to a phone in Lekki” is not about a home.
  return /\bsearch\s+to\b/i.test(text) && !namesHome.test(text) ? undefined : edit;
}
/** “Change my budget to ₦4m” right after a home search means the rent limit. */
function homeBudget(text: string) {
  const named = text.replace(/^((?:please )?(?:change|update|set|raise|lower|reduce) (?:my |the )?)(?=(?:budget|limit) to\b)/i, "$1apartment ");
  return named !== text && editRent.test(named) ? named : undefined;
}
/** What follows the area in a request where only the area, and perhaps a rent limit, could be used. */
function unusedWords(text: string, area: string, request = "") {
  const at = text.toLowerCase().lastIndexOf(area.toLowerCase());
  if (at < 0) return "the rest of your message";
  const rest = text.slice(at + area.length).replace(request.split("” for ")[1] ?? "", "")
    .replace(/^(?:[\s,.!?”"]|\b(?:and|for)\b)+|(?:[\s,.!?”"]|\b(?:for|please|pls|abeg|thanks|thank you))+$/gi, "");
  return rest && "“" + rest.slice(0, 80) + "”";
}
/** An edit that names the home needs no earlier message to say what it is about. */
const editsHome = (text: string) => editRent.test(text.trim()) || (namesHome.test(text) && !homeBudget(text.trim()) && !!areaEdit(text.trim(), undefined));
const editsSearch = (text: string, now: string | undefined) => !!homeBudget(text) || !!areaEdit(text, now);
const declineReplacement = /^(?:please )?(?:don['’]?t|do not|never) (?:replace|change|overwrite) (?:my |the |this |that |old |saved |original |home |apartment )*(?:search|draft|it)[.!]?$/i;
const replaceAnswer = /^(replace search|keep search)[.!]?$/i;
const replaceButtons = (token: string) => ["Replace search", "Keep search"].map(title => ({
  title, id: "pw:replace:" + hash(token, title).slice(0, 32),
}));
const refusesSave = /\b(?:(?:do\s+not|don['’]?t|never|no need to|not to|must not|should not)\b(?:\s+\w+){0,5}\s+(?:sav(?:e|ed|ing)|stor(?:e|ed|ing)|keep|kept|remember(?:ed)?|record(?:ed)?)\b|without\s+(?:saving|storing|keeping|recording)|no sav(?:e|ing)\b)/i;
function unsupportedRent(text: string) {
  // A move-in delay is not the period covered by the quoted rent.
  const rent = text.replace(/\b(?:wait|move in|move-in|moving in)\s+(?:for|in)\s+(?:six|\d+)[ -](?:months?|weeks?)\b/gi, "");
  return /\b(?:weekly|monthly|daily|quarterly|fortnightly|semi[- ]?annual(?:ly)?|half[- ]yearly)\b/i.test(rent)
    || /(?:\b(?:per|a|each|every|for)\s+|\/\s*)(?:(?:\d+|six)[ -]*)?(?:weeks?|wks?|months?|mos?|days?|quarter|half a year)\b/i.test(rent)
    || /\b(?:six|6)[ -]*months?\b/i.test(rent);
}
const shortPeriod = /\s*(?:(?:\b(?:per|an?|each|every)\s+|\/\s*)(?:month|week|day)\b|\b(?:monthly|weekly|daily)\b)/gi;
const rentalText = (text: string) => text.trim().replace(/\b(flat|studio)\s+at\s+(?=\p{L})/iu, "$1 in ");
const resumeWatch = (text: string) => resume.test(text) || /^notify me[.!]?$/i.test(text);
const isHousing = (text: string) => /\b(?:apartment|duplex|bungalow|bedroom)\b/i.test(text)
  || /\b(?:flat|studio)\b/i.test(text) && /\b(?:rent|renting|lease|yearly|annual|per year|(?:flat|studio)\s+(?:to let\s+)?(?:in|around|at)\s+\p{L}+)/iu.test(text);
const kindAnswer = /^(rent|buy|short stay)$/i;
const detailsAnswer = (text: string) => isHousing(text) && !updates.test(text) && !cancel.test(text) && !pause.test(text) && !resume.test(text);
// Without a request verb, require a rental type, location and explicit budget together.
const rentalBrief = /^(?:\d{1,2}[ -]bed(?:room)?\s+)?(?:flat|studio|apartment)\s+(?:around|at|in)\s+\p{L}[\p{L}\d .'’-]{0,70},\s*(?:my\s+)?budget\s+(?:is\s+)?₦?\s*\d[\d,.]*\s*(?:k|m|million)?[.!]?$/iu;
// A short description after a sale prompt is not permission to save a search or list a home.
const newRental = /^new [1-9]\d?[ -]bed(?:room)? (?:flat|apartment) in \p{L}[\p{L} ’'-]{0,60}(?: \d{1,2})?(?: under |,\s*budget (?:is )?)₦?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:k|m|million)?[.!]?$/iu;
const unclearRental = /^new [1-9]\d?[ -]bed(?:room)? (?:flat|apartment) for rent in \p{L}[\p{L} ’'-]{0,60}(?: \d{1,2})?[.!?]?$/iu;
function newRentalIntent(text: string) {
  if (!/^new /i.test(text) || /\b(?:owner|agent|available|selling|going|tenant|landlord|contact|call|address|street|road|block|plot)\b/i.test(text)) return;
  if (unclearRental.test(text)) return "clarify";
  if (newRental.test(text)) return "preview";
}
const supply = (text: string) => isHomesSupplyIntent(text)
  || /\b(?:for sale|for rent by owner|rent out|(?:looking for|need|find) (?:a |an )?(?:[a-z-]+ ){0,2}tenants?|(?:want|need) to let(?! you know)|offering (?:a |an |my )?(?:\d+ bed(?:room)? )?(?:flat|studio|apartment)|i (?:have|own) (?:a |an )?(?:\d+ bed(?:room)? )?(?:flat|studio|apartment))\b/i.test(text)
  || (!isHomesDemandIntent(text) && /\b(?:to let|offering|available (?:now|for rent))\b/i.test(text))
  || /\bavailable\s*,\s*budget\b/i.test(text);
const begins = (text: string) => !cancel.test(text) && isHousing(text) && (isHomesDemandIntent(text) || watch.test(text) || rentalBrief.test(text));
const notStopped = { body: "That option is no longer current. Nothing changed. If I’m still looking for a home you don’t want, tell me." };
const stale = { body: "That option is no longer current. Send your home search again." };

const homeMark = (search: { id: string; version: number }) => `home:${search.id}:${search.version}`;
const questionMark = (id: string) => "question:" + id;
type Quoted = { body: string | null; marks: string[] };

/**
 * Neo's message that a typed reply quotes, with what it showed when it was sent. `undefined` when nothing is quoted.
 * `body` is null when it is not a message Neo sent to this person here.
 */
async function quotedMessage(db: AppDatabase, input: Pick<Intent, "inboundEventId" | "context" | "tenantId" | "choiceId">): Promise<Quoted | undefined> {
  const id = input.inboundEventId ?? input.context?.inboundEventId;
  if (!id || input.choiceId) return;
  const row = await db.queryOne<{ quoted: string | null; body: string | null; marks: string | null }>(
    `SELECT e.payload_json::jsonb->>'quotedMessageId' AS quoted, m.body, m.parsed_intent AS marks FROM inbox_events e
     LEFT JOIN (message_events m JOIN chat_sessions s ON s.id=m.chat_session_id)
       ON m.provider=e.provider AND m.provider_message_id=e.payload_json::jsonb->>'quotedMessageId' AND m.direction='outbound'
         AND s.tenant_id=e.tenant_id AND s.domain=e.domain
         AND canonical_participant_phone_key(s.phone_number)=canonical_participant_phone_key(e.payload_json::jsonb->>'fromPhoneNumber')
     WHERE e.id=$1 AND e.tenant_id=$2 AND e.domain='commerce' AND e.privacy_erased_at IS NULL`, [id, input.tenantId]);
  return row?.quoted ? { body: row.body, marks: row.marks?.split(" ") ?? [] } : undefined;
}

async function previousTurns(db: AppDatabase, input: Intent, limit: number, includeOlder = false) {
  const id = input.inboundEventId ?? input.context?.inboundEventId;
  if (!id || !input.userId || !input.now) return [];
  return db.query<{ id: string; body: string | null; event_id: string; message_type: string; created_at: string; completed_at: string }>(
    `SELECT p.id, p.created_at, p.completed_at, p.payload_json::jsonb->>'messageType' AS message_type, p.payload_json::jsonb->>'eventId' AS event_id, CASE WHEN p.status='completed' AND p.completed_at>=u.created_at AND p.created_at>=$6
        AND p.privacy_erased_at IS NULL AND (p.payload_json::jsonb->>'forwarded') IS DISTINCT FROM 'true'
        AND p.payload_json::jsonb->'channelRoute'=e.payload_json::jsonb->'channelRoute'
        THEN p.payload_json::jsonb->>'body' END AS body
     FROM inbox_events e JOIN users u ON u.id=$2 AND u.phone_number=$3 AND u.identity_state='active'
     JOIN inbox_events p ON p.conversation_key=e.conversation_key AND p.tenant_id=e.tenant_id AND p.domain=e.domain
       AND (p.occurred_at,p.receipt_order)<(e.occurred_at,e.receipt_order)
     WHERE e.id=$1 AND e.domain='commerce' AND e.tenant_id=$4 AND e.privacy_erased_at IS NULL
       AND e.conversation_key=$5 || ':' || (e.payload_json::jsonb->>'fromPhoneNumber')
       AND canonical_participant_phone_key(e.payload_json::jsonb->>'fromPhoneNumber')=$3
     ORDER BY p.occurred_at DESC,p.receipt_order DESC LIMIT $7`,
    [id, input.userId, input.phone, input.tenantId, input.routeId, new Date(Date.parse(input.now) - (includeOlder ? 24 * 60 : 15) * 60000).toISOString(), limit]);
}

type PriorTurn = Awaited<ReturnType<typeof previousTurns>>[number];
function replacementReply(turn: PriorTurn) {
  return turn.message_type === "interactive" ? turn.body?.startsWith("pw:replace:")
    : turn.message_type === "text" && /^replace search[.!]?$/i.test(turn.body?.trim() ?? "");
}

async function completedReplacement(db: AppDatabase, input: Intent, prior: PriorTurn, row: Awaited<ReturnType<typeof current>>) {
  if (!row || row.ambiguous || row.step !== "results" || !input.userId || !input.homesBrowseTenantId) return false;
  return !!await db.queryOne(`SELECT 1 FROM platform_pending_confirmations
    WHERE tenant_id=$1 AND domain='homes' AND actor_id=$2 AND subject_id=$3 AND session_id=$4
      AND action_type='replace_search' AND status='completed' AND confirmation_event_id=$5
      AND result_json::jsonb->>'version'=$6`, [input.homesBrowseTenantId, input.userId, row.id,
    propertyWatchIdentity(input, input.userId), prior.event_id, String(row.version)]);
}

// “One” belongs to the immediately preceding rental request, never an older search after a topic switch.
async function afterRental(db: AppDatabase, input: Intent) {
  const [previous] = await previousTurns(db, input, 1);
  if (previous && replacementReply(previous)) {
    // Without a Homes mapping the router can only report that rentals are unavailable.
    if (!input.homesBrowseTenantId || await completedReplacement(db, input, previous, await current(db, input))) return previous.event_id;
    return;
  }
  if (previous?.message_type !== "text") return;
  const text = previous.body?.trim();
  if (text && !supply(text) && (begins(text) || (detailsAnswer(text) && /\d/.test(text)))) return previous?.event_id;
}

type HomeTarget = { id: string; version: number };
type Prompt = NonNullable<Awaited<ReturnType<typeof findOpenDomainConfirmation<"homes", "property_kind", PromptPayload>>>>;
type Criteria = ReturnType<typeof extractHomesFollowUpDemandCriteria>["criteria"];

const listed = new Intl.ListFormat("en-GB");
function missingDetails(given: HomeDetails) {
  return [!given.areaLabel && "area", !given.apartmentType && "apartment type", !given.maxRentMinorUnits && "yearly rent limit"].filter(part => typeof part === "string");
}
// “Ok thanks” may only be polite, so it is not a yes.
const yes = /^(?!ok(?:ay)?\b.*\bthank)(?:yes|yeah|yep|correct|sure|ok|okay|that['’]?s right)(?:[\s,]+(?:please|pls|abeg|it is|o|sir|ma|thanks|thank you))*[\s.!]*$/i, no = /^(?:no|nope)(?:,? (?:please|thanks|thank you))?[.!]*$/i;
const yesButton = (token: string) => ({ title: "Yes", id: "pw:" + hash(token, "Yes").slice(0, 32) });
/** “50k a month” right after Neo asked is about the home too, and gets the answer that only yearly rent can be checked. */
const shorterRent = (text: string, now: string | undefined) => unsupportedRent(text) && !!readHomesDetails(text.replace(shortPeriod, ""), now)?.maxRentMinorUnits;

/** Neo's last message here, or the one this message quotes, showed this search or question. */
async function justAsked(db: AppDatabase, input: Pick<Intent, "focus" | "inboundEventId" | "context" | "tenantId" | "choiceId">, mark: string) {
  const quoted = await quotedMessage(db, input);
  if (quoted) return quoted.marks.includes(mark);
  const last = input.focus && await db.queryOne<{ marks: string | null }>(
    "SELECT parsed_intent AS marks FROM message_events WHERE chat_session_id=$1 AND direction='outbound' ORDER BY created_at DESC, id DESC LIMIT 1", [input.focus.sessionId]);
  return !!last?.marks?.split(" ").includes(mark);
}

/** The open question whether to stop looking, when this message answers it, and the answer. A typed answer counts only right after the question. */
async function stopAnswered(db: AppDatabase, input: Intent | Turn, userId: string) {
  // “Yes, stop looking please” is the answer “Stop looking”.
  const text = input.text?.trim().toLowerCase().replace(/[.!]+$/, "").replace(/,? (?:please|pls|abeg)$/, "").replace(/^(?:yes|yeah|yep),? (?=stop\b|both$)/, "") ?? "";
  const agreed = text === "stop" && !/^stop\b/i.test(input.text!.trim());
  if (input.choiceId ? !input.choiceId.startsWith("pw:stop:") : !agreed && !yes.test(text) && !no.test(text) && !/^(?:both$|(?:stop|only|pause|keep) )/.test(text)) return;
  const question = await findOpenDomainConfirmation(db, stopHome, stopScope(input, userId));
  if (!question || question.confirmation.expiresAt <= (input.now ?? new Date().toISOString())) return;
  const { search, other } = question.confirmation.payload, one = !(search && other);
  const button = stopButtons(question.token, question.confirmation.payload).find(c => input.choiceId ? c.id === input.choiceId : c.title.toLowerCase() === text);
  const answer = button?.title ?? (input.choiceId ? undefined : no.test(text) || (!one && /^keep (?:both|looking)$/.test(text)) ? "Keep looking"
    : !one && text === "both" ? "Stop both" : one && agreed ? "Stop looking" : one && yes.test(text) ? "Stop looking" : undefined);
  return answer && (input.choiceId || await justAsked(db, input, questionMark(question.confirmation.id))) ? { question, answer } : undefined;
}

async function openPrompt(db: AppDatabase, input: Intent | Turn, userId: string): Promise<Prompt | undefined> {
  const pending = await findOpenDomainConfirmation(db, prompts, kindScope(input, userId));
  return pending && pending.confirmation.expiresAt > (input.now ?? new Date().toISOString()) ? pending : undefined;
}

/** “Apartment in Ilorin, 500k per annum” also answers “rent, buy or short stay?”: only a rental has a yearly rent. */
const answersKind = (text: string, now: string | undefined) => kindAnswer.test(text)
  || (detailsAnswer(text) && extractHomesFollowUpDemandCriteria(text, now).criteria.maxRentPeriod === "annual");

/** `fresh`: another home, so nothing given before counts. `other`: what the home would be after a yes, when the message may be about something else. */
/** `loose`: a detail read from words that say more than the details of a home, so they may be a question or about someone else. */
type Added = { loose?: boolean; agreed?: true; criteria: Criteria; areaToConfirm?: string; other?: HomeDetails; fresh?: boolean; several?: "areas" | "rents" };
const sameArea = (a: string | undefined, b: string | undefined) => a?.toLowerCase() === b?.toLowerCase();
function merged(given: HomeDetails, { areaLabel, apartmentType, maxRentMinorUnits, preferences }: HomeDetails): HomeDetails {
  return { ...given, ...(areaLabel ? { areaLabel } : {}), ...(maxRentMinorUnits ? { maxRentMinorUnits } : {}), ...(preferences ? { preferences } : {}),
    ...(apartmentType ? { apartmentType: given.apartmentType ? changedHomeType(given.apartmentType, apartmentType) : apartmentType } : {}) };
}
/** What the planner understood, checked. `note` says what was left out. */
function checkedChange({ area, kind, rent, others }: HomeChange): { wanted: HomeDetails; note: string } {
  const clean = (value = "") => value.replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim().replace(/^(?:null|none)$/i, "");
  const wanted: HomeDetails = {}, notes: string[] = [], place = clean(area), home = homeKind(clean(kind));
  if (/ (?:or|and) |[/&;]/i.test(place)) notes.push("I can only check one area at a time. ");
  else if (isExactAddress(place)) notes.push(noExactAddress);
  else if (place.length > 60 || (place && !/\p{L}/u.test(place))) notes.push("I couldn’t use that area name. ");
  else if (place) wanted.areaLabel = place;
  if (home) wanted.apartmentType = home;
  else if (clean(kind)) notes.push("I don’t know that kind of home, so I left it out. ");
  if (rent) wanted.maxRentMinorUnits = rent;
  if (clean(others)) notes.push("I can only use the area, size and yearly rent here, so I left the rest out. ");
  return { wanted, note: notes.join("") };
}
/** The part of `wanted` that is new for a home with these details. “Apartment” alone leaves the number of bedrooms open. */
function newDetails(known: HomeDetails, wanted: HomeDetails): HomeDetails {
  const type = wanted.apartmentType && changedHomeType(known.apartmentType, wanted.apartmentType);
  const details = { ...wanted, apartmentType: type && !/^(?:flat|apartment|house|home)$/i.test(type) && !sameHomeKind(type, known.apartmentType) ? type : undefined };
  return Object.fromEntries(Object.entries(details).filter(([key, value]) => value && String(value).toLowerCase() !== String(known[key as keyof HomeDetails]).toLowerCase()));
}
/** What a yes to Neo's question adds. `agreed`: it was a yes to the whole home. */
const confirmedBy = ({ area, other }: PromptPayload): Added => !area && !other ? { criteria: {}, agreed: true } : other ? { criteria: other, fresh: true, areaToConfirm: other.areaLabel ? undefined : area } : { criteria: area ? { areaLabel: area } : {} };

/**
 * “Is” and “it's” are the only verbs that words made only of home details can have, so without one and without a question mark they just list what is wanted.
 * “My budget is 2m” and “the area is Yaba” say what is wanted too. “The rent is 2m” may be what some home costs.
 */
const asksOrTells = /\?|\bit['’]?s\b|(?<!\b(?:area|location|type|budget|limit|max(?:imum)?)\s+)\b(?:is|costs?)\b/i;
/**
 * What a message adds to the home Neo is asking about. Undefined when it is about something else.
 * After another topic only a message made of home details counts, and it must name the home.
 */
async function detailsAdded(db: AppDatabase, input: Intent, text: string, prompt: Prompt): Promise<Added | undefined> {
  const { given = {}, area, other } = prompt.confirmation.payload, now = input.now;
  if (supply(text) || begins(text)) return;
  const asked = await justAsked(db, input, questionMark(prompt.confirmation.id));
  if (asked && (yes.test(text) || no.test(text)) && (area || other || !missingDetails(given).length)) return yes.test(text) ? confirmedBy(prompt.confirmation.payload) : { criteria: {}, areaToConfirm: other && area };
  // Right after “Should I look for this: …?” a correction changes the home on offer.
  const change = (criteria: Criteria): Added => other ? { criteria: {}, areaToConfirm: area, other: merged(other, criteria) } : { criteria, areaToConfirm: criteria.areaLabel ? undefined : area };
  const edit = asked ? areaEdit(text, now, other ?? given) : undefined;
  if (edit) return change("unclear" in edit ? {} : edit.criteria);
  const amount = asked && editRent.exec(homeBudget(text) ?? text)?.[1];
  if (amount) return change(extractHomesFollowUpDemandCriteria("budget " + amount + " per year", now).criteria);
  // “Yes, 500k” confirms the question and adds the rent.
  const more = asked && (area || other) && /^(?:yes|yeah|yep)[\s,.!]+(\S.*)$/is.exec(text)?.[1];
  const read = readHomesDetails(more || text, now), known = given.areaLabel ?? area;
  if (read && (asked || read.specific)) {
    const { namesHome: home, plainBeds: _beds, specific: _specific, unsure: statesRent, areaToConfirm, several, ...criteria } = read, place = criteria.areaLabel ?? areaToConfirm;
    // A question, or what a home costs (“Two bedroom in Lekki is 3m”), is not yet what they want, so the planner is asked and the home is only offered.
    const unsure = statesRent || asksOrTells.test(text);
    if (more && !unsure && (other || !place)) { const agreed = confirmedBy(prompt.confirmation.payload); return { ...agreed, criteria: merged(agreed.criteria, criteria), areaToConfirm: areaToConfirm ?? (place ? undefined : agreed.areaToConfirm), several }; }
    // “Yes, the rent is 500k” confirms the area, and the home is shown with that rent.
    if (more && !other && !place) return { criteria: {}, other: merged({ ...given, areaLabel: area }, criteria), several };
    const another = !!place && !!known && !sameArea(place, known);
    // So does a detail, unless it names the area given before.
    if (asked && other && !(home && place) && !unsure && !areaToConfirm && !several && !(place && sameArea(place, given.areaLabel))) return { criteria: {}, areaToConfirm: area, other: merged(other, criteria) };
    // “My rent is 500k” and “Ojo 50k” may be about something else once the home has an area. “It's three bedroom” is about the home on offer.
    if (unsure || (another && !home && criteria.maxRentMinorUnits)) return { ...(unsure ? { loose: true } : {}), criteria: {}, areaToConfirm: area, other: merged(unsure && other && !(home && place) ? other : given, { ...criteria, areaLabel: place }) };
    return { criteria, areaToConfirm: place ? areaToConfirm : area, several, fresh: another && home };
  }
  if (!asked || !(detailsAnswer(text) || /\b(?:flat|studio)\b/i.test(text))) return;
  // Words about a home that are not only details: “a furnished flat in Ilorin with a balcony, 500k”.
  const { criteria } = extractHomesFollowUpDemandCriteria(text, now), found = criteria.areaLabel && !/^the\s+\p{Ll}/u.test(criteria.areaLabel) ? areaNamed(criteria.areaLabel) : undefined;
  const rent = criteria.maxRentMinorUnits ?? criteria.unresolvedBudgetMinorUnits, place = found?.place, another = !!place && !!known && !sameArea(place, known);
  const loose = !!(place || rent || (criteria.apartmentType && !/^(?:flat|apartment|house|home)$/i.test(criteria.apartmentType)));
  // “The apartment I visited in Lekki was 3m” and a friend's flat in another area may not be what the person wants.
  if (found?.remark || another || (rent && !place))
    return { loose, criteria: {}, areaToConfirm: area, other: merged(another ? {} : given, { areaLabel: place, apartmentType: criteria.apartmentType, maxRentMinorUnits: rent ?? undefined, preferences: criteria.preferences }) };
  // These words may also be a question or about someone else. So when they would complete the home, it is only offered, with a notice for what Neo cannot save.
  const { areaLabel: _area, apartmentType, maxRentMinorUnits: _rent, unresolvedBudgetMinorUnits: _unresolved, preferences, ...notice } = criteria;
  const home = merged(given, { areaLabel: place, apartmentType, preferences, maxRentMinorUnits: rent ?? undefined });
  if (!missingDetails(home).length) return { loose, criteria: notice, other: home };
  return { loose, criteria: { ...criteria, areaLabel: found?.sure ? place : undefined }, areaToConfirm: found?.sure ? undefined : place ?? area };
}

async function current(db: AppDatabase, input: Intent, target?: HomeTarget) {
  const rows = await db.query<{ id: string; participant_id: string; step: Step; status: string; user_id: string; version: number; updated_at: string; complete: boolean; home: string; area: string | null; rent: number | string | null }>(
    `SELECT s.apartment_type||' in '||s.area_label AS home, s.area_label AS area, s.max_rent_minor_units AS rent, s.area_label IS NOT NULL AND s.apartment_type IS NOT NULL AND s.max_rent_minor_units IS NOT NULL AS complete,s.id,s.version,s.status,s.updated_at,s.participant_id,s.commerce_watch_step AS step,u.id AS user_id
     FROM users u JOIN homes_participants p ON p.canonical_phone=u.phone_number
     JOIN homes_search_subscriptions s ON s.participant_id=p.id AND s.tenant_id=p.tenant_id
     WHERE u.identity_state='active' AND u.phone_number=$1 AND s.tenant_id=$2 AND (p.user_id IS NULL OR p.user_id=u.id) AND s.source_route_id=$3
       AND s.conversation_identity=$4 AND s.status IN ('draft','active','paused') AND s.commerce_watch_step IS NOT NULL
       AND (s.expires_at IS NULL OR s.expires_at>$5)
       AND ($6::text IS NULL OR (s.id=$6 AND s.version=$7 AND u.id=$8))
       ORDER BY s.updated_at DESC LIMIT 2`,
    [input.phone, input.homesBrowseTenantId, input.routeId, propertyWatchIdentity(input, input.userId!),
      input.now ?? new Date().toISOString(), target?.id ?? null, target?.version ?? null, input.userId ?? null]);
  return rows[0] && { ...rows[0], ambiguous: rows.length > 1 };
}

function nearbyPlace(text: string) {
  if (text.length > 90) return;
  const request = /^(?:try (.+) instead|what about (.+?))[?.!]?$/i.exec(text);
  const cataloguePlace = /^(?:(?:is|are) there |do you have |which |what )?(?:any )?(?:areas?|neighbou?rhoods?|rentals?|apartments?|listings?|anything) (?:do you have |(?:(?:are|is) )?(?:listed|available) )?in (.+?)[?.!]?$/i.exec(text)?.[1];
  const candidate = cataloguePlace ?? request?.[1] ?? request?.[2] ?? text;
  const area = request ? candidate.replace(/^the area /i, "") : candidate;
  if (!publicHomesAreaLabel(area) || !/^[\p{L}][\p{L}’'-]*(?: [\p{L}][\p{L}’'-]*){0,2}(?: \d{1,2})?$/u.test(area) || area.length > 60
      || /\b(?:nearby|hello|hi|hey|thanks|sorry|nevermind|bye|cool|data|airtime|recharge|jobs?|yes|no|ok|okay|help|menu|good|please|sneakers?|shoes?|phones?|iphone|shopping|shop|cart|checkout|basket|laptops?|tv|headphones?|shirts?|bags?|street|road|block|plot|address|selling|going|remind|show|find|want|need|tracking|updates?|pause|resume|cancel|start|edit|my|the|me|it|stop|orders?|delivery|payments?|refunds?|reminders?|rent|buy|sell|price|budget|alerts?|search|watch|products?|items?|today|tomorrow)\b/i.test(area)) return;
  return { area, catalogue: !!cataloguePlace, needsLabel: !cataloguePlace && (!request || candidate === area && / \p{L}/u.test(area)), clarify: false };
}

async function nearbyAnswer(db: AppDatabase, input: Intent, saved?: Awaited<ReturnType<typeof current>>,
  earlier?: Awaited<ReturnType<typeof previousTurns>>) {
  if (!input.homesBrowseTenantId || !input.userId || !input.now || input.choiceId) return;
  const place = nearbyPlace(input.text?.trim() ?? "");
  if (!place) return;
  // Anchor every follow-up to the original prompt. A reply never renews its 15-minute window.
  const history = earlier ?? await previousTurns(db, input, 6);
  if (!history.length) return;
  const row = saved ?? await current(db, input);
  if (!row || row.ambiguous || row.step !== "results") return;
  const chain = [place];
  for (const prior of history) {
    if (!prior.body || row.updated_at > prior.created_at) return;
    if (earlier && !(Date.parse(prior.created_at) >= Date.parse(input.now) - 15 * 60000)) return;
    if (prior.message_type === "interactive") {
      if (![...buttons(row, "results"), ...propertyActivityChoices(row)].some(b => b.title === "Nearby areas" && b.id === prior.body)) return;
    } else {
      if (prior.message_type !== "text") return;
      if (!/^nearby areas$/i.test(prior.body.trim())) {
        const preceding = nearbyPlace(prior.body.trim());
        if (!preceding) return;
        chain.push(preceding);
        continue;
      }
    }
    // Bare names need evidence from a public label. Never turn an unknown product or reply into a location.
    const required = chain.filter(p => p.needsLabel).map(p => p.area.toLowerCase());
    if (required.length) {
      const labels = await db.query<{ area_label: string }>(`SELECT DISTINCT area_label FROM homes_listings
        WHERE tenant_id=$1 AND status='published' AND published_at IS NOT NULL
        AND (expires_at IS NULL OR expires_at>$2)
        AND regexp_split_to_array(lower(area_label), ' *, *') && $3::text[]`, [input.homesBrowseTenantId, input.now, required]);
      const parts = new Set(labels.flatMap(row => publicRentalArea(row.area_label)?.toLowerCase().split(/ *, */) ?? []));
      const missing = required.filter(name => !parts.has(name));
      if (missing.length) {
        if (missing.some(name => !/^\p{L}+$/u.test(name)) || await hasPublishedRentals(db, input.homesBrowseTenantId, input.now)) return;
        if (place.needsLabel) return { ...place, clarify: true };
      }
    }
    return place;
  }
}

export function otherHomeSearch(db: AppDatabase, userId: string, now: string) {
  return db.queryOne(`SELECT 1 FROM homes_search_subscriptions s JOIN homes_participants p
      ON p.id=s.participant_id AND p.tenant_id=s.tenant_id
      WHERE p.user_id=$1 AND s.commerce_watch_step IS NULL AND s.status NOT IN ('expired','deleted')
        AND (s.expires_at IS NULL OR s.expires_at>$2) LIMIT 1`, [userId, now]);
}

// A later status question may refer to the last rental conversation. It cannot revive an old button or consent.
async function rentalContext(db: AppDatabase, input: Intent, row: Awaited<ReturnType<typeof current>>) {
  if (!row || !input.homesBrowseTenantId || !input.userId || row.step === "kind") return false;
  const intent = interestIntent(input.text ?? "");
  // After “Edit search” a complete search can still take a change, but no other question.
  if (row.step === "details" && (intent || !row.complete)) return false;
  if (input.focus?.current && input.now && (intent === "check" || intent === "request")) {
    if (intent === "request" && await otherHomeSearch(db, input.userId, input.now)) return false;
    return !row.ambiguous && resolveFocus({
      now: input.now, focus: input.focus.current,
      scope: { actorUserId: input.userId, chatSessionId: input.focus.sessionId, routeId: input.routeId, tenantId: input.homesBrowseTenantId },
      references: [{ kind: "home", id: row.id, version: row.version }],
    }).status === "current";
  }
  // Consecutive questions can share context, but never skip a change of topic or an erased turn.
  const history = await previousTurns(db, input, 16, true);
  if (intent === "confusion"
      && (history[0]?.message_type !== "text" || interestIntent(history[0].body ?? "") !== "check")) return false;
  const prior = history.find((turn, index) => {
    if (turn.message_type !== "text" || !turn.body) return true;
    const intent = interestIntent(turn.body);
    // “Change the area to Lekki” says nothing about its subject, so the turn before it decides.
    if (!intent && editsSearch(turn.body.trim(), turn.created_at) && !editsHome(turn.body)) return false;
    if (intent !== "confusion") return !intent;
    const previous = history[index + 1];
    return previous?.message_type !== "text" || interestIntent(previous.body ?? "") !== "check";
  });
  if (!prior?.body) return false;
  // A skipped check cannot reselect a search that changed after the original question.
  if (history[0] !== prior && Date.parse(row.updated_at) > Date.parse(prior.completed_at)) return false;
  const body = prior.body.trim();
  if (replacementReply(prior)) return completedReplacement(db, input, prior, row);
  // Activity shows a section, not a record token. Never guess between displayed searches.
  if ((prior.message_type === "interactive" && body === "activity:homes")
      || (prior.message_type === "text" && /^home search details$/i.test(body))) {
    if (!(Date.parse(row.updated_at) <= Date.parse(prior.created_at))) return false;
    return !await otherHomeSearch(db, input.userId, prior.created_at);
  }
  if (prior.message_type === "interactive")
    return /^pw:(?:edit|rent):/.test(body) || propertyActivityChoices(row).some(b => b.id === body)
      || buttons(row, "results").some(b => b.title === "Nearby areas" && b.id === body)
      || (row.step === "move" && buttons(row, "results").some(b => b.title === "Notify me" && b.id === body))
      // Saving the move-in choice advances the search by one version.
      || (row.step === "review" && buttons({ id: row.id, version: row.version - 1 }, "move").some(b => b.id === body))
      || (row.step === "details" && [...buttons(row, "results"), ...buttons(row, "review")].some(b => b.title === "Edit search" && b.id === body))
      || (row.step === "watching" && body.startsWith("pw:allow:"));
  if (prior.message_type !== "text") return false;
  if (editAnswer.test(body) || rentAnswer.test(body) || editsHome(body)) return true;
  if (/^nearby areas$/i.test(body) || updates.test(body) || pause.test(body) || resume.test(body)
      || (row.step === "watching" && /^(?:confirm watch|allow alerts)$/i.test(body))
      || (row.step === "move" && /^notify me[.!?]?$/i.test(body))
      || (row.step === "details" && (/^edit search$/i.test(body) || (isHousing(body) && !supply(body))))
      || (row.step === "review" && follows("move", body))) return true;
  if (begins(body) && !supply(body)) return true;
  // Recheck the preceding answer against its own Nearby prompt, including the original time and route.
  const start = history.indexOf(prior) + 1;
  return !!await nearbyAnswer(db, { ...input, text: body, now: prior.created_at }, row, history.slice(start, start + 6));
}

const namesSaved = (text: string) => [cancel, stopMonitoring, pause, resume, /^cancel watch[.!]?$/i].some(r => r.test(text))
  || (editsHome(text) && !/^actually\b/i.test(text));
/** Typed words that change the saved search, its alerts or its next step. Answers to an open question are matched to that question instead. */
const changesSaved = (text: string, now: string | undefined) => namesSaved(text) || editRent.test(text) || editsSearch(text, now) || resumeWatch(text)
  || findOne.test(text) || interestIntent(text) === "request" || /^(?:(?:okay,? )?(?:can you )?(?:please )?watch out\b.*|let me know when it.s available|edit search|flexible|\d{4}-\d{2}-\d{2})[.!?]?$/i.test(text);

/** A marker counts only while the message, as delivered, still talks about the search. A generic failure text does not. */
const showsSaved = (quoted: Quoted | undefined, row: { id: string; version: number }) => !!quoted?.marks.includes(homeMark(row))
  && /\b(?:search|apartment|rent(?:als?)?|alerts?|watch(?:ing)?|move[ -]in)\b/i.test(quoted.body ?? "");

/**
 * What a change is about when it quotes a message. `current`: nothing is quoted, or the message showed this version of the saved search.
 * `other`: an older version, another home or a message Neo cannot identify, so nothing may change. `elsewhere`: another subject.
 */
async function quotedSearch(db: AppDatabase, input: Intent, row: Awaited<ReturnType<typeof current>> | undefined): Promise<"current" | "other" | "elsewhere"> {
  const text = input.text?.trim() ?? "";
  if (input.choiceId || !row || row.ambiguous || row.step === "kind" || !changesSaved(text, input.now)) return "current";
  const quoted = await quotedMessage(db, input);
  if (!quoted || showsSaved(quoted, row)) return "current";
  if (namesSaved(text) || quoted.marks.some(mark => /^(?:home|question):/.test(mark))) return "other";
  if (quoted.body === null) return follows(row.step, text) || await rentalContext(db, input, row) ? "other" : "elsewhere";
  return / in .+, up to ₦[\d,.]+ a year|\b(?:apartment|rentals?|home search|move in)\b/i.test(quoted.body) ? "other" : "elsewhere";
}

/** “Change the area to…” belongs to the saved search when it names a home, quotes that search or the chat is still about it. */
async function editsSaved(db: AppDatabase, input: Intent, row: Awaited<ReturnType<typeof current>>) {
  const text = input.text?.trim() ?? "";
  return !input.choiceId && !!row && row.step !== "kind" && (row.step !== "details" || row.complete) && editsSearch(text, input.now)
    && (editsHome(text) || showsSaved(await quotedMessage(db, input), row) || await rentalContext(db, input, row));
}

/** An answer to “Edit search”. Other money or another home in the chat is not one. */
async function editsDetails(db: AppDatabase, input: Intent, row: Awaited<ReturnType<typeof current>>) {
  const text = input.text?.trim() ?? "";
  return !input.choiceId && row?.step === "details" && row.complete && (readHomesDetails(text, input.now)?.plainBeds === false || isHousing(text)) && await justAsked(db, input, homeMark(row));
}

function follows(step: Step, text: string) {
  if (cancel.test(text) || updates.test(text)) return true;
  if (pause.test(text) && step === "review") return true;
  if (step === "results" || step === "watching" || step === "move") {
    if (pause.test(text) || editRent.test(text)) return true;
  }
  if (step !== "kind" && (editAnswer.test(text) || rentAnswer.test(text))) return true;
  if (step === "watching") return resumeWatch(text);
  if (step === "kind") return false;
  if (step === "results") return /^(?:notify me|(?:okay,? )?(?:can you )?(?:please )?watch out\b.*|let me know when it.s available)[.!?]?$/i.test(text) || /^(edit search|nearby areas)$/i.test(text);
  if (step === "move") return /^(flexible|\d{4}-\d{2}-\d{2})$/i.test(text);
  return step === "review" && /^(confirm watch|allow alerts|cancel watch|edit search)$/i.test(text);
}

export async function propertyWatchIntent(db: AppDatabase, input: Intent): Promise<boolean> {
  if (input.choiceId) return input.choiceId.startsWith("pw:");
  const text = input.text?.trim() ?? "";
  if (replaceAnswer.test(text) || declineReplacement.test(text)) return true;
  if (input.homesBrowseTenantId && input.userId && await stopAnswered(db, input, input.userId)) return true;
  if (stopMonitoring.test(text) || (stopLooking.test(text) && !cancel.test(text))) return true;
  if (interestIntent(text)) {
    if (!input.userId || !input.homesBrowseTenantId) return false;
    const row = await current(db, input), about = await quotedSearch(db, input, row);
    return about === "other" || (about === "current" && await rentalContext(db, input, row));
  }
  if (findOne.test(text)) {
    const about = await quotedSearch(db, input, input.userId && input.homesBrowseTenantId ? await current(db, input) : undefined);
    return about === "other" || (about === "current" && !!await afterRental(db, input));
  }
  if (supply(text) && isHousing(text)) return false;
  if (begins(text) || catalogue.test(text) || newRentalIntent(text)) return true;
  if (await nearbyAnswer(db, input)) return true;
  if (whichAnswer.test(text)) {
    const which = input.userId && input.homesBrowseTenantId ? await findOpenDomainConfirmation(db, whichHome, whichScope(input, input.userId)) : undefined;
    return !!which && await justAsked(db, input, questionMark(which.confirmation.id));
  }
  if (!input.homesBrowseTenantId || !text || ![watch, cancel, updates, pause, resume, editRent, rentAnswer, editAnswer, /^(rent|buy|short stay|edit search|nearby areas|flexible|confirm watch|allow alerts|cancel watch|\d{4}-\d{2}-\d{2})$|\b(?:bedroom|flat|apartment|rent|budget)\b/i].some(r => r.test(text)) && !editsSearch(text, input.now)
    && !yes.test(text) && !no.test(text) && !refusesSave.test(text) && !readHomesDetails(text, input.now) && !shorterRent(text, input.now)) return false;
  const userId = input.userId ?? (await db.queryOne<{id:string}>("SELECT id FROM users WHERE phone_number=$1 AND identity_state='active'", [input.phone]))?.id;
  const row = userId ? await current(db, { ...input, userId }) : undefined;
  const prompt = userId && !cancel.test(text) ? await openPrompt(db, input, userId) : undefined;
  if (prompt && (prompt.confirmation.payload.version === 0 ? answersKind(text, input.now)
    : updates.test(text) ? !row?.complete : refusesSave.test(text) || shorterRent(text, input.now) ? await justAsked(db, input, questionMark(prompt.confirmation.id))
    : !!await detailsAdded(db, input, text, prompt))) return true;
  if (!row) return false;
  const about = await quotedSearch(db, { ...input, userId }, row);
  return about === "other" || (about === "current" && (follows(row.step, text) || await editsDetails(db, { ...input, userId }, row) || await editsSaved(db, { ...input, userId }, row)));
}

const actions: Record<Step, string[]> = {
  kind: ["Rent", "Buy", "Short stay"], details: [], results: ["Notify me", "Edit search", "Nearby areas"],
  move: ["Flexible"], review: ["Confirm watch", "Edit search", "Cancel watch"], watching: ["Stop apartment watch"],
};
function buttons(search: Pick<HomesSearchSubscription, "id" | "version">, step: Step) {
  return actions[step].map(title => ({ title, id: "pw:" + hash(search.id, String(search.version), step, title).slice(0, 32) }));
}

export function propertyActivityChoices(search: { id: string; version: number; status: string; step: string | null }) {
  const titles = search.step === "results" && search.status === "draft" ? ["Check now", "Nearby areas"]
    : search.step === "watching" && search.status === "active" ? ["Check now", "Pause alerts"]
    : search.step === "watching" && search.status === "paused" ? ["Check now"] : [];
  return titles.map(title => ({ title, id: "pw:activity:" + hash(search.id, String(search.version), search.status, search.step!, title).slice(0, 32) }));
}

/** What the person has chosen for apartment alerts. A stop also ends any question about turning them on. */
async function alertChoice(db: AppDatabase, userId: string, now: string): Promise<"stopped" | "paused" | undefined> {
  const prefs = await getNotificationPreferences(db, userId);
  const permission = await getNotificationPermission(db, userId, "purpose", "apartment_match_alerts");
  if (prefs.optedOut || prefs.marketingOptedOut || permission?.granted === false) return "stopped";
  return [prefs.pausedUntil, permission?.pausedUntil].some(until => Boolean(until && Date.parse(until) > Date.parse(now))) ? "paused" : undefined;
}

export async function propertyAlertsPaused(db: AppDatabase, userId: string, now: string): Promise<boolean> {
  return await alertChoice(db, userId, now) !== undefined;
}

const homeLimits = (home: HomeDetails) => [[home.apartmentType, home.areaLabel].filter(Boolean).join(" in "),
  home.maxRentMinorUnits && "up to " + formatNaira(home.maxRentMinorUnits) + " a year"].filter(Boolean).join(", ");
/**
 * What this person has open about homes, for the planner to read: the saved search, and each question while Neo still takes its answer.
 * Written from the home's own fields. Neo's messages are not copied, because they can hold a lister's words or the person's preferences.
 */
export async function openHomes(db: AppDatabase, input: Intent & { userId: string; now: string }): Promise<OpenItem[]> {
  const row = await current(db, input);
  const latest = await db.query<{ id: string; action_type: string; payload: string; created_at: string; expires_at: string }>(`SELECT DISTINCT ON (action_type) id, action_type, canonical_payload_json AS payload, created_at, expires_at
    FROM platform_pending_confirmations WHERE tenant_id=$1 AND domain='homes' AND actor_id=$2 AND session_id=$3 AND status='awaiting_confirmation'
      AND subject_id=CASE WHEN action_type IN ('property_kind','which_home','stop_home') THEN $4 ELSE $5 END ORDER BY action_type, created_at DESC, id DESC`,
    [input.homesBrowseTenantId, input.userId, propertyWatchIdentity(input, input.userId), input.routeId, row && !row.ambiguous ? row.id : ""]);
  const choice = row && !row.ambiguous && row.step !== "results" ? await alertChoice(db, input.userId, input.now) : undefined;
  const asked = <T extends { version?: number }>(action: string) => {
    const question = latest.find(({ action_type, expires_at }) => action_type === action && expires_at > input.now);
    const payload = question && JSON.parse(question.payload) as T;
    return payload && (["property_kind", "which_home", "stop_home"].includes(action) || payload.version === row?.version) ? payload : undefined;
  };
  const items: OpenItem[] = [];
  const add = (id: string, label: string, waitingFor?: string) => items.push({ id, kind: "home_search", label, ...(waitingFor ? { waitingFor } : {}) });
  if (row?.ambiguous) add("saved_home", "more than one saved home search");
  else if (row) {
    const alerts = row.status === "draft" || choice === "stopped" ? "off" : row.status === "paused" || choice ? "paused" : "on";
    // Leaving the search after “Edit search”, or any other topic, closes that question.
    const editing = row.step === "details" && (!row.complete || await justAsked(db, input, homeMark(row)));
    add("saved_home", row.complete ? `saved search: ${row.home}, up to ${formatNaira(Number(row.rent))} a year, alerts ${alerts}` : "a home search without all its details",
      editing ? "the area, number of bedrooms and yearly rent limit, or one of them to change" : row.step === "move" && choice !== "stopped" ? "a move-in date, or that it is flexible" : undefined);
  }
  const kind = asked<PromptPayload>("property_kind");
  if (kind) {
    const given = kind.given ?? {}, missing = missingDetails(given);
    add("new_home", homeLimits(given) ? "a home they asked about, not saved: " + homeLimits(given) : "a home they asked about, not saved",
      kind.version === 0 ? "whether they want to rent, buy or a short stay" : kind.other ? "whether to look for " + homeLimits(kind.other) + " instead"
        : kind.area ? "whether " + kind.area + " is the area" : missing.length ? "the " + listed.format(missing) : "whether to search for it");
  }
  const replace = asked<PromptPayload>("replace_search");
  if (replace && !await refusedSince(db, input, latest.find(({ action_type }) => action_type === "replace_search")!.created_at)) add("replacement_home", "another home they asked about, not saved: " + homeLimits(replace.given ?? {}), "whether it replaces the saved search");
  const rent = asked<{ version: number; amount: number }>("change_rent");
  if (rent) add("rent_change", "a change to the saved search, not made yet", "whether to change the rent limit to " + formatNaira(rent.amount) + " a year");
  const change = asked<{ version: number; edit: SearchEdit }>("change_search");
  if (change) add("search_change", "a change to the saved search, not made yet", "whether to change it to " + homeLimits(change.edit) + (change.edit.preferences ? ", with other preferences" : ""));
  const review = row?.step === "review" && choice !== "stopped" ? asked<PromptPayload>("property_watch") : undefined;
  if (review) add("home_alerts", "alerts for the saved search, not on yet", review.askPermission ? "whether to allow apartment alerts" : "whether to start the alerts");
  // Right after “Which home do you mean?” Neo waits for one of these homes, and the change waits with the question.
  const which = latest.find(({ action_type }) => action_type === "which_home"), unplaced = asked<HomeDetails & { version?: number }>("which_home");
  if (which && unplaced && await justAsked(db, input, questionMark(which.id))) for (const item of items)
    if (["saved_home", "new_home", "replacement_home"].includes(item.id)) item.waitingFor = `whether the change they just asked for${homeLimits(unplaced) && ` (${homeLimits(unplaced)})`} is for this home`;
  const stop = latest.find(({ action_type }) => action_type === "stop_home"), ending = asked<ShownHomes & { version?: number }>("stop_home");
  if (stop && ending && await justAsked(db, input, questionMark(stop.id))) for (const item of items)
    if (item.id === "saved_home" ? ending.search : latest.some(q => q.id === ending.other && { property_kind: "new_home", replace_search: "replacement_home" }[q.action_type] === item.id)) item.waitingFor = "whether to stop looking for this home";
  return items;
}
/** “Don’t save it” ends the question whether another home replaces the saved search, as it does when the answer comes. */
const refusedSince = async (db: AppDatabase, input: Intent, since: string) =>
  (await previousTurns(db, input, 16)).some(turn => turn.created_at > since && (!turn.body || refusesSave.test(turn.body)));

/** Neo is waiting for an answer about another home: its details, or whether it replaces the saved search. */
function asksAboutHome(db: AppDatabase, input: Intent, userId: string, now: string) {
  return db.queryOne(`SELECT 1 FROM platform_pending_confirmations WHERE tenant_id=$1 AND domain='homes' AND actor_id=$2 AND session_id=$3
    AND status='awaiting_confirmation' AND action_type IN ('property_kind','replace_search') AND expires_at>$4 LIMIT 1`,
    [input.homesBrowseTenantId, userId, propertyWatchIdentity(input, userId), now]);
}

/**
 * Ordinary words about a home that the rules here cannot be sure of, so the planner is asked. Commands, home details and a request with an amount are clear without it.
 * `loose`: a detail may be in them, right after Neo asked for one: “My friend pays 2m for a flat in Yaba”. `aside`: they may set a home aside: “I no longer need the flat”.
 */
export async function homeWords(db: AppDatabase, input: Intent): Promise<"loose" | "aside" | undefined> {
  const text = input.text?.trim() ?? "", now = input.now ?? new Date().toISOString();
  if (!input.userId || input.choiceId || changesSaved(text, now) || [updates, catalogue, stopLooking, declineReplacement, refusesSave].some(r => r.test(text)) || newRentalIntent(text)) return;
  const prompt = unsupportedRent(text) ? undefined : await openPrompt(db, input, input.userId);
  if (prompt?.confirmation.payload.version === 1 && (await detailsAdded(db, input, rentalText(text), prompt))?.loose) return "loose";
  if (!(isHousing(text) || /\b(?:flat|studio)\b/i.test(text)) || interestIntent(text) || readHomesDetails(text, now)) return;
  const { criteria } = extractHomesFollowUpDemandCriteria(text, now);
  if (criteria.maxRentMinorUnits || criteria.unresolvedBudgetMinorUnits) return;
  return await current(db, input) || await asksAboutHome(db, input, input.userId, now) ? "aside" : undefined;
}

// A planner hint can display the existing versioned control, never press it or advance a step.
export async function reviewHomeFocus(db: AppDatabase, input: Intent & { userId: string; now: string },
  purpose: "resume_home" | "leave_home" | "request_home_alert", available: boolean, target?: HomeTarget & { check?: boolean }): Promise<Reply> {
  const { focus, homesBrowseTenantId: tenantId, userId, now } = input;
  const leaving = purpose === "leave_home";
  const clarify = { body: leaving ? "Okay, we can come back to it later. Nothing changed." : "Which home search do you mean? Nothing changed." };
  if (!focus || !tenantId || (target && (purpose !== "resume_home" || !target.id || !Number.isSafeInteger(target.version)))) return clarify;
  const row = await current(db, input, target);
  if (!row || row.ambiguous || (!target && await otherHomeSearch(db, userId, now))) return clarify;
  // A home Neo is still asking about may be the one they mean, so the saved one is not named.
  if (leaving && await asksAboutHome(db, input, userId, now)) return clarify;
  const scope = { actorUserId: userId, chatSessionId: focus.sessionId, tenantId, routeId: input.routeId };
  const reference = { kind: "home", id: row.id, version: row.version };
  if (purpose === "request_home_alert" && resolveFocus({ scope, now, focus: focus.current,
    references: [reference] }).status !== "current") return clarify;
  const search = await getHomesSearchOwned(db, { tenantId, actorId: userId, participantId: row.participant_id,
    subscriptionId: row.id, conversationIdentity: propertyWatchIdentity(input, userId) });
  if (search.version !== row.version || search.status !== row.status || !search.areaLabel
      || !search.apartmentType || !search.maxRentMinorUnits) return clarify;
  const body = "Your home search is for a " + summary(search);
  // After “Edit search” a reply that shows the search counts as Neo’s question, and leaving closes that question.
  if (!(leaving && row.step === "details")) focus.shows = [homeMark(row)];
  if (purpose === "resume_home") {
    const expiry = Date.parse(now) + 24 * 60 * 60000;
    focus.next = recordFocus(scope, reference, new Date(search.expiresAt ? Math.min(expiry, Date.parse(search.expiresAt)) : expiry).toISOString());
    if (target?.check) return { body: await browse(db, search, now) };
    return target ? { body } : { body, choices: propertyActivityChoices(row) };
  }
  focus.next = focus.current;
  if (leaving) return { body: `Okay, we can come back to it later. Your search is still saved: ${homeNamed(search)}.`
    + (row.status === "active" && !await propertyAlertsPaused(db, userId, now) ? " Alerts are still on. Send “Pause apartment alerts” to stop them." : "")
    + (row.step === "results" || row.step === "watching" ? " Ask “Any updates on the apartment?” to check again." : "") };
  if (row.status !== "draft" || row.step !== "results") return { body: body + " Nothing changed." };
  if (!available || await propertyAlertsPaused(db, userId, now))
    return { body: body + " WhatsApp alerts are unavailable right now. Nothing changed." };
  return { body: body + " Choose Notify me to review alerts. Alerts are still off.",
    choices: buttons(search, "results").filter(b => b.title === "Notify me") };
}

function homeNamed(search: Partial<HomesSearchSubscription>) {
  return `${search.apartmentType} in ${search.areaLabel}, up to ${formatNaira(search.maxRentMinorUnits!)} a year`
    + (search.preferences ? `, preferably ${search.preferences}` : "");
}

function summary(search: Partial<HomesSearchSubscription>) {
  return homeNamed(search) + ". Extra fees aren’t included.";
}

async function hasPublishedRentals(db: AppDatabase, tenantId: string, now: string) {
  return !!await db.queryOne(`SELECT 1 FROM homes_listings WHERE tenant_id=$1 AND status='published'
    AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at>$2) LIMIT 1`, [tenantId, now]);
}

function publicRentalArea(value: string | undefined) {
  const label = publicHomesAreaLabel(value);
  if (label && label.length <= 80 && !/\b(?:no\.?|number)\s*\d/i.test(label) && label.split(",").every(part => /^[\p{L}][\p{L} ’'.-]*(?: \d{1,2})?$/u.test(part.trim()))) return label;
}

async function previewAreas(db: AppDatabase, saved: HomesSearchSubscription, place: string, now: string) {
  const criteria = { ...saved, areaLabel: undefined, referenceLatitude: undefined, referenceLongitude: undefined };
  const ids = await findHomesRequestedListings(db, { tenantId: saved.tenantId, criteria, now, limit: 101, sort: "rent_asc" });
  const rows = ids.length ? await db.query<{ area_label: string }>(`SELECT area_label FROM homes_listings
    WHERE tenant_id=$1 AND id=ANY($2) AND status='published' AND published_at IS NOT NULL
    AND (expires_at IS NULL OR expires_at>$3) ORDER BY area_label`, [saved.tenantId, ids.slice(0, 100), now]) : [];
  const areas = new Set<string>();
  for (const row of rows) {
    const label = publicRentalArea(row.area_label);
    if (label && label.split(",").some(part => part.trim().toLowerCase() === place.toLowerCase())) areas.add(label);
    if (areas.size === 5) break;
  }
  const status = areas.size ? "Matching rental areas: " + [...areas].join(" • ") + "."
    : ids.length || await hasPublishedRentals(db, saved.tenantId, now)
      ? "I couldn’t verify a matching area in " + place + "." : "There are no published rentals in this catalogue yet.";
  return status + (ids.length > 100 ? " I checked the 100 lowest rents matching your criteria." : "")
    + " I kept your search for a " + summary(saved) + (saved.status === "draft" ? " No alerts are active." : "");
}

async function browse(db: AppDatabase, search: Partial<HomesSearchSubscription> & { tenantId: string }, now: string) {
  const ids = await findHomesRequestedListings(db, { tenantId: search.tenantId, criteria: search, now, limit: 3, sort: "rent_asc" });
  if (!ids.length && !await hasPublishedRentals(db, search.tenantId, now)) return "There are no published rentals in this catalogue yet. You asked for a " + summary(search);
  const lines: string[] = [];
  for (const listingId of ids) {
    const listing = await getHomesMobilePublishedListing(db, { tenantId: search.tenantId, listingId });
    if (listing?.rentMinorUnits && listing.rentPeriod && listing.apartmentType && publicRentalArea(listing.areaLabel)) {
      lines.push(`${publicHomesApartmentReference(listingId)} · ${listing.apartmentType}, ${listing.areaLabel} · ${formatNaira(listing.rentMinorUnits)} ${listing.rentPeriod}`);
    }
  }
  return (lines.length ? lines.join("\n") + "\nRent search: " : "I couldn’t verify an available ") + summary(search);
}

// Only a missing grant can be offered for the first time. Never reverse an explicit stop.
async function propertyPermission(tx: AppDatabase, userId: string, phone: string) {
  if (!await syncNotificationInbox(tx, userId, phone)) return false;
  const preferences = await getNotificationPreferences(tx, userId);
  if (preferences.optedOut || preferences.marketingOptedOut) return false;
  return (await getNotificationPermission(tx, userId, "purpose", "apartment_match_alerts"))?.granted;
}

export async function propertyAlertsAllowed(tx: AppDatabase, userId: string, phone: string) {
  return await propertyPermission(tx, userId, phone) === true;
}

// The private router already resolved this sender under the participant lock.
async function verifiedWatchTurn(db: AppDatabase, input: Turn, phone: string) {
  const context = input.context;
  if (!isCanonicalParticipantContext(context) || context.claim.kind !== "verified_entry" || !context.inboundEventId
    || context.domain !== "commerce" || context.tenantId !== input.tenantId || context.routeId !== input.routeId
    || context.phoneNumber !== phone) return false;
  return Boolean(await db.queryOne(
    `SELECT 1 FROM inbox_events e
     WHERE e.id=$1 AND e.privacy_erased_at IS NULL AND e.tenant_id=$2 AND e.domain='commerce' AND e.event_type='whatsapp_message'
       AND e.provider_event_id=$3 || ':' || $4 AND e.payload_json::jsonb->>'eventId'=$4
       AND e.payload_json::jsonb->'channelRoute'->>'routeId'=$3
       AND e.conversation_key=$3 || ':' || (e.payload_json::jsonb->>'fromPhoneNumber')
       AND canonical_participant_phone_key(e.payload_json::jsonb->>'fromPhoneNumber')=$5
       AND e.payload_json::jsonb->>'body'=$6 AND e.payload_json::jsonb->>'messageType'=$7
       AND NOT EXISTS (SELECT 1 FROM neo_notification_permissions p WHERE p.participant_id=$8
         AND p.scope='purpose' AND p.scope_key IN ('task_updates','apartment_match_alerts')
         AND p.stopped_receipt_order > e.receipt_order)`,
    [context.inboundEventId, input.tenantId, input.routeId, input.eventId, phone,
      input.choiceId ?? input.text, input.choiceId ? "interactive" : "text", input.userId]));
}

const allowButton = (token: string) => ({ title: "Allow alerts", id: "pw:allow:" + hash(token).slice(0, 32) });

// Called inside the verified private inbound transaction. The sender cannot supply a catalogue or actor.
export async function propertyWatch(db: AppDatabase, input: Turn): Promise<Reply | undefined> {
  const shown = { saved: false };
  const reply = await propertyReply(db, input, shown);
  if (!reply || !input.focus || !input.homesBrowseTenantId) return reply;
  const questions = (await db.query<{ id: string; action_type: string; displayed_summary: string }>(
    `SELECT id, action_type, displayed_summary FROM platform_pending_confirmations
     WHERE tenant_id=$1 AND domain='homes' AND actor_id=$2 AND session_id=$3 AND status='awaiting_confirmation'`,
    [input.homesBrowseTenantId, input.userId, propertyWatchIdentity(input, input.userId)])).filter(q => reply.body.includes(q.displayed_summary));
  // A preview of another home or area shows its question, not the saved search. An out-of-date reply shows neither.
  const person = shown.saved && reply !== stale && reply !== notStopped && !questions.some(q => ["replace_search", "change_search"].includes(q.action_type)) && await notificationParticipant(db, input.userId);
  const row = person ? await current(db, { ...input, phone: person.phone }) : undefined;
  input.focus.shows = [...(row && !row.ambiguous ? [homeMark(row)] : []), ...questions.map(q => questionMark(q.id))];
  return reply;
}

type Row = Awaited<ReturnType<typeof current>>;
type HomeQuestion = { area?: string; other?: HomeDetails; note?: string; first?: string };
/** The question for the details of a home. What was given waits with it for a day, and no search is saved or changed. */
async function askHome(db: AppDatabase, input: Turn, row: Row | undefined, given: HomeDetails, { area, other, note = "", first }: HomeQuestion = {}): Promise<Reply> {
  const list = (home: HomeDetails) => [home.apartmentType, home.areaLabel, home.maxRentMinorUnits && "up to " + formatNaira(home.maxRentMinorUnits) + " a year", home.preferences && "preferably " + home.preferences].filter(Boolean).join(", ");
  const kind = kindScope(input, input.userId), missing = missingDetails(given), confirms = !!area || !!other || !missing.length;
  const question = other ? "Should I look for this: " + list(other) + "?" : area ? "Is “" + area + "” the area?" : missing.length ? "What " + listed.format(missing) + " should I check?" : note ? "Should I search without that?" : "Should I search for this?";
  const body = first ?? (list(given) ? "So far I have: " + list(given) + ". " : "") + note + question;
  const pending = await createDomainConfirmation(db, prompts, { ...kind, payload: { version: 1, given, ...(area ? { area } : {}), ...(other ? { other } : {}) }, displayedSummary: body,
    expiresAt: new Date(Date.parse(input.now) + 24 * 60 * 60_000).toISOString(), now: input.now, idempotencyKey: kind.sessionId + ":" + input.eventId });
  return { body: body + (row?.complete ? " Your " + row.area + " search is unchanged." : ""), choices: confirms ? [yesButton(pending.token)] : undefined };
}

const savedScope = (input: Turn, search: { id: string }) => ({ tenantId: input.homesBrowseTenantId!, actorId: input.userId, subjectId: search.id, sessionId: propertyWatchIdentity(input, input.userId), now: input.now });
const inMinutes = (now: string, minutes: number) => new Date(Date.parse(now) + minutes * 60_000).toISOString();
async function offerHomeChange(db: AppDatabase, input: Turn, search: HomesSearchSubscription, change: SearchEdit, leftOut = ""): Promise<Reply> {
  const body = await browse(db, { ...search, ...change, maxRentPeriod: "annual" }, input.now)
    + leftOut + " Change your search from " + search.areaLabel + " to this one? Reply “Confirm change” or “Keep old search”. Nothing has changed yet.";
  const pending = await createDomainConfirmation(db, searchChange, { ...savedScope(input, search), actionType: "change_search", subjectType: "homes_search",
    payload: { version: search.version, edit: change }, displayedSummary: body, expiresAt: inMinutes(input.now, 15),
    idempotencyKey: "property-edit:" + search.id + ":" + input.eventId });
  return { body, choices: editButtons(pending.token) };
}
/** A “keep” answer ends every change that waits for the saved search, so a later change does not bring one back. */
async function dropChanges(db: AppDatabase, scope: ReturnType<typeof savedScope>) {
  const rent = { ...scope, actionType: "change_rent" as const }, search = { ...scope, actionType: "change_search" as const };
  const [rents, searches] = [await findOpenDomainConfirmation(db, rentChange, rent), await findOpenDomainConfirmation(db, searchChange, search)];
  if (rents) await cancelDomainConfirmation(db, rentChange, { ...rent, token: rents.token });
  if (searches) await cancelDomainConfirmation(db, searchChange, { ...search, token: searches.token });
}
function rememberHome(input: Turn, search: HomesSearchSubscription) {
  if (!input.focus) return;
  const expiry = Date.parse(input.now) + 24 * 60 * 60_000;
  input.focus.next = recordFocus({ actorUserId: input.userId, chatSessionId: input.focus.sessionId, tenantId: input.homesBrowseTenantId!, routeId: input.routeId },
    { kind: "home", id: search.id, version: search.version },
    new Date(search.expiresAt ? Math.min(expiry, Date.parse(search.expiresAt)) : expiry).toISOString());
}

/** Every search action is staged and confirmed for the version the person saw. */
async function applySearchAction(db: AppDatabase, input: Turn, search: { id: string; version: number; participantId: string }, action: HomesSearchAction) {
  const scope = { tenantId: input.homesBrowseTenantId!, conversationIdentity: propertyWatchIdentity(input, input.userId), actorId: input.userId, sourceEventId: input.eventId,
    traceId: input.eventId, now: input.now, participantId: search.participantId, subscriptionId: search.id, action };
  const review = await stageHomesSearchAction(db, { ...scope, expectedVersion: search.version, expiresAt: inMinutes(input.now, 15) });
  return confirmHomesSearchAction(db, { ...scope, token: review.token, confirmationEventId: input.eventId });
}
const stoppedLooking = "I stopped looking for that apartment. You won’t get more alerts for this watch.";
const alertsPaused = (search: HomesSearchSubscription) => "Property alerts are paused. Your search is still saved. " + summary(search);

/**
 * The homes Neo has open: the saved search, and the other home, which is one Neo is still asking about or one that may replace the saved search.
 * When both of those wait, the other home is the one Neo is asking about, unless `item` or the question that was answered (`seen`) is about the replacement.
 */
async function homesOpen(db: AppDatabase, input: Turn & { phone: string }, item = "", seen?: ShownHomes) {
  const { userId, now } = input, tenantId = input.homesBrowseTenantId!;
  const row = await current(db, input);
  const search = row && !row.ambiguous ? await getHomesSearchOwned(db, { tenantId, actorId: userId, participantId: row.participant_id, subscriptionId: row.id, conversationIdentity: propertyWatchIdentity(input, userId) }) : undefined;
  const live = <T extends { version: number }, Q extends { confirmation: PlatformConfirmation<"homes", string, T> }>(question: Q | undefined) =>
    question && question.confirmation.expiresAt > now && question.confirmation.payload.version === search?.version ? question : undefined;
  const prompt = await openPrompt(db, input, userId);
  const replaceScope = search && { ...savedScope(input, search), actionType: "replace_search" as const };
  const offer = replaceScope && live(await findOpenDomainConfirmation(db, prompts, replaceScope));
  const replacement = offer && !await refusedSince(db, input, offer.confirmation.createdAt) ? offer : undefined;
  const replaces = !!replacement && (!prompt || item === "replacement_home" || replacement.confirmation.id === seen?.other), other = replaces ? replacement : prompt;
  const dropOther = async () => { if (other) await cancelDomainConfirmation(db, prompts, { ...(replaces ? replaceScope! : { ...kindScope(input, userId), now }), token: other.token }); };
  /** The open question about the other home, shown again. */
  const askAgain = ({ confirmation: { id, payload, displayedSummary }, token } = other!): Reply => ({ body: displayedSummary, choices: replaces ? replaceButtons(token)
    : payload.version === 0 ? buttons({ id, version: 0 }, "kind") : payload.area || payload.other || !missingDetails(payload.given ?? {}).length ? [yesButton(token)] : undefined });
  return { row, search, live, prompt, other, replacement, replaces, dropOther, askAgain };
}
const savedItems = ["saved_home", "search_change", "rent_change", "home_alerts"], otherItems = ["new_home", "replacement_home"];
const severalSearches = { body: "You have more than one apartment search. I can’t select one here. Nothing changed. Say “Show me everything I’m tracking” to review them." };
/**
 * New details for a home Neo has open, as the planner understood them, or the answer to “Which home do you mean?” (`chosen`).
 * It finds the home, adds what is new, shows the result and asks. Nothing is saved or changed here. Undefined when no home is open.
 * There is the saved search and there is the other home: one Neo is still asking about, or one that may replace the saved search.
 */
async function changeHome(db: AppDatabase, input: Turn & { phone: string }, chosen: boolean, shown: { saved: boolean }): Promise<Reply | undefined> {
  const text = input.text?.trim() ?? "", { userId, now } = input, tenantId = input.homesBrowseTenantId!;
  const open = <T extends { confirmation: { expiresAt: string } }>(question: T | undefined) => question && question.confirmation.expiresAt > now ? question : undefined;
  const which = open(await findOpenDomainConfirmation(db, whichHome, whichScope(input, userId)));
  const answer = chosen && which ? whichButtons(which.token).find(c => input.choiceId ? c.id === input.choiceId : text.toLowerCase().startsWith(c.title.toLowerCase())) : undefined;
  if (chosen && !answer) return stale;
  const item = answer ? (answer.title === "The new one" ? "new_home" : "saved_home") : input.homeChange?.item ?? "";
  const { row, search: owned, live, prompt, other, replaces, dropOther, askAgain } = await homesOpen(db, input, item, answer && which?.confirmation.payload.about);
  if (row?.ambiguous) return severalSearches;
  const search = row?.complete ? owned : undefined, scope = search && savedScope(input, search);
  // The open home they mean gets the new details, also when the planner calls it a start. Without one they start another home.
  const aboutSaved = savedItems.includes(item), wantsToRent = input.homeChange?.starts, starts = wantsToRent && !(aboutSaved ? search : otherItems.includes(item) && other), aboutOther = starts || otherItems.includes(item);

  const { wanted: saidNow, note } = checkedChange(input.homeChange ?? {});
  // A change that waited for “Which home do you mean?” is not for a home they start now.
  const { about, ...waits } = which && !starts && (answer || await justAsked(db, input, questionMark(which.confirmation.id))) ? which.confirmation.payload : {};
  const wanted = merged(waits, saidNow);
  if (search && other && !aboutSaved && !aboutOther && !(prompt && await justAsked(db, input, questionMark(prompt.confirmation.id)))) {
    const { given, other: offered } = other.confirmation.payload, place = offered?.areaLabel ?? given?.areaLabel;
    const body = note + "Which home do you mean: the new one" + (place ? " in " + place : "") + ", or your saved search in " + search.areaLabel + "? Nothing changed.";
    const pending = await createDomainConfirmation(db, whichHome, { ...whichScope(input, userId), payload: { ...wanted, about: { search: { id: search.id, version: search.version }, other: other.confirmation.id } }, displayedSummary: body, expiresAt: inMinutes(now, 15), now,
      idempotencyKey: "property-which:" + propertyWatchIdentity(input, userId) + ":" + input.eventId });
    return { body, choices: whichButtons(pending.token) };
  }
  if (which) await cancelDomainConfirmation(db, whichHome, { ...whichScope(input, userId), token: which.token, now });
  if (answer && (aboutOther ? !other || other.confirmation.id !== about?.other : !search || search.id !== about?.search?.id || search.version !== about.search.version)) return stale;

  if (other && !(search && aboutSaved)) {
    const { given: before = {}, area, other: offered } = other.confirmation.payload, question = other.confirmation, asksKind = !replaces && question.payload.version === 0;
    // “To rent please, my lease is ending” answers whether they want to rent, buy or book a short stay.
    if (wantsToRent && asksKind && !Object.keys(wanted).length) return askHome(db, input, row, before, { note });
    // A complete home is only offered, so a correction changes the offer and a no keeps the details given before.
    const offering = offered ?? (missingDetails(before).length ? undefined : before);
    // Another home takes nothing from this one and is only offered, so a no keeps this one.
    const second = starts && !asksKind && !!(area || homeLimits(offering ?? before)), from = second ? {} : offering ?? before;
    const said = newDetails(from, wanted), home = merged(from, said);
    // The offer is the first home too, unless it is another one or changes what was given before.
    const sameHome = offering && !Object.keys(newDetails(offering, { ...before, unconfirmed: undefined })).length;
    const kept = second && offering ? { ...(sameHome ? offering : before), unconfirmed: true as const } : before;
    // From here this home has one question, like any other home that is not saved.
    if (replaces) await dropOther();
    if (Object.keys(said).length) return second || offering || !missingDetails(home).length ? askHome(db, input, row, kept, { area, other: home, note })
      : askHome(db, input, row, { ...home, unconfirmed: true }, { area: said.areaLabel ? undefined : area, note });
    if (replaces) return askHome(db, input, row, before, { note });
    const again = askAgain();
    return { ...again, body: (note && question.displayedSummary.includes(note) ? "" : note || "I couldn’t tell what to add from that. ") + again.body };
  }
  // A new home. What the planner understood is shown, and nothing is saved before a yes. A saved search stays as it is.
  if (starts) {
    const home = newDetails({}, wanted), complete = !missingDetails(home).length;
    return askHome(db, input, row, complete ? {} : { ...home, ...(Object.keys(home).length ? { unconfirmed: true as const } : {}) }, { note, ...(complete ? { other: home } : {}) });
  }
  if (!search || !scope) return;
  if (await otherHomeSearch(db, userId, now)) return { body: "Which home search do you mean? Nothing changed." };
  shown.saved = true;
  rememberHome(input, search);
  // “Three bedrooms”, then “and raise it to 1.5m”: the second adds to the change that still waits for an answer.
  const searches = live(await findOpenDomainConfirmation(db, searchChange, { ...scope, actionType: "change_search" })), rents = live(await findOpenDomainConfirmation(db, rentChange, { ...scope, actionType: "change_rent" }));
  const waiting = [searches && { at: searches.confirmation.createdAt, edit: searches.confirmation.payload.edit }, rents && { at: rents.confirmation.createdAt, edit: { maxRentMinorUnits: rents.confirmation.payload.amount } }]
    .filter(change => change !== undefined).sort((a, b) => a.at.localeCompare(b.at)).reduce<HomeDetails>((home, { edit }) => ({ ...home, ...edit }), {});
  const edit = merged(waiting, newDetails({ ...search, ...waiting }, wanted)), saved = summary(search);
  if (Object.keys(newDetails(search, edit)).length) return offerHomeChange(db, input, search, { areaLabel: search.areaLabel!, ...edit }, note && " " + note.trim());
  await dropChanges(db, scope);
  return { body: note + (Object.keys(wanted).length ? "Your search has that already. Nothing changed. It is for a " + saved
    : "What should I change: the area, number of bedrooms or yearly rent limit? Nothing has changed yet. Your search is for a " + saved) };
}

/**
 * The person no longer wants Neo to look for a home, in their own words, or answers Neo's question about that. Only the answer stops anything.
 * With a saved search and another home open, and no sign which is meant, one question covers both: “I’ve found a place” may mean either or all.
 */
async function stopLookingFor(db: AppDatabase, input: Turn & { phone: string }, answered: Awaited<ReturnType<typeof stopAnswered>>, shown: { saved: boolean }): Promise<Reply> {
  const item = input.homeStop?.item ?? "", { userId, now } = input, scope = stopScope(input, userId);
  const { row, search: saved, other, replacement, replaces, dropOther, askAgain } = await homesOpen(db, input, item, answered?.question.confirmation.payload);
  if (row?.ambiguous) return severalSearches;
  const named = saved && row?.complete ? homeNamed(saved) : undefined;
  if (answered) {
    const { question, answer } = answered, { search: seen, other: seenOther } = question.confirmation.payload;
    const stopsSaved = ["Stop both", "Only my saved one"].includes(answer) || (answer === "Stop looking" && !!seen);
    const stopsOther = ["Stop both", "Only the new one"].includes(answer) || (answer === "Stop looking" && !!seenOther);
    const bound = { ...scope, token: question.token, now };
    if (answer === "Keep looking") {
      await cancelDomainConfirmation(db, stopHome, bound);
      const kept = "Okay, nothing changed." + (seen && named ? " Your search is still saved: " + named + "." : "");
      if (seen && saved) rememberHome(input, saved);
      if (!other || (seenOther && other.confirmation.id !== seenOther)) return { body: kept };
      const again = askAgain();
      return { ...again, body: kept + " " + again.body };
    }
    // The answer is for the homes as they were shown.
    if (((stopsSaved || answer === "Pause alerts") && (!saved || saved.id !== seen?.id || saved.version !== seen.version)) || (stopsOther && other?.confirmation.id !== seenOther)) return notStopped;
    const claimed = await claimDomainConfirmation(db, stopHome, { ...bound, confirmationEventId: input.eventId });
    const after = stopsSaved || answer === "Pause alerts" ? await applySearchAction(db, input, saved!, stopsSaved ? "delete_search" : "pause_search") : undefined;
    // A home that was to replace the search Neo just stopped is now a home of its own.
    if (stopsOther || (stopsSaved && replaces)) await dropOther();
    await completeDomainConfirmation(db, stopHome, { tenantId: scope.tenantId, id: claimed.id, now, result: { version: after?.version ?? 0 } });
    if (answer === "Pause alerts") { shown.saved = true; rememberHome(input, after!); return { body: alertsPaused(after!) }; }
    if (!stopsSaved) return { body: "Okay, I won’t look for that home. It was not saved." + (named ? " Your saved search is unchanged: " + named + "." : "") };
    // A third home that was only offered in place of the saved search ends with it.
    const ended = replacement && !replaces ? " The home I offered in its place is closed too: " + homeLimits(replacement.confirmation.payload.given ?? {}) + "." : "";
    if (stopsOther) return { body: "I stopped looking for both homes. You won’t get more alerts for your saved search." + ended };
    if (!other) return { body: stoppedLooking };
    const next = replaces ? await askHome(db, input, undefined, other.confirmation.payload.given ?? {}) : askAgain();
    return { ...next, body: stoppedLooking + ended + " " + next.body };
  }
  const search = saved && !(other && otherItems.includes(item)) ? { id: saved.id, version: saved.version } : undefined;
  const second = other && !(saved && savedItems.includes(item)) ? other.confirmation : undefined;
  if (!search && !second) return { body: "I couldn’t find a home search to stop on this number. Nothing changed." };
  const offered = second && homeLimits(second.payload.other ?? second.payload.given ?? {}), pause = !second && saved?.status === "active" && !await propertyAlertsPaused(db, userId, now);
  const payload = { ...(search ? { search } : {}), ...(second ? { other: second.id } : {}), ...(pause ? { pause: true as const } : {}) };
  const body = search && second
    ? `Which should I stop looking for: the new home${offered && ` (${offered})`}, your saved search${named ? ` (${named})` : ""}, or both? Stopping the saved search deletes it. Nothing changes until you choose.`
    : `Should I stop looking for ${(search ? named : offered) ? "this home: " + (search ? named : offered) : "a home"}? ${search ? "This deletes your search" + (pause ? " and ends its alerts. “Pause alerts” keeps the search" : "") + "." : "It is not saved yet."} Nothing has changed yet.`;
  const pending = await createDomainConfirmation(db, stopHome, { ...scope, payload, displayedSummary: body, expiresAt: inMinutes(now, 15), now,
    idempotencyKey: "property-stop:" + scope.sessionId + ":" + input.eventId });
  shown.saved = !!search;
  return { body, choices: stopButtons(pending.token, payload) };
}

async function propertyReply(db: AppDatabase, input: Turn, shown: { saved: boolean }): Promise<Reply | undefined> {
  let text = input.text?.trim() ?? "";
  const tenantId = input.homesBrowseTenantId;
  const stopping = stopMonitoring.test(text);
  const following = findOne.test(text);
  if (!tenantId && stopping) return { body: "I can’t check property watches on this number. Nothing was changed." };
  if (!tenantId) return begins(text) || catalogue.test(text) || newRentalIntent(text) ? { body: "I can’t check rentals on this number yet. Nothing was saved." } : undefined;
  const person = await notificationParticipant(db, input.userId);
  if (!person) return;
  const chosen = input.choiceId ? input.choiceId.startsWith("pw:which:") : !input.homeChange && whichAnswer.test(text);
  const stopped = input.homeChange || input.homeStop ? undefined : await stopAnswered(db, input, input.userId);
  if (input.choiceId?.startsWith("pw:stop:") && !stopped) return notStopped;
  if (stopped || input.homeStop || (stopLooking.test(text) && !cancel.test(text))) return stopLookingFor(db, { ...input, phone: person.phone }, stopped, shown);
  if (input.homeChange || chosen) return changeHome(db, { ...input, phone: person.phone }, chosen, shown);
  if (!input.choiceId && supply(text) && isHousing(text)) return;
  if (!input.choiceId && refusesSave.test(text)) {
    const waiting = await openPrompt(db, input, input.userId);
    if (waiting) await cancelDomainConfirmation(db, prompts, { ...kindScope(input, input.userId), token: waiting.token, now: input.now });
    return { body: "Nothing was saved. Your searches and alerts are unchanged." };
  }
  if (!input.choiceId && unsupportedRent(text)) {
    const prompt = await openPrompt(db, input, input.userId);
    if (prompt?.confirmation.payload.version === 1 && shorterRent(text, input.now)) return { body: "I can only check yearly rent. " + prompt.confirmation.displayedSummary };
    return { body: "I can only check yearly rent. What yearly rent limit should I use? Nothing was saved." };
  }
  const brief = !input.choiceId && newRentalIntent(text);
  if (brief === "clarify") {
    return { body: "Are you looking for a place to rent, or offering your flat for rent? Nothing was saved or listed." };
  }
  if (brief === "preview") {
    const { criteria } = extractHomesFollowUpDemandCriteria(text, input.now);
    const areaLabel = publicHomesAreaLabel(criteria.areaLabel);
    const amount = criteria.maxRentMinorUnits ?? criteria.unresolvedBudgetMinorUnits;
    if (!areaLabel || !criteria.apartmentType || !amount || criteria.hardRequirements || criteria.maxUpfrontMinorUnits)
      return { body: "Which area, apartment type and yearly rent limit should I check? Nothing was saved." };
    const result = await browse(db, { tenantId, areaLabel, apartmentType: criteria.apartmentType,
      maxRentMinorUnits: amount, maxRentPeriod: "annual", feeTreatment: "rent_only" }, input.now);
    return { body: result + " Nothing was saved." };
  }
  text = rentalText(text);
  const owner = { ...input, phone: person.phone };
  const row = await current(db, owner);
  const declining = !input.choiceId && declineReplacement.test(text);
  const replacing = input.choiceId ? input.choiceId.startsWith("pw:replace:") : declining || replaceAnswer.test(text);
  if (replacing && (!row || row.status !== "draft" || row.ambiguous)) return stale;
  const interest = !input.choiceId && interestIntent(text);
  // While Neo is asking about a home, an answer or a correction belongs to that home and not to the saved search.
  const prompt = interest ? undefined : await openPrompt(db, input, input.userId);
  const asked = !!prompt && !input.choiceId && await justAsked(db, owner, questionMark(prompt.confirmation.id));
  const added = prompt?.confirmation.payload.version === 1 && !input.choiceId ? await detailsAdded(db, owner, text, prompt) : undefined;
  const about = added ? "current" : await quotedSearch(db, { ...owner, text }, row);
  if (interest && about !== "other" && !await rentalContext(db, owner, row)) return;
  const editing = !added && await editsSaved(db, { ...owner, text }, row);
  if (row?.ambiguous) return severalSearches;
  if (about === "elsewhere") return;
  if (about === "other") {
    shown.saved = true;
    return { body: "Which home search do you mean? The message you replied to doesn’t show your current search, so nothing changed. That search is for a " + row!.home
      + ". To change that one, send your request again without replying to a message." };
  }
  if (stopping && !row) return { body: "I couldn’t find an apartment watch on this number. Nothing changed." };
  if (following) {
    const previous = await afterRental(db, owner);
    if (!previous) return;
    if (row?.step !== "results" || !await db.queryOne(
      `SELECT 1 FROM homes_search_events h JOIN homes_search_subscriptions s ON s.id=h.subscription_id
       WHERE h.tenant_id=$1 AND h.subscription_id=$2 AND h.actor_id=$3 AND h.source_event_id=$4
         AND h.event_type='search_criteria_updated' AND h.subscription_version=s.version`,
      [tenantId, row.id, input.userId, previous])) {
      return { body: "Please send the area, apartment type and yearly rent limit together. Nothing changed." };
    }
  }
  if (!input.choiceId && catalogue.test(text)) {
    const listings = await findHomesRequestedListings(db, { tenantId, criteria: {}, now: input.now, limit: 1 });
    const status = listings.length ? "Yes, Neo has published rentals." : "I couldn’t verify a published rental on Neo right now.";
    if (!row) return { body: status };
    const saved = await getHomesSearchOwned(db, { tenantId, actorId: input.userId, participantId: row.participant_id,
      subscriptionId: row.id, conversationIdentity: propertyWatchIdentity(input, input.userId) });
    if (!row.complete) return { body: status };
    return { body: status + "\n" + await browse(db, saved, input.now) };
  }
  const nearby = !interest && row?.step === "results" && await nearbyAnswer(db, owner, row);
  if (nearby) {
    if (nearby.clarify) return { body: "Do you mean an area or city? There are no published rentals here yet." };
    const saved = await getHomesSearchOwned(db, { tenantId, actorId: input.userId, participantId: row.participant_id,
      subscriptionId: row.id, conversationIdentity: propertyWatchIdentity(input, input.userId) });
    if (nearby.catalogue || await db.queryOne(`SELECT 1 FROM homes_listings WHERE tenant_id=$1 AND status='published'
        AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at>$2)
        AND lower($3)=ANY((regexp_split_to_array(lower(area_label), ' *, *'))[2:]) LIMIT 1`, [tenantId, input.now, nearby.area])) {
      return { body: await previewAreas(db, saved, nearby.area, input.now) };
    }
    const preview = await browse(db, { ...saved, areaLabel: nearby.area, referenceLatitude: undefined, referenceLongitude: undefined }, input.now);
    return { body: preview + " Your search is still in " + saved.areaLabel + "."
      + (saved.status === "draft" ? " No alerts are active." : "") };
  }
  const expiresAt = new Date(Date.parse(input.now) + 15 * 60000).toISOString();
  const permission = (!interest || interest === "request") && input.deliveryAvailable && input.registerWatch
    ? await propertyPermission(db, input.userId, person.phone) : false;
  const delivery = permission === true || (permission === undefined && (!row || row.step !== "watching"))
    ? input.registerWatch : undefined;
  const kind = kindScope(input, input.userId);
  const editsNow = await editsDetails(db, { ...owner, text }, row);
  const read = input.choiceId ? undefined : readHomesDetails(text, input.now);
  const { namesHome: _namesHome, plainBeds: _plainBeds, specific: _specific, unsure: _unsure, areaToConfirm: nameRead, several: severalRead, ...details } = read ?? { namesHome: false, plainBeds: false, specific: false };
  const whole = extractHomesFollowUpDemandCriteria(text, input.now).criteria;
  let criteria: Criteria = { ...whole, ...details, areaLabel: whole.areaLabel ?? details.areaLabel }, areaToConfirm = whole.areaLabel ? undefined : nameRead, several = severalRead, other: HomeDetails | undefined;
  if (several === "areas") delete criteria.areaLabel;
  const saidAmount = criteria.maxRentMinorUnits || criteria.unresolvedBudgetMinorUnits;
  if (!input.choiceId && begins(text) && !criteria.areaLabel && !areaToConfirm && !several && !saidAmount && !(asked && prompt?.confirmation.payload.version === 1)) {
    const body = "Are you looking to rent, buy or book a short stay?";
    // “Apartment” alone leaves the number of bedrooms open, so Neo still asks for it.
    const given = criteria.apartmentType && !/^(?:flat|apartment|house|home)$/i.test(criteria.apartmentType) ? { apartmentType: criteria.apartmentType } : undefined;
    const pending = await createDomainConfirmation(db, prompts, { ...kind, payload: { version: 0, ...(given ? { given } : {}) }, displayedSummary: body,
      expiresAt, now: input.now, idempotencyKey: kind.sessionId + ":" + input.eventId });
    return { body, choices: buttons({ id: pending.confirmation.id, version: 0 }, "kind") };
  }
  const askDetails = (given: HomeDetails, question?: HomeQuestion) => askHome(db, input, row, given, question);
  let newSearch = !input.choiceId && !editing && begins(text);
  let given: HomeDetails = {};
  if (prompt) {
    const { version, given: before = {}, area, other: offered } = prompt.confirmation.payload;
    if (version === 0) {
      const choices = buttons({ id: prompt.confirmation.id, version: 0 }, "kind");
      const selection = choices.find(c => input.choiceId ? c.id === input.choiceId : c.title.toLowerCase() === text.toLowerCase());
      if (selection && selection.title !== "Rent") return { body: "I can only check long-term rentals here. Would you like to rent?", choices };
      if (selection) return askDetails(before, before.apartmentType ? {} : { first: "Send the area, number of bedrooms and yearly rent limit together." });
      if (!input.choiceId && answersKind(text, input.now)) newSearch = true;
      if (newSearch) given = before;
    } else if (!newSearch && !editing) {
      if (!input.choiceId && updates.test(text) && !row?.complete) return askDetails(before, { area, other: offered });
      if (added && no.test(text) && !missingDetails(before).length && !area) {
        // The no was to another home, so the one that was waiting keeps its own question.
        if (offered) return askDetails(before);
        await cancelDomainConfirmation(db, prompts, { ...kind, token: prompt.token, now: input.now });
        return { body: "Okay. I didn’t search, and nothing was saved." };
      }
      const change = input.choiceId && input.choiceId === yesButton(prompt.token).id ? confirmedBy(prompt.confirmation.payload) : added;
      if (change) {
        newSearch = true;
        ({ criteria, areaToConfirm, other, several } = change);
        // Loose words may not be what the person wants, so a home with a detail from them is shown before it is saved.
        // Only a yes to the whole home ends that, never another detail.
        given = { ...(change.fresh ? {} : before), ...(change.agreed ? { unconfirmed: undefined } : {}), ...(change.loose && !other ? { unconfirmed: true as const } : {}) };
      }
    } else if (asked) {
      // “I need a duplex” right after the question adds to the same home. A request for another area is another home.
      const place = criteria.areaLabel ?? areaToConfirm, known = before.areaLabel ?? area;
      if (!place || !known || sameArea(place, known)) { given = before; if (!place) areaToConfirm = area; }
    }
  }
  if (newSearch) {
    const label = criteria.areaLabel && publicHomesAreaLabel(areaNamed(criteria.areaLabel.split(/,?\s+preferably\b/i)[0].trim()).place);
    const otherPrice = criteria.maxUpfrontMinorUnits || criteria.maxRentPeriod === "monthly" || criteria.unconfirmedBudgetPeriod === "monthly";
    const have = merged(given, { ...criteria, areaLabel: label, maxRentMinorUnits: otherPrice ? undefined : criteria.maxRentMinorUnits ?? criteria.unresolvedBudgetMinorUnits ?? undefined });
    // A home at a street address is not offered. What was given before stays, and Neo asks its question again.
    const exact = isExactAddress(other?.areaLabel);
    if (exact) other = undefined;
    const note = (exact ? noExactAddress : "") + (criteria.hardRequirements ? "I can’t save must-haves on this number yet. " : "") + (otherPrice || several === "rents" ? "I can only check one yearly rent limit. " : "")
      + (several === "areas" ? "I can only check one area at a time. " : "");
    areaToConfirm = publicHomesAreaLabel(areaToConfirm);
    if (areaToConfirm || other || note || have.unconfirmed || missingDetails(have).length) return askDetails(have, { area: areaToConfirm, other, note });
    if (prompt) await cancelDomainConfirmation(db, prompts, { ...kind, token: prompt.token, now: input.now });
    criteria = { ...have, maxRentPeriod: "annual" };
  }
  if (!row && input.choiceId && !newSearch) return stale;
  if (!replacing && !newSearch && !input.choiceId && !stopping && !following && !interest && !editing && !editsNow
      && (!row || !follows(row.step, text))) return;
  const conversationIdentity = propertyWatchIdentity(input, input.userId);
  const event = { tenantId, conversationIdentity, actorId: input.userId, sourceEventId: input.eventId, traceId: input.eventId, now: input.now };
  const created = row ? undefined : await createOrResumeHomesSearchDraft(db, { ...event, phoneNumber: person.phone, sourceRouteId: input.routeId });
  const scope = { ...event, participantId: row ? row.participant_id : created!.participant.id,
    subscriptionId: row ? row.id : created!.subscription.id };
  let search = await getHomesSearchOwned(db, scope);
  shown.saved = true;
  const rentScope = { tenantId, actorId: input.userId, subjectId: search.id, sessionId: conversationIdentity, now: input.now };
  const applyAction = async (action: "activate_search" | "pause_search" | "resume_search" | "delete_search") => {
    search = await applySearchAction(db, input, search, action);
  };
  // Editing pauses active searches. Only restore monitoring when the reviewed search was already active.
  const applyEdit = async (version: number, edit: Partial<SearchEdit>) => {
    const wasActive = search.status === "active";
    search = await updateHomesSearch(db, { ...scope, expectedVersion: version, ...edit,
      ...(edit.maxRentMinorUnits ? { maxRentPeriod: "annual" as const } : {}) });
    if (wasActive && delivery && permission === true && await verifiedWatchTurn(db, input, person.phone)) {
      await applyAction("resume_search");
      await delivery(db, search);
    }
  };
  // A confirmed change ends an alert question about the old search, and “Edit search”. The next step is the results.
  const backToResults = async (steps: Step[]) => {
    if (search.status !== "draft" || !row || !steps.includes(row.step)) return false;
    const watchScope = { ...rentScope, actionType: "property_watch" as const };
    const review = await findOpenDomainConfirmation(db, prompts, watchScope);
    if (review) await cancelDomainConfirmation(db, prompts, { ...watchScope, token: review.token });
    await db.execute("UPDATE homes_search_subscriptions SET commerce_watch_step='results' WHERE id=$1", [search.id]);
    return true;
  };
  // A typed answer that quotes a message counts only when that message showed this exact question and still holds its text
  // as delivered. The same words in an older question do not count. Otherwise Neo shows the open question again.
  const quoted = await quotedMessage(db, owner);
  const otherQuestion = ({ confirmation }: { confirmation: { id: string; displayedSummary: string } }, choices: Reply["choices"]): Reply | undefined =>
    !quoted || (quoted.marks.includes(questionMark(confirmation.id)) && quoted.body?.includes(confirmation.displayedSummary)) ? undefined
      : { body: "The message you replied to doesn’t show the open question, so nothing changed. This is the question:\n" + confirmation.displayedSummary, choices };
  const resultChoices = () => buttons(search, "results").filter(choice => delivery || choice.title !== "Notify me");
  const remember = () => rememberHome(input, search);
  const offerChange = (change: SearchEdit, leftOut?: string) => offerHomeChange(db, input, search, change, leftOut);
  const waits = <T extends { confirmation: { expiresAt: string; payload: { version: number } } }>(change: T | undefined) =>
    change && change.confirmation.expiresAt > input.now && change.confirmation.payload.version === search.version ? change : undefined;
  const rentWaiting = async () => waits(await findOpenDomainConfirmation(db, rentChange, { ...rentScope, actionType: "change_rent" }));
  const changeWaiting = async () => waits(await findOpenDomainConfirmation(db, searchChange, { ...rentScope, actionType: "change_search" }));
  // Typed “keep” words answer the change that waits, whichever of the two questions it was.
  if (!input.choiceId && /^keep old rent[.!]?$/i.test(text) && !await rentWaiting() && await changeWaiting()) text = "Keep old search";
  else if (!input.choiceId && /^keep old search[.!]?$/i.test(text) && !await changeWaiting() && await rentWaiting()) text = "Keep old rent";
  if (input.choiceId?.startsWith("pw:rent:") || (!input.choiceId && rentAnswer.test(text))) {
    const pending = await rentWaiting();
    remember();
    if (!pending) return stale;
    const other = otherQuestion(pending, rentButtons(pending.token));
    if (other) return other;
    const choice = rentButtons(pending.token).find(c => input.choiceId ? c.id === input.choiceId : text.toLowerCase().startsWith(c.title.toLowerCase()));
    if (!choice) return stale;
    const bound = { ...rentScope, token: pending.token };
    if (choice.title === "Keep old rent") {
      await dropChanges(db, rentScope);
      const back = await backToResults(["details"]);
      return { body: "I kept the original rent limit. " + summary(search), choices: back ? resultChoices() : undefined };
    }
    const claimed = await claimDomainConfirmation(db, rentChange, { ...bound, confirmationEventId: input.eventId });
    const wasActive = search.status === "active";
    await applyEdit(claimed.payload.version, { maxRentMinorUnits: claimed.payload.amount });
    await completeDomainConfirmation(db, rentChange, { tenantId, id: claimed.id, now: input.now, result: { version: search.version } });
    remember();
    const back = await backToResults(["review", "details"]);
    return { body: "I updated your rent limit. " + summary(search) + (search.status === "paused" ? wasActive ? " Alerts are now paused." : " Alerts remain paused." : back ? " No alerts are active."
        : row?.step === "move" ? " When would you like to move in? Send YYYY-MM-DD or choose Flexible." : ""),
      choices: back ? resultChoices() : row?.step === "move" ? buttons(search, "move") : undefined };
  }
  if (input.choiceId?.startsWith("pw:edit:") || (!input.choiceId && editAnswer.test(text))) {
    const pending = await changeWaiting();
    remember();
    if (!pending) return stale;
    const other = otherQuestion(pending, editButtons(pending.token));
    if (other) return other;
    const choice = editButtons(pending.token).find(c => input.choiceId ? c.id === input.choiceId : text.toLowerCase().startsWith(c.title.toLowerCase()));
    if (!choice) return stale;
    const bound = { ...rentScope, token: pending.token };
    if (choice.title === "Keep old search") {
      await dropChanges(db, rentScope);
      const back = await backToResults(["details"]);
      return { body: "I kept your search as it was. " + summary(search), choices: back ? resultChoices() : undefined };
    }
    if (await otherHomeSearch(db, input.userId, input.now)) return { body: "Which home search do you mean? Nothing changed." };
    const claimed = await claimDomainConfirmation(db, searchChange, { ...bound, confirmationEventId: input.eventId });
    const wasActive = search.status === "active";
    await applyEdit(claimed.payload.version, claimed.payload.edit);
    await completeDomainConfirmation(db, searchChange, { tenantId, id: claimed.id, now: input.now, result: { version: search.version } });
    remember();
    await backToResults(["move", "review", "details"]);
    return { body: "I updated your search. " + await browse(db, search, input.now)
      + (search.status === "paused" ? wasActive ? " Alerts are now paused." : " Alerts remain paused."
        : search.status === "active" ? " Your alerts now follow this search." : " No alerts are active."),
      choices: search.status === "draft" ? resultChoices() : undefined };
  }
  if (input.choiceId?.startsWith("pw:activity:") && row) {
    const action = propertyActivityChoices({ ...search, step: row.step }).find(c => c.id === input.choiceId);
    if (!action || !search.areaLabel || !search.apartmentType || !search.maxRentMinorUnits
        || await otherHomeSearch(db, input.userId, input.now)) return stale;
    if (action.title === "Check now") return { body: await browse(db, search, input.now) };
    text = action.title === "Pause alerts" ? "Pause my property alerts" : action.title;
  } else if (input.choiceId?.startsWith("pw:allow:") && row?.step === "review") {
    text = "Allow alerts";
  } else if (input.choiceId && row && !replacing && !newSearch) {
    const action = buttons(search, row.step).find(c => c.id === input.choiceId);
    if (!action) return stale;
    text = action.title;
  }
  const step = async (value: Step, body: string): Promise<Reply> => {
    await db.execute("UPDATE homes_search_subscriptions SET commerce_watch_step=$2 WHERE id=$1", [search.id, value]);
    if (value === "results") remember();
    const choices = buttons(search, value);
    if (value === "results" && !delivery) {
      return { body: body + " WhatsApp alerts aren’t available here yet. I saved your search as a draft. Ask “Any updates on the apartment?” to check again.",
        choices: choices.filter(choice => choice.title !== "Notify me") };
    }
    return { body, choices };
  };
  const replaceScope = { ...rentScope, actionType: "replace_search" as const };
  if (search.status === "draft" && (interest === "request" || /^notify me[.!]?$/i.test(text))) {
    const preview = await findOpenDomainConfirmation(db, prompts, replaceScope);
    if (preview && preview.confirmation.expiresAt > input.now && preview.confirmation.payload.version === search.version)
      return { body: "Which home search do you mean? Your saved search is still in " + search.areaLabel + ". No alerts changed." };
  }
  // Bind the reply to the displayed draft and exact request without storing another copy of the message.
  const replaceKey = (eventId: string, body: string) =>
    "replace:" + hash(search.id, String(search.version), search.updatedAt, row?.step ?? "", eventId, rentalText(body));
  let replacement;
  let c = criteria;
  if (replacing) {
    const pending = await findOpenDomainConfirmation(db, prompts, replaceScope);
    const other = pending && pending.confirmation.expiresAt > input.now && pending.confirmation.payload.version === search.version
      && otherQuestion(pending, replaceButtons(pending.token));
    if (other) return other;
    if (declining) {
      if (!pending || !await verifiedWatchTurn(db, input, person.phone)) return stale;
      await cancelDomainConfirmation(db, prompts, { ...replaceScope, token: pending.token });
      return { body: "I kept your original search. Alerts are unchanged." };
    }
    // Only a button or a reply to the exact preview can resume after another topic. Other typed answers stay immediate,
    // apart from answers Neo refused because they quoted an older message, and answers right after Neo showed the preview again.
    const history = await previousTurns(db, owner, 16);
    const prior = history.find(turn => turn.body && (turn.message_type === "text" || /^pw:[0-9a-f]{32}$/.test(turn.body))
      && pending?.confirmation.idempotencyKey === replaceKey(turn.event_id, turn.body));
    if (!prior?.body) return stale;
    if (!input.choiceId && !quoted && !(pending && await justAsked(db, input, questionMark(pending.confirmation.id))) && history.slice(0, history.indexOf(prior)).some(turn => !replaceAnswer.test(turn.body?.trim() ?? ""))) return stale;
    // A tap or a quote identifies the exact preview, regardless of the intervening topic.
    // Never resume across a refusal or a turn whose ownership cannot be verified.
    if (history.slice(0, history.indexOf(prior)).some(turn => !turn.body || refusesSave.test(turn.body))) return stale;
    if (!pending || pending.confirmation.expiresAt <= input.now || pending.confirmation.payload.version !== search.version
        || await otherHomeSearch(db, input.userId, input.now) || !await verifiedWatchTurn(db, input, person.phone)) return stale;
    const choice = replaceButtons(pending.token).find(b => input.choiceId ? b.id === input.choiceId : text.toLowerCase().startsWith(b.title.toLowerCase()));
    if (!choice) return stale;
    if (choice.title === "Keep search") {
      await cancelDomainConfirmation(db, prompts, { ...replaceScope, token: pending.token });
      return { body: "I kept your " + search.areaLabel + " search. Alerts are unchanged." };
    }
    replacement = pending;
    c = { ...(pending.confirmation.payload.given ?? extractHomesFollowUpDemandCriteria(rentalText(prior.body), pending.confirmation.createdAt).criteria), maxRentPeriod: "annual" };
  }
  if (interest) {
    if (!search.areaLabel || !search.apartmentType || !search.maxRentMinorUnits)
      return { body: "Your search is incomplete. Please send the area, apartment type and yearly rent limit." };
    if (interest === "check" || interest === "confusion") {
      remember();
      const correction = interest === "confusion" ? "Sorry, I misunderstood. I checked your apartment search. " : "";
      return { body: correction + await browse(db, search, input.now) };
    }
    if (search.status === "paused") return { body: "Your apartment watch is paused. " + summary(search) };
    if (search.status === "active") {
      const preferences = await getNotificationPreferences(db, input.userId);
      const alerts = await getNotificationPermission(db, input.userId, "purpose", "apartment_match_alerts");
      if (preferences.optedOut || preferences.marketingOptedOut || !alerts?.granted || !search.notificationConsent)
        return { body: "Your search is saved for a " + summary(search) + " Apartment alerts are off." };
      if ([preferences.pausedUntil, alerts.pausedUntil].some(until => until && Date.parse(until) > Date.parse(input.now)))
        return { body: "Your search is saved for a " + summary(search) + " Apartment alerts are paused." };
      if (interest === "status") return { body: "Your apartment watch is active. " + summary(search) };
      const status = delivery && permission === true
        ? "I can message you about matches while this WhatsApp chat window is open."
        : "WhatsApp alerts are unavailable right now.";
      return { body: "Your search is active for a " + summary(search) + " " + status };
    }
    const draft = "I saved a draft for a " + summary(search) + " Alerts are off.";
    if (interest === "status") return { body: draft };
    if (!delivery) return {
      body: draft + " WhatsApp alerts are unavailable right now. Ask “Any updates on the apartment?” to check manually.",
      choices: row?.step === "results" ? buttons(search, "results").filter(b => b.title !== "Notify me") : undefined,
    };
    return step("move", draft + " When would you like to move in? Choose Flexible or send YYYY-MM-DD. I’ll ask you to confirm before alerts start.");
  }
  if (cancel.test(text) || /^cancel watch$/i.test(text)) {
    await applyAction("delete_search");
    return { body: stoppedLooking };
  }
  if (stopping || pause.test(text)) {
    if (search.status === "draft") {
      const review = { ...rentScope, actionType: "property_watch" as const };
      const pending = await findOpenDomainConfirmation(db, prompts, review);
      if (pending) await cancelDomainConfirmation(db, prompts, { ...review, token: pending.token });
      if (row?.step === "review" || row?.step === "move")
        await db.execute("UPDATE homes_search_subscriptions SET commerce_watch_step='results' WHERE id=$1", [search.id]);
      return { body: "Your search is saved. No property alerts are active." };
    }
    if (search.status === "active") await applyAction("pause_search");
    return { body: alertsPaused(search) };
  }
  if (editing && !homeBudget(text)) {
    const edit = areaEdit(text, input.now, search)!;
    const unchanged = " Nothing changed. Your search is for a " + summary(search);
    const read = "unclear" in edit ? edit.request && areaEdit(edit.request, input.now, search) : edit;
    const found = read && !("unclear" in read) ? read : undefined;
    const area = publicHomesAreaLabel(found?.criteria.areaLabel);
    if (!found || !area) return { body: "Which area should I use? Send it like this: “Change the area to Wuse”." + unchanged };
    const { apartmentType, preferences, hardRequirements, maxUpfrontMinorUnits, maxRentPeriod, unconfirmedBudgetPeriod } = found.criteria;
    const amount = found.criteria.maxRentMinorUnits ?? found.criteria.unresolvedBudgetMinorUnits ?? undefined;
    if (hardRequirements) return { body: "I can’t save must-haves on this number yet. Please send the area on its own." + unchanged };
    if (maxUpfrontMinorUnits || maxRentPeriod === "monthly" || unconfirmedBudgetPeriod === "monthly" || (found.budgetQuestion && !amount))
      return { body: "I can only check one yearly rent limit. Please send the area on its own." + unchanged };
    if (await otherHomeSearch(db, input.userId, input.now)) return { body: "Which home search do you mean? Nothing changed." };
    remember();
    const change: SearchEdit = { areaLabel: area, ...(apartmentType ? { apartmentType } : {}), ...(amount ? { maxRentMinorUnits: amount } : {}), ...(preferences ? { preferences } : {}) };
    const left = [...(found.unread ?? []).map(part => "“" + part.slice(0, 80) + "”"),
      ...(found.criteria.moveInStart || found.criteria.moveInEnd || found.moveDateNeedsClarification ? ["your move-in date"] : []),
      ...("unclear" in edit ? [unusedWords(text, area, edit.request)] : [])].filter(Boolean);
    const leftOut = left.length ? " I did not use " + left.join(" or ") + "." : "";
    if (Object.entries(change).every(([key, value]) => search[key as keyof SearchEdit] === value))
      return { body: "Your search is already set to that: " + summary(search) + leftOut, choices: await backToResults(["details"]) ? resultChoices() : undefined };
    return offerChange(change, leftOut);
  }
  // “Change my budget to ₦200k” is the rent only while the chat is still about the home.
  const amountText = editRent.exec((editing && homeBudget(text)) || text)?.[1];
  if (amountText && search.maxRentMinorUnits) {
    // A reminder menu only competes with an unnamed correction, not an explicit rental budget.
    const competing = /^actually\b/i.test(text) ? await db.queryOne(`SELECT id FROM platform_pending_confirmations WHERE domain='reminder-chat'
      AND tenant_id=$1 AND actor_id=$2 AND subject_id=$3 AND status='awaiting_confirmation' AND expires_at>$4`,
      [input.tenantId, input.userId, input.routeId, input.now]) : await reminderReviewCancel(db, input);
    if (competing) return { body: "Do you mean the apartment rent or your reminder? Nothing changed." };
    const amount = extractHomesFollowUpDemandCriteria("budget " + amountText + " per year", input.now).criteria.maxRentMinorUnits;
    if (!amount) return { body: "Please send a yearly rent limit in naira. Nothing changed." };
    const body = "Change your search from " + formatNaira(search.maxRentMinorUnits) + " a year to "
      + summary({ ...search, maxRentMinorUnits: amount }) + " Reply “Confirm rent” or “Keep old rent”.";
    const pending = await createDomainConfirmation(db, rentChange, { ...rentScope, actionType: "change_rent", subjectType: "homes_search",
      payload: { version: search.version, amount }, displayedSummary: body, expiresAt,
      idempotencyKey: "property-rent:" + search.id + ":" + input.eventId });
    return { body, choices: rentButtons(pending.token) };
  }
  if (search.status !== "draft" && newSearch) {
    const other = { tenantId, areaLabel: criteria.areaLabel, apartmentType: criteria.apartmentType, preferences: criteria.preferences,
      maxRentMinorUnits: criteria.maxRentMinorUnits, maxRentPeriod: "annual" as const, feeTreatment: "rent_only" as const };
    shown.saved = false;
    return { body: await browse(db, other, input.now) + " Your " + search.areaLabel + " search is unchanged. Cancel that watch before saving another." };
  }
  if (search.status === "paused" && (resumeWatch(text))) {
    if (!delivery || permission !== true || !search.notificationConsent || !await verifiedWatchTurn(db, input, person.phone)) return { body: "Alerts are unavailable. Your search remains paused." };
    await applyAction("resume_search");
    await delivery(db, search);
    return { body: "Property alerts resumed for " + summary(search) };
  }
  if (search.status === "paused") {
    return { body: "Property alerts are paused. " + (updates.test(text) ? await browse(db, search, input.now) : summary(search)) };
  }
  if (search.status === "active") {
    if (!delivery || permission !== true || !search.notificationConsent) return { body: "WhatsApp alerts are unavailable. " + await browse(db, search, input.now) };
    return { body: (updates.test(text) ? await browse(db, search, input.now) : "I’m watching for " + summary(search))
      + " Say “Cancel property watch” to stop.", choices: buttons(search, "watching") };
  }
  if (row?.step === "review" && /^(confirm watch|allow alerts)$/i.test(text)) {
    if (!delivery) return { body: "WhatsApp alerts aren’t available here yet. The watch is not active." };
    const pending = await findOpenDomainConfirmation(db, prompts, { ...rentScope, actionType: "property_watch" });
    if (!pending || pending.confirmation.expiresAt <= input.now || pending.confirmation.payload.version !== search.version) return stale;
    const ask = pending.confirmation.payload.askPermission === true;
    const other = otherQuestion(pending, [...(ask ? [allowButton(pending.token)] : []), ...buttons(search, "review").slice(ask ? 1 : 0)]);
    if (other) return other;
    if (ask && !input.choiceId && /^confirm watch$/i.test(text)) {
      return { body: "To turn on apartment alerts and start this watch, choose “Allow alerts”. Nothing has changed yet.\n" + pending.confirmation.displayedSummary,
        choices: [allowButton(pending.token), ...buttons(search, "review").slice(1)] };
    }
    if (ask !== /^allow alerts$/i.test(text) || (!ask && permission !== true)
        || (ask && input.choiceId && allowButton(pending.token).id !== input.choiceId)) return stale;
    if (!await verifiedWatchTurn(db, input, person.phone))
      return { body: "I couldn’t verify this confirmation. Your search is saved and alerts are off." };
    if (ask && permission === undefined) {
      // Insert only, under the verified participant lock. A queued STOP or prior refusal always wins.
      const granted = await db.queryOne(`INSERT INTO neo_notification_permissions (participant_id, scope, scope_key, granted)
        SELECT $1,'purpose','apartment_match_alerts',TRUE
        WHERE NOT EXISTS (SELECT 1 FROM neo_notification_preferences WHERE participant_id=$1
          AND (opted_out OR marketing_opted_out OR opted_out_at >= $2))
        ON CONFLICT DO NOTHING RETURNING participant_id`, [input.userId, pending.confirmation.createdAt]);
      if (!granted) return { body: "WhatsApp alerts aren’t available for this review. Your search is still saved." };
    }
    const claimed = await claimDomainConfirmation(db, prompts, { ...rentScope, token: pending.token, confirmationEventId: input.eventId });
    search = await updateHomesSearch(db, { ...scope, expectedVersion: search.version, notificationPreference: "standard", notificationConsent: true });
    await applyAction("activate_search");
    await delivery(db, search);
    await completeDomainConfirmation(db, prompts, { tenantId, id: claimed.id, now: input.now, result: { version: search.version } });
    // STOP can reach the inbox on another connection while registration holds the participant lock.
    if (!await propertyAlertsAllowed(db, input.userId, person.phone)) {
      await applyAction("pause_search");
      return step("watching", "Your search is saved. Apartment alerts are paused.");
    }
    return step("watching", "I’m watching for " + summary(search) + " Say “Any updates on the apartment?” or “Cancel property watch”.");
  }
  if (row?.step === "move" && /^(flexible|\d{4}-\d{2}-\d{2})$/i.test(text)) {
    if (!delivery) return step("results", "No watch was activated.");
    const flexible = /^flexible$/i.test(text);
    if (!flexible && (text < new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" }).format(new Date(input.now)) || !Number.isFinite(Date.parse(text)) || new Date(text).toISOString().slice(0, 10) !== text))
      return { body: "Send a future move-in date as YYYY-MM-DD or say Flexible." };
    await db.execute("UPDATE homes_search_subscriptions SET flexible_move_in=$2,move_in_start=NULL WHERE id=$1", [search.id, flexible]);
    search = await updateHomesSearch(db, { ...scope, expectedVersion: search.version, moveInStart: flexible ? undefined : text,
      notificationConsent: false });
    const body = "Watch for " + summary(search) + " Move-in: " + (flexible ? "flexible" : text)
      + (permission === undefined
        ? ". Allow apartment alerts on WhatsApp? Reply “Allow alerts” to turn them on and start this watch, or “Cancel watch” to decline. “Cancel property watch” ends only this search. “Stop apartment alerts” turns off all apartment alerts."
        : ". Notify you here on WhatsApp when a match appears? Reply “Confirm watch” or “Cancel watch”.");
    const review = await createDomainConfirmation(db, prompts, { ...rentScope, actionType: "property_watch", subjectType: "homes_search",
      payload: { version: search.version, ...(permission === undefined ? { askPermission: true as const } : {}) }, displayedSummary: body, expiresAt, idempotencyKey: "watch:" + search.id + ":" + input.eventId });
    const reply = await step("review", body);
    if (permission === undefined) reply.choices![0] = allowButton(review.token);
    return reply;
  }
  if (row?.step === "results" && !newSearch && (updates.test(text) || (!delivery && watch.test(text)))) {
    const result = await browse(db, search, input.now);
    return step("results", result);
  }
  if (row?.step === "results" && watch.test(text) && !newSearch)
    return step("move", "When would you like to move in? Send YYYY-MM-DD or choose Flexible.");
  if (/^nearby areas$/i.test(text)) {
    return { body: "Which nearby area or city should I check? Your " + search.areaLabel + " search stays unchanged."
      + (search.status === "draft" ? " No alerts are active." : "") };
  }
  if (/^(rent|edit search)$/i.test(text)) return step("details", "Send the area, number of bedrooms and yearly rent limit together.");
  const area = publicHomesAreaLabel(c.areaLabel?.split(/,?\s+preferably\b/i)[0].trim());
  const amount = c.maxRentMinorUnits ?? c.unresolvedBudgetMinorUnits;
  const place = details.areaLabel ?? areaToConfirm;
  const exact = editsNow && isExactAddress(place);
  const edited = editsNow && read && !exact ? { areaLabel: place, apartmentType: details.apartmentType && changedHomeType(search.apartmentType, details.apartmentType),
    maxRentMinorUnits: details.maxRentMinorUnits, preferences: details.preferences } : {};
  // After “Edit search” one detail changes only that detail, and only after an answer.
  if (Object.values(edited).some(Boolean) && !(edited.areaLabel && edited.apartmentType && edited.maxRentMinorUnits)) return offerChange({ areaLabel: search.areaLabel!,
    ...Object.fromEntries(Object.entries(edited).filter(([, value]) => value)) });
  if (!area || !c.apartmentType || !amount || c.hardRequirements || c.maxUpfrontMinorUnits || c.maxRentPeriod === "monthly" || c.unconfirmedBudgetPeriod === "monthly") {
    const body = (exact ? noExactAddress : "") + "What area, apartment type and yearly rent limit should I check?";
    return search.maxRentMinorUnits ? { body: body + " Your search is unchanged." } : step("details", body);
  }
  if (row?.step === "results" && !replacement && search.areaLabel === area && search.apartmentType === c.apartmentType
      && search.maxRentMinorUnits === amount && search.maxRentPeriod === "annual" && search.preferences === c.preferences) {
    return step("results", await browse(db, search, input.now));
  }
  if (search.maxRentMinorUnits && !replacement) {
    if (await otherHomeSearch(db, input.userId, input.now)) return { body: "Which home search do you mean? Nothing changed." };
    const preview = await browse(db, { tenantId, areaLabel: area, apartmentType: c.apartmentType, preferences: c.preferences,
      maxRentMinorUnits: amount, maxRentPeriod: "annual", feeTreatment: "rent_only" }, input.now);
    const body = preview + " Replace your " + search.areaLabel + " search with this one? Reply “Replace search” or “Keep search”. Alerts are unchanged.";
    // A different preview supersedes the earlier alert question, even if the user later keeps the draft.
    if (row?.step === "review" || row?.step === "move") {
      const watchScope = { ...rentScope, actionType: "property_watch" as const };
      const review = await findOpenDomainConfirmation(db, prompts, watchScope);
      if (review) await cancelDomainConfirmation(db, prompts, { ...watchScope, token: review.token });
      row.step = "results";
      await db.execute("UPDATE homes_search_subscriptions SET commerce_watch_step='results' WHERE id=$1", [search.id]);
    }
    const pending = await createDomainConfirmation(db, prompts, { ...replaceScope, subjectType: "homes_search",
      payload: { version: search.version, given: { areaLabel: area, apartmentType: c.apartmentType, maxRentMinorUnits: amount, ...(c.preferences ? { preferences: c.preferences } : {}) } },
      displayedSummary: body, expiresAt, idempotencyKey: replaceKey(input.eventId, input.choiceId ?? text) });
    return { body, choices: replaceButtons(pending.token) };
  }
  if (replacement) await claimDomainConfirmation(db, prompts, { ...replaceScope, token: replacement.token, confirmationEventId: input.eventId });
  search = await updateHomesSearch(db, { ...scope, expectedVersion: search.version, apartmentType: c.apartmentType, areaLabel: area,
    preferences: c.preferences ?? "", maxRentMinorUnits: amount, maxRentPeriod: "annual", feeTreatment: "rent_only", notificationConsent: false });
  if (replacement) await completeDomainConfirmation(db, prompts, { tenantId, id: replacement.confirmation.id, now: input.now, result: { version: search.version } });
  const result = await browse(db, search, input.now);
  if (!delivery) return step("results", result);
  return watch.test(text) ? step("move", result + " When would you like to move in? Send YYYY-MM-DD or choose Flexible.")
    : step("results", result + " Should I keep looking? Say “Notify me” to start a watch.");
}
