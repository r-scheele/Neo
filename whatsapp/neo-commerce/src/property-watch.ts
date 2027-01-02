import type { OpenItem } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { recordFocus, type ConversationFocus } from "../../../platform/neo-api/src/shared/conversation-focus";
import { createHash } from "node:crypto";
import { isCanonicalParticipantContext, type CanonicalParticipantContext } from "../../../platform/neo-api/src/shared/identity";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { getNotificationPermission, getNotificationPreferences, notificationParticipant, syncNotificationInbox } from "../../../platform/neo-api/src/shared/notifications/preferences";
import {
  cancelDomainConfirmation, claimDomainConfirmation, completeDomainConfirmation,
  createDomainConfirmation, defineDomainConfirmationRegistration, findOpenDomainConfirmation, type PlatformConfirmation,
} from "../../../platform/neo-api/src/shared/platform/domain-confirmation";
import { areaNamed, changedHomeType, extractHomesFollowUpDemandCriteria, homeKind, sameHomeKind, isHomesDemandIntent, readHomesDetails } from "../../../platform/neo-api/src/homes/homes-language";
import { publicHomesAreaLabel, publicHomesApartmentReference } from "../../../platform/neo-api/src/homes/homes-listings";
import { formatNaira } from "../../../platform/neo-api/src/homes/homes-costs";
import { findHomesRequestedListings } from "../../../platform/neo-api/src/homes/homes-matching";
import { getHomesMobilePublishedListing } from "../../../platform/neo-api/src/homes/mobile-listings/service";
import {
  confirmHomesSearchAction, createOrResumeHomesSearchDraft, getHomesSearchOwned,
  stageHomesSearchAction, updateHomesSearch, type HomesSearchAction, type HomesSearchSubscription,
} from "../../../platform/neo-api/src/homes/homes-searches";

/** `shows` names the search version and the open question in Neo's reply. It is saved with that message, so a quote can be matched to it. */
export type TurnFocus = { sessionId: string; current?: ConversationFocus; next?: ConversationFocus; shows?: string[];
  /** The private workflow that answered this turn. */
  answeredBy?: "property" | "reminder" };
/** `item`: the open item it is about, as named in `openItemsFor`. `rent`: the most for a year, in kobo. `others`: anything else they want in the home. */
/** `starts`: a home that is not open yet. */
export type HomeChange = { starts?: true; item?: string; area?: string; kind?: string; rent?: number; others?: string; save?: "yes" | "no" };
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
  /** The planner could not read this message, so Neo only asks. */
  unread?: boolean;
  /** This message and everything before it about the open home held only plain details. See `allPlain`. */
  plain?: boolean;
};
type Intent = Omit<Turn, "userId" | "eventId" | "now"> & { phone: string; userId?: string; now?: string };
type Reply = { body: string; choices?: { id: string; title: string }[] };
type Step = "kind" | "details" | "results" | "move" | "review" | "watching";
const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const propertyWatchIdentity = (input: Pick<Turn, "tenantId" | "routeId">, userId: string) => "pw:" + hash(input.tenantId, input.routeId, userId);
export const stopMonitoring = /^(?:please,? )?stop monitoring (?:the |my )?(?:apartment|flat)(?:,? please)?[.!]?$/i;
const cancel = /^(?:(?:please,? )?stop looking for (?:the |my |an? )?(?:apartment|flat)(?:,? i(?:['’]ve)? found one)?(?:,? please)?|(?:stop|cancel|delete) (?:my |the )?(?:property|apartment) watch)[.!]?$/i;
const catalogue = /^are there any properties listed on neo(?: yet)?[?.!]*$/i;
const updates = /^(?:any updates on (?:the |my )?apartment|show (?:my )?property watch)[?.!]?$/i;
const pause = /^pause (?:my |the )?(?:property|apartment) alerts[.!]?$/i;
const resume = /^resume (?:my |the )?(?:property|apartment) alerts[.!]?$/i;
const noExactAddress = "I can’t search by exact address. ";
const isExactAddress = (area: string | undefined) => !!area && !publicHomesAreaLabel(area);
/**
 * `unsaved`: they said not to save it. Neo then shows what there is once it knows the whole home, and saves nothing.
 */
type HomeDetails = { areaLabel?: string; apartmentType?: string; maxRentMinorUnits?: number; preferences?: string; unsaved?: true };
/**
 * `property_kind` version 0 asks “rent, buy or short stay?” and version 1 asks for the details of the home. Everything given so far waits in `given`,
 * so nothing is saved until it is complete.
 * `other` is what the home would be if an unclear message is about it. It counts only after a yes. `another`: it is a second home, next to `given`.
 * `plain`: the message that led to this question, when everything said about this home so far was plain. See `allPlain`.
 */
type PromptPayload = { version: number; askPermission?: true; given?: HomeDetails; other?: HomeDetails; another?: true; plain?: string };
const promptCodec = {
  payloadSchemaVersion: "property-prompt-v1" as const,
  validate({ version, given, other }: PromptPayload) {
    if (!Number.isSafeInteger(version) || version < 0 || [given?.areaLabel, other?.areaLabel].some(label => label !== undefined && !publicHomesAreaLabel(label))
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
// A change to the saved search waits for this explicit answer.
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
// While this is open, for a day, no home is saved without a yes: they said not to save one, or Neo could not read what they said about one. It holds no details.
const askFirst = defineDomainConfirmationRegistration<"homes", "ask_before_saving", { version: 1 }>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "property-ask-first-v1",
  codecs: { ask_before_saving: { payloadSchemaVersion: "property-ask-first-v1", validate({ version }) { if (version !== 1) throw new Error("Invalid property note."); } } },
});
const askFirstScope = (input: Intent | Turn, userId: string) => ({ ...kindScope(input, userId), actionType: "ask_before_saving" as const });
const mustAskFirst = async (db: AppDatabase, input: Person) => {
  const open = await findOpenDomainConfirmation(db, askFirst, askFirstScope(input, input.userId));
  return open && open.confirmation.expiresAt > input.now ? open : undefined;
};
async function setAskFirst(db: AppDatabase, input: Person, ask: boolean) {
  const scope = askFirstScope(input, input.userId), open = ask ? undefined : await mustAskFirst(db, input);
  if (ask) await createDomainConfirmation(db, askFirst, { ...scope, payload: { version: 1 }, displayedSummary: "Ask before a home is saved.", expiresAt: inMinutes(input.now, 24 * 60), now: input.now,
    idempotencyKey: "property-ask-first:" + scope.sessionId + ":" + (input.inboundEventId ?? input.context?.inboundEventId ?? input.now) });
  else if (open) await cancelDomainConfirmation(db, askFirst, { ...scope, token: open.token, now: input.now });
}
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
const declineReplacement = /^(?:please )?(?:don['’]?t|do not|never) (?:replace|change|overwrite) (?:my |the |this |that |old |saved |original |home |apartment )*(?:search|draft|it)[.!]?$/i;
const replaceAnswer = /^(replace search|keep search)[.!]?$/i;
const replaceButtons = (token: string) => ["Replace search", "Keep search"].map(title => ({
  title, id: "pw:replace:" + hash(token, title).slice(0, 32),
}));
const resumeWatch = (text: string) => resume.test(text) || /^notify me[.!]?$/i.test(text);
const isHousing = (text: string) => /\b(?:apartment|duplex|bungalow|bedroom)\b/i.test(text)
  || /\b(?:flat|studio)\b/i.test(text) && /\b(?:rent|renting|lease|yearly|annual|per year|(?:flat|studio)\s+(?:to let\s+)?(?:in|around|at)\s+\p{L}+)/iu.test(text);
const kindAnswer = /^(rent|buy|short stay)$/i;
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

type HomeTarget = { id: string; version: number };
type Prompt = NonNullable<Awaited<ReturnType<typeof findOpenDomainConfirmation<"homes", "property_kind", PromptPayload>>>>;
const listed = new Intl.ListFormat("en-GB");
function missingDetails(given: HomeDetails) {
  return [!given.areaLabel && "area", !given.apartmentType && "apartment type", !given.maxRentMinorUnits && "yearly rent limit"].filter(part => typeof part === "string");
}
// “Ok thanks” may only be polite, so it is not a yes.
const yes = /^(?!ok(?:ay)?\b.*\bthank)(?:yes|yeah|yep|correct|sure|ok|okay|that['’]?s right)(?:[\s,]+(?:please|pls|abeg|it is|o|sir|ma|thanks|thank you))*[\s.!]*$/i, no = /^(?:no|nope)(?:,? (?:please|thanks|thank you))?[.!]*$/i;
const agrees = /^(?:yes|yeah|yep|correct|sure|(?:please |pls )?save (?:it|this|that))\b/i;
const yesButton = (token: string) => ({ title: "Yes", id: "pw:" + hash(token, "Yes").slice(0, 32) });
/** Neo's last message here, or the one this message quotes, showed this search or question. */
async function justAsked(db: AppDatabase, input: Pick<Intent, "focus" | "inboundEventId" | "context" | "tenantId" | "choiceId">, mark: string) {
  const quoted = await quotedMessage(db, input);
  if (quoted) return quoted.marks.includes(mark);
  const last = input.focus && await db.queryOne<{ marks: string | null }>(
    "SELECT parsed_intent AS marks FROM message_events WHERE chat_session_id=$1 AND direction='outbound' ORDER BY created_at DESC, id DESC LIMIT 1", [input.focus.sessionId]);
  return !!last?.marks?.split(" ").includes(mark);
}

/** The question about a home in Neo's last message here, or in the one this message quotes, while it still waits for an answer. */
async function homeQuestion(db: AppDatabase, input: Intent, userId: string) {
  const open = await db.query<{ id: string; displayed_summary: string }>(`SELECT id, displayed_summary FROM platform_pending_confirmations WHERE tenant_id=$1 AND domain='homes' AND actor_id=$2
    AND session_id=$3 AND status='awaiting_confirmation' AND expires_at>$4`, [input.homesBrowseTenantId, userId, propertyWatchIdentity(input, userId), input.now ?? new Date().toISOString()]);
  for (const question of open) if (await justAsked(db, input, questionMark(question.id))) return question.displayed_summary;
}
export const homeQuestionAsked = async (db: AppDatabase, input: Intent) => !!input.userId && !!await homeQuestion(db, input, input.userId);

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

const sameArea = (a: string | undefined, b: string | undefined) => a?.toLowerCase() === b?.toLowerCase();
function merged(given: HomeDetails, { areaLabel, apartmentType, maxRentMinorUnits, preferences }: HomeDetails): HomeDetails {
  return { ...given, ...(areaLabel ? { areaLabel } : {}), ...(maxRentMinorUnits ? { maxRentMinorUnits } : {}), ...(preferences ? { preferences } : {}),
    ...(apartmentType ? { apartmentType: given.apartmentType ? changedHomeType(given.apartmentType, apartmentType) : apartmentType } : {}) };
}
/** The usual words of a request for a home. They never decide what a message means. See `isPlainRequest`. */
const requestWords = new Set(("i i'm im am we we're need want would like i'd looking look for find get me us rent to a an the in at around and of max maximum "
  + "budget limit area location type home yes yeah yep correct sure please pls abeg hi hello hey neo like about preferably estate gated naira").split(" "));
/**
 * True when the message holds these details, one amount and the usual words of a request, and nothing else. Anything more may be a question, a
 * price, another period, a second home or a wish not to save, so Neo then shows the home and asks. An unknown word can only lead to that question.
 */
function isPlainRequest(text: string, details: HomeDetails) {
  const words = (value = "") => value.toLowerCase().match(/[\p{L}\d']+|[^\s\p{L}\d'.,;:!()–-]/gu) ?? [];
  const known = new Set(words([details.areaLabel, details.apartmentType].join(" ")));
  const rest = text.toLowerCase().replace(/’/g, "'")
    .replace(/(?:₦|\bngn|\bn(?=\d))\s*\d[\d,.]*\s*(?:k|m|mil|million|thousand)?(?![\p{L}\d])|\b\d[\d,.]*\s*(?:k|m|mil|million|thousand)\b|\b\d[\d,]{4,}\b/u, " ")
    .replace(/(?:\/|\b(?:per|a|each|every)\b)\s*(?:year|yr|annum)\b|\b(?:yearly|annually|annual|p\.?a)\b/, " ")
    .replace(/\b(?:not (?:more than|above|over)|no more than|up to|at most|under|below|within)\b/, " ")
    .replace(/\b(?:(?:my|our) )?((?:(?:max|maximum|rent) )?(?:budget|limit)|area|location|type)(?: is)?\b/g, "$1");
  return words(rest).every(word => requestWords.has(word) || known.has(word) || known.has(word.replace(/s$/, "")));
}
/** A bare yes or no right after Neo asked about a home. “Yes, 900k” says more, so the planner reads it. */
async function promptAnswer(db: AppDatabase, input: Intent, { confirmation: { id, payload } }: Prompt): Promise<"yes" | "no" | undefined> {
  const text = input.text?.trim() ?? "", answer = yes.test(text) ? "yes" : no.test(text) ? "no" : undefined;
  return answer && (payload.other || !missingDetails(payload.given ?? {}).length) && await justAsked(db, input, questionMark(id)) ? answer : undefined;
}
/**
 * The fixed reader, used only to check the planner: what the person typed, when the words hold exactly the details that the planner read.
 * Undefined when they differ. Such a home is shown for a yes before it is saved.
 */
function typedDetails(text: string, { areaLabel, apartmentType, maxRentMinorUnits }: HomeDetails, now: string): HomeDetails | undefined {
  const list = readHomesDetails(text, now);
  if (list ? list.unsure || list.several : !isHomesDemandIntent(text)) return;
  const { criteria } = list ? { criteria: undefined } : extractHomesFollowUpDemandCriteria(text, now);
  const area = list ? list.areaLabel ?? list.areaToConfirm : criteria!.areaLabel && areaNamed(criteria!.areaLabel).place, type = list ? list.apartmentType : criteria!.apartmentType;
  const rent = list ? list.maxRentMinorUnits : criteria!.maxRentMinorUnits ?? criteria!.unresolvedBudgetMinorUnits, preferences = (list ?? criteria!).preferences;
  const same = sameArea(area, areaLabel) && (type && apartmentType ? sameHomeKind(type, apartmentType) : !apartmentType) && (rent ?? undefined) === maxRentMinorUnits;
  return same ? { areaLabel, apartmentType, maxRentMinorUnits, ...(preferences ? { preferences } : {}) } : undefined;
}
/** What the planner understood, checked. `note` says what was left out. `written`: the person's own words hold the same details. `typed`: as a plain request, with nothing else in it and nothing left out. */
function checkedChange({ area, kind, rent, others }: HomeChange, text: string, now: string): { wanted: HomeDetails; written: boolean; typed: boolean; note: string } {
  const clean = (value = "") => value.replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim().replace(/^(?:null|none)$/i, "");
  const wanted: HomeDetails = {}, notes: string[] = [], place = clean(area), home = homeKind(clean(kind));
  if (/ (?:or|and) |[/&;]/i.test(place)) notes.push("I can only check one area at a time. ");
  else if (isExactAddress(place)) notes.push(noExactAddress);
  else if (place.length > 60 || (place && !/\p{L}/u.test(place))) notes.push("I couldn’t use that area name. ");
  else if (place) wanted.areaLabel = place;
  if (home) wanted.apartmentType = home;
  else if (clean(kind)) notes.push("I don’t know that kind of home, so I left it out. ");
  if (rent) wanted.maxRentMinorUnits = rent;
  const read = typedDetails(text, wanted, now), written = !!read;
  if (read?.preferences && !extractHomesFollowUpDemandCriteria(text, now).criteria.hardRequirements) wanted.preferences = read.preferences;
  else if (clean(others)) notes.push("I can only use the area, size and yearly rent here, so I left the rest out. ");
  return { wanted, written, typed: !!read && !notes.length && isPlainRequest(text, read), note: notes.join("") };
}
/** The part of `wanted` that is new for a home with these details. “Apartment” alone leaves the number of bedrooms open. */
function newDetails(known: HomeDetails, wanted: HomeDetails): HomeDetails {
  const type = wanted.apartmentType && changedHomeType(known.apartmentType, wanted.apartmentType);
  const { unsaved: _, ...given } = wanted;
  const details = { ...given, apartmentType: type && !/^(?:flat|apartment|house|home)$/i.test(type) && !sameHomeKind(type, known.apartmentType) ? type : undefined };
  return Object.fromEntries(Object.entries(details).filter(([key, value]) => value && String(value).toLowerCase() !== String(known[key as keyof HomeDetails]).toLowerCase()));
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

export function otherHomeSearch(db: AppDatabase, userId: string, now: string) {
  return db.queryOne(`SELECT 1 FROM homes_search_subscriptions s JOIN homes_participants p
      ON p.id=s.participant_id AND p.tenant_id=s.tenant_id
      WHERE p.user_id=$1 AND s.commerce_watch_step IS NULL AND s.status NOT IN ('expired','deleted')
        AND (s.expires_at IS NULL OR s.expires_at>$2) LIMIT 1`, [userId, now]);
}

/** Commands that change the saved search, its alerts or its next step. Answers to an open question are matched to that question instead. */
const namesSaved = (text: string) => [cancel, stopMonitoring, pause, resume, /^cancel watch[.!]?$/i].some(r => r.test(text));
const changesSaved = (text: string) => namesSaved(text) || resumeWatch(text) || /^(?:edit search|flexible|\d{4}-\d{2}-\d{2})[.!]?$/i.test(text);

/** A marker counts only while the message, as delivered, still talks about the search. A generic failure text does not. */
const showsSaved = (quoted: Quoted | undefined, row: { id: string; version: number }) => !!quoted?.marks.includes(homeMark(row))
  && /\b(?:search|apartment|rent(?:als?)?|alerts?|watch(?:ing)?|move[ -]in)\b/i.test(quoted.body ?? "");

/**
 * What a change is about when it quotes a message. `current`: nothing is quoted, or the message showed this version of the saved search.
 * `other`: an older version, another home or a message Neo cannot identify, so nothing may change. `elsewhere`: another subject.
 */
async function quotedSearch(db: AppDatabase, input: Intent, row: Awaited<ReturnType<typeof current>> | undefined): Promise<"current" | "other" | "elsewhere"> {
  const text = input.text?.trim() ?? "";
  if (input.choiceId || !row || row.ambiguous || row.step === "kind" || !changesSaved(text)) return "current";
  const quoted = await quotedMessage(db, input);
  if (!quoted || showsSaved(quoted, row)) return "current";
  if (namesSaved(text) || quoted.marks.some(mark => /^(?:home|question):/.test(mark))) return "other";
  if (quoted.body === null) return follows(row.step, text) ? "other" : "elsewhere";
  return / in .+, up to ₦[\d,.]+ a year|\b(?:apartment|rentals?|home search|move in)\b/i.test(quoted.body) ? "other" : "elsewhere";
}

/**
 * Details for a home that reply to one of Neo's messages. `older`: that message showed a home or a question that is no longer open, or Neo cannot identify it.
 * `elsewhere`: it was about something else, so the planner, which does not see the quote, may have read the message wrongly. Otherwise undefined.
 */
async function quotesAnother(db: AppDatabase, input: Intent, row: { id: string; version: number } | undefined, ...questions: (string | undefined)[]): Promise<"older" | "elsewhere" | undefined> {
  const quoted = await quotedMessage(db, input);
  if (!quoted || (row && showsSaved(quoted, row)) || questions.some(id => id && quoted.marks.includes(questionMark(id)))) return;
  return quoted.body === null || quoted.marks.some(mark => /^(?:home|question):/.test(mark)) ? "older" : "elsewhere";
}
const wrongQuote = (row: { home: string }) => ({ body: "Which home search do you mean? The message you replied to doesn’t show your current search, so nothing changed. That search is for a " + row.home
  + ". To change that one, send your request again without replying to a message." });

function follows(step: Step, text: string) {
  if (cancel.test(text) || updates.test(text)) return true;
  if (pause.test(text) && step === "review") return true;
  if (step === "results" || step === "watching" || step === "move") {
    if (pause.test(text)) return true;
  }
  if (step !== "kind" && editAnswer.test(text)) return true;
  if (step === "watching") return resumeWatch(text);
  if (step === "kind") return false;
  if (step === "results") return /^(?:notify me|edit search|nearby areas)[.!?]?$/i.test(text);
  if (step === "move") return /^(flexible|\d{4}-\d{2}-\d{2})$/i.test(text);
  return step === "review" && /^(confirm watch|allow alerts|cancel watch|edit search)$/i.test(text);
}

/**
 * Messages that skip the planner: a button, a whole message that is one of Neo's commands, and a bare answer that Neo's open question offered.
 * Every other message about a home is read by the planner first. No rule here looks for words inside a message.
 */
export async function propertyWatchIntent(db: AppDatabase, input: Intent): Promise<boolean> {
  if (input.choiceId) return input.choiceId.startsWith("pw:");
  const text = input.text?.trim() ?? "";
  if ([replaceAnswer, declineReplacement, stopMonitoring, catalogue].some(r => r.test(text))) return true;
  if (!text || !input.homesBrowseTenantId) return false;
  const userId = input.userId ?? (await db.queryOne<{id:string}>("SELECT id FROM users WHERE phone_number=$1 AND identity_state='active'", [input.phone]))?.id;
  if (!userId) return false;
  const owner = { ...input, userId };
  if (await stopAnswered(db, owner, userId)) return true;
  if (whichAnswer.test(text)) {
    const which = await findOpenDomainConfirmation(db, whichHome, whichScope(input, userId));
    return !!which && await justAsked(db, input, questionMark(which.confirmation.id));
  }
  const row = await current(db, owner), prompt = cancel.test(text) ? undefined : await openPrompt(db, input, userId);
  if (prompt && (prompt.confirmation.payload.version === 0 ? kindAnswer.test(text) && await justAsked(db, input, questionMark(prompt.confirmation.id)) : updates.test(text) ? !row?.complete : !!await promptAnswer(db, owner, prompt))) return true;
  if (!row) return false;
  if (await savedAnswer(db, { ...owner, now: input.now ?? new Date().toISOString() }, row)) return true;
  const about = await quotedSearch(db, owner, row);
  return about === "other" || (about === "current" && follows(row.step, text));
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
    const alerts = alertState(row.status, choice);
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
        : missing.length ? "the " + listed.format(missing) : "whether to search for it");
  }
  const replace = asked<PromptPayload>("replace_search");
  if (replace && !await interruptedSince(db, input, latest.find(({ action_type }) => action_type === "replace_search")!.created_at)) add("replacement_home", "another home they asked about, not saved: " + homeLimits(replace.given ?? {}), "whether it replaces the saved search");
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
/** Neo takes no “Replace search” across a message it cannot verify, such as a forwarded one, so the question ends there. */
const interruptedSince = async (db: AppDatabase, input: Intent, since: string) =>
  (await previousTurns(db, input, 16)).some(turn => turn.created_at > since && !turn.body);

/** Neo is waiting for an answer about another home: its details, or whether it replaces the saved search. */
function asksAboutHome(db: AppDatabase, input: Intent, userId: string, now: string) {
  return db.queryOne(`SELECT 1 FROM platform_pending_confirmations WHERE tenant_id=$1 AND domain='homes' AND actor_id=$2 AND session_id=$3
    AND status='awaiting_confirmation' AND action_type IN ('property_kind','replace_search') AND expires_at>$4 LIMIT 1`,
    [input.homesBrowseTenantId, userId, propertyWatchIdentity(input, userId), now]);
}

// A planner hint can display the existing versioned control, never press it or advance a step.
export async function reviewHomeFocus(db: AppDatabase, input: Intent & { userId: string; now: string },
  purpose: "resume_home" | "leave_home" | "request_home_alert", available: boolean, target?: HomeTarget & { check?: boolean; card?: boolean }, item = ""): Promise<Reply> {
  const { focus, homesBrowseTenantId: tenantId, userId, now } = input;
  const leaving = purpose === "leave_home";
  const clarify = { body: leaving ? "Okay, we can come back to it later. Nothing changed." : "Which home search do you mean? Nothing changed." };
  if (!focus || !tenantId || (target && (purpose !== "resume_home" || !target.id || !Number.isSafeInteger(target.version)))) return clarify;
  const row = await current(db, input, target);
  // The home they come back to, or want alerts for, is the one Neo was asking about when they mean that one or when nothing is saved yet.
  const waiting = (!row || otherItems.includes(item)) && !target && !leaving ? await homesOpen(db, input) : undefined;
  if (waiting?.other) {
    focus.shows = [questionMark(waiting.other.confirmation.id)];
    return waiting.askAgain();
  }
  if (!row || row.ambiguous || (!target && await otherHomeSearch(db, userId, now))) return clarify;
  // A home Neo is still asking about may be the one they mean, so the saved one is not named.
  if (purpose !== "resume_home" && await asksAboutHome(db, input, userId, now)) return clarify;
  const scope = { actorUserId: userId, chatSessionId: focus.sessionId, tenantId, routeId: input.routeId };
  const reference = { kind: "home", id: row.id, version: row.version };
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
    if (target) return target.card ? { body, choices: propertyActivityChoices(row) } : { body };
    return { body: `${await browse(db, search, now)} Alerts are ${alertState(row.status, await alertChoice(db, userId, now))}.`, choices: propertyActivityChoices(row) };
  }
  focus.next = focus.current;
  if (leaving) return { body: `Okay, we can come back to it later. Your search is still saved: ${homeNamed(search)}.`
    + (row.status === "active" && !await propertyAlertsPaused(db, userId, now) ? " Alerts are still on. Send “Pause apartment alerts” to stop them." : "")
    + (row.step === "results" || row.step === "watching" ? " Ask “Any updates on the apartment?” to check again." : "") };
  const choice = await alertChoice(db, userId, now);
  if (row.status !== "draft") return { body: body + ` Alerts are ${alertState(row.status, choice)}. Nothing changed.` + (row.status === "paused" && !choice ? " Send “Resume apartment alerts” to turn them on." : "") };
  if (!available || choice) return { body: body + " WhatsApp alerts are unavailable right now. Nothing changed. Ask “Any updates on the apartment?” to check again.",
    choices: row.step === "results" ? buttons(search, "results").filter(b => b.title !== "Notify me") : undefined };
  if (row.step === "move") return { body: body + " When would you like to move in? Choose Flexible or send YYYY-MM-DD. Alerts are still off.", choices: buttons(search, "move") };
  const review = row.step === "review" ? await findOpenDomainConfirmation(db, prompts, { tenantId, actorId: userId, subjectId: row.id, sessionId: propertyWatchIdentity(input, userId), actionType: "property_watch" }) : undefined;
  if (review && review.confirmation.expiresAt > now && review.confirmation.payload.version === row.version) return { body: body
    + ` Reply “${review.confirmation.payload.askPermission ? "Allow alerts" : "Confirm watch"}” to start the alerts, or “Cancel watch” to decline. Alerts are still off.` };
  // The review ran out, or the person left “Edit search”. The steps towards alerts start again from the results.
  await db.execute("UPDATE homes_search_subscriptions SET commerce_watch_step='results' WHERE id=$1", [row.id]);
  return { body: body + " Choose Notify me to review alerts. Alerts are still off.", choices: buttons(search, "results").filter(b => b.title === "Notify me") };
}
const alertState = (status: string, choice: "stopped" | "paused" | undefined) => status === "draft" || choice === "stopped" ? "off" : status === "paused" || choice ? "paused" : "on";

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

/** `save`: whether they want this home saved, when they said so now. */
const wishing = ({ unsaved, ...home }: HomeDetails, save?: "yes" | "no"): HomeDetails => ({ ...home, ...(save === "no" || (unsaved && save !== "yes") ? { unsaved: true as const } : {}) });
/** What there is for a home they do not want saved. */
async function showHome(db: AppDatabase, tenantId: string, home: HomeDetails, now: string, saved?: string | null, note = ""): Promise<Reply> {
  return { body: note + await browse(db, { tenantId, ...home, maxRentPeriod: "annual", feeTreatment: "rent_only" }, now) + " Nothing was saved." + (saved ? " Your " + saved + " search is unchanged." : "") };
}
/**
 * They say whether to save a home in a message that is about something else as well: “Don’t save it, I’ll come back to it later”.
 * The home Neo is asking about keeps that wish, unless they mean the saved search (`item`). A no also ends the offer to change or replace the saved search.
 */
export async function noteSaving(db: AppDatabase, input: Person, save: "yes" | "no", item = "", unclear = false) {
  if (unclear) return setAskFirst(db, input, true);
  const { search, prompt, replaces, dropOther } = await homesOpen(db, input);
  // “You can forget my Lekki one” says nothing about the other home.
  if (search && savedItems.includes(item)) return save === "no" ? dropChanges(db, savedScope(input, search)) : undefined;
  await setAskFirst(db, input, save === "no");
  if (prompt) {
    const { payload, displayedSummary, expiresAt } = prompt.confirmation;
    await createDomainConfirmation(db, prompts, { ...kindScope(input, input.userId), payload: { ...payload, ...(payload.other ? { other: wishing(payload.other, save) } : {}), ...(payload.another ? {} : { given: wishing(payload.given ?? {}, save) }) },
      displayedSummary, expiresAt, now: input.now, idempotencyKey: "property-saving:" + prompt.confirmation.id + ":" + save });
  }
  if (save === "yes") return;
  if (replaces) await dropOther();
  if (search) await dropChanges(db, savedScope(input, search));
}

type Row = Awaited<ReturnType<typeof current>>;
/** `other`: the whole home on offer. `another`: it is a second home, and `given` is the first one. */
type HomeQuestion = { other?: HomeDetails; another?: boolean; note?: string; first?: string };
/**
 * True while everything they said about this home was plain: the question was written by a plain message, and no message came after that one.
 * Only then may the last detail save the home without a yes. Anything else, such as a wish that the planner missed, leads to the question.
 */
const allPlain = async (db: AppDatabase, input: Intent, prompt: Prompt) =>
  !!prompt.confirmation.payload.plain && (await previousTurns(db, input, 1))[0]?.event_id === prompt.confirmation.payload.plain;
/** The question for the details of a home. What was given waits with it for a day, and no search is saved or changed. */
async function askHome(db: AppDatabase, input: Turn, row: Row | undefined, given: HomeDetails, { other, another, note = "", first }: HomeQuestion = {}): Promise<Reply> {
  const list = (home: HomeDetails) => [home.apartmentType, home.areaLabel, home.maxRentMinorUnits && "up to " + formatNaira(home.maxRentMinorUnits) + " a year", home.preferences && "preferably " + home.preferences].filter(Boolean).join(", ");
  const kind = kindScope(input, input.userId), missing = missingDetails(given), confirms = !!other || !missing.length;
  const question = other ? "Should I look for this: " + list(other) + "?" : missing.length ? "What " + listed.format(missing) + " should I check?" : note ? "Should I search without that?" : "Should I search for this?";
  const body = first ?? (list(given) ? "So far I have: " + list(given) + ". " : "") + note + question;
  const pending = await createDomainConfirmation(db, prompts, { ...kind, payload: { version: 1, given, ...(other ? { other } : {}), ...(other && another ? { another: true as const } : {}), ...(input.plain ? { plain: input.eventId } : {}) }, displayedSummary: body,
    expiresAt: new Date(Date.parse(input.now) + 24 * 60 * 60_000).toISOString(), now: input.now, idempotencyKey: kind.sessionId + ":" + input.eventId });
  return { body: body + (row?.complete ? " Your " + row.area + " search is unchanged." : ""), choices: confirms ? [yesButton(pending.token)] : undefined };
}

const thenAsk = (result: Reply, next: Reply): Reply => ({ ...next, body: result.body + "\n" + next.body });

async function askKind(db: AppDatabase, input: Turn, given?: HomeDetails): Promise<Reply> {
  const body = "Are you looking to rent, buy or book a short stay?", kind = kindScope(input, input.userId);
  const pending = await createDomainConfirmation(db, prompts, { ...kind, payload: { version: 0, ...(given ? { given } : {}), ...(input.plain ? { plain: input.eventId } : {}) }, displayedSummary: body, expiresAt: inMinutes(input.now, 15), now: input.now, idempotencyKey: kind.sessionId + ":" + input.eventId });
  return { body, choices: buttons({ id: pending.confirmation.id, version: 0 }, "kind") };
}

type Person = Intent & { userId: string; now: string };
const savedScope = (input: Omit<Person, "phone">, search: { id: string }) => ({ tenantId: input.homesBrowseTenantId!, actorId: input.userId, subjectId: search.id, sessionId: propertyWatchIdentity(input, input.userId), now: input.now });
/** A bare yes or no right after Neo asked whether to change or replace the saved search is the answer that the question offered. */
async function savedAnswer(db: AppDatabase, input: Person, row: { id: string } | undefined) {
  const said = input.text?.trim() ?? "", agreed = yes.test(said);
  if (input.choiceId || !row || (!agreed && !no.test(said))) return;
  const scope = savedScope(input, row), asked = async (question: { confirmation: { id: string } } | undefined) => !!question && justAsked(db, input, questionMark(question.confirmation.id));
  if (await asked(await findOpenDomainConfirmation(db, searchChange, { ...scope, actionType: "change_search" as const }))) return agreed ? "Confirm change" : "Keep old search";
  if (await asked(await findOpenDomainConfirmation(db, prompts, { ...scope, actionType: "replace_search" as const }))) return agreed ? "Replace search" : "Keep search";
}
const inMinutes = (now: string, minutes: number) => new Date(Date.parse(now) + minutes * 60_000).toISOString();
async function offerHomeChange(db: AppDatabase, input: Turn, search: HomesSearchSubscription, change: SearchEdit, leftOut = ""): Promise<Reply> {
  const body = await browse(db, { ...search, ...change, maxRentPeriod: "annual" }, input.now)
    + leftOut + " Change your search from " + search.areaLabel + " to this one? Reply “Confirm change” or “Keep old search”. Nothing has changed yet.";
  const pending = await createDomainConfirmation(db, searchChange, { ...savedScope(input, search), actionType: "change_search", subjectType: "homes_search",
    payload: { version: search.version, edit: change }, displayedSummary: body, expiresAt: inMinutes(input.now, 15),
    idempotencyKey: "property-edit:" + search.id + ":" + input.eventId });
  return { body, choices: editButtons(pending.token) };
}
/** A “keep” answer ends the change that waits for the saved search, so a later change does not bring it back. */
async function dropChanges(db: AppDatabase, scope: ReturnType<typeof savedScope>) {
  const search = { ...scope, actionType: "change_search" as const }, open = await findOpenDomainConfirmation(db, searchChange, search);
  if (open) await cancelDomainConfirmation(db, searchChange, { ...search, token: open.token });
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
 */
async function homesOpen(db: AppDatabase, input: Person) {
  const { userId, now } = input, tenantId = input.homesBrowseTenantId!;
  const row = await current(db, input);
  const search = row && !row.ambiguous ? await getHomesSearchOwned(db, { tenantId, actorId: userId, participantId: row.participant_id, subscriptionId: row.id, conversationIdentity: propertyWatchIdentity(input, userId) }) : undefined;
  const live = <T extends { version: number }, Q extends { confirmation: PlatformConfirmation<"homes", string, T> }>(question: Q | undefined) =>
    question && question.confirmation.expiresAt > now && question.confirmation.payload.version === search?.version ? question : undefined;
  const prompt = await openPrompt(db, input, userId);
  const replaceScope = search && { ...savedScope(input, search), actionType: "replace_search" as const };
  const offer = !prompt && replaceScope ? live(await findOpenDomainConfirmation(db, prompts, replaceScope)) : undefined;
  const replaces = !!offer && !await interruptedSince(db, input, offer.confirmation.createdAt), other = replaces ? offer : prompt;
  const dropOther = async () => { if (other) await cancelDomainConfirmation(db, prompts, { ...(replaces ? replaceScope! : { ...kindScope(input, userId), now }), token: other.token }); };
  /** The open question about the other home, shown again. */
  const askAgain = ({ confirmation: { id, payload, displayedSummary }, token } = other!): Reply => ({ body: displayedSummary, choices: replaces ? replaceButtons(token)
    : payload.version === 0 ? buttons({ id, version: 0 }, "kind") : payload.other || !missingDetails(payload.given ?? {}).length ? [yesButton(token)] : undefined });
  return { row, search, live, prompt, other, replaces, dropOther, askAgain };
}
const savedItems = ["saved_home", "search_change", "home_alerts"], otherItems = ["new_home", "replacement_home"];
const severalSearches = { body: "You have more than one apartment search. I can’t select one here. Nothing changed. Say “Show me everything I’m tracking” to review them." };
/**
 * New details for a home Neo has open, as the planner understood them, or the answer to “Which home do you mean?” (`chosen`).
 * It finds the home, adds what is new, shows the result and asks. Nothing is saved or changed here. Undefined when no home is open.
 * `save`: a whole home that the person typed in so many words, so it needs no other yes. It is kept as a draft, without alerts.
 * There is the saved search and there is the other home: one Neo is still asking about, or one that may replace the saved search.
 */
async function changeHome(db: AppDatabase, input: Turn & { phone: string }, chosen: boolean, shown: { saved: boolean }): Promise<Reply | { save: HomeDetails } | undefined> {
  const text = input.text?.trim() ?? "", { userId, now } = input, tenantId = input.homesBrowseTenantId!;
  const open = <T extends { confirmation: { expiresAt: string } }>(question: T | undefined) => question && question.confirmation.expiresAt > now ? question : undefined;
  const which = open(await findOpenDomainConfirmation(db, whichHome, whichScope(input, userId)));
  const answer = chosen && which ? whichButtons(which.token).find(c => input.choiceId ? c.id === input.choiceId : text.toLowerCase().startsWith(c.title.toLowerCase())) : undefined;
  if (chosen && !answer) return stale;
  const item = answer ? (answer.title === "The new one" ? "new_home" : "saved_home") : input.homeChange?.item ?? "";
  const { row, search: owned, live, prompt, other, replaces, dropOther, askAgain } = await homesOpen(db, input);
  if (row?.ambiguous) return severalSearches;
  const search = row?.complete ? owned : undefined, scope = search && savedScope(input, search);
  // The open home they mean gets the new details, also when the planner calls it a start. Without one they start another home.
  const aboutSaved = savedItems.includes(item), wantsToRent = input.homeChange?.starts, starts = wantsToRent && !(aboutSaved ? search : otherItems.includes(item) && other), aboutOther = starts || otherItems.includes(item);
  const quote = input.homeChange && !starts ? await quotesAnother(db, input, row, other?.confirmation.id, which?.confirmation.id) : undefined;
  if (quote === "older" && row) return wrongQuote(row);
  const { wanted: saidNow, written, typed: asTyped, note } = checkedChange(input.homeChange ?? {}, text, now), typed = asTyped && !quote;
  // A change that waited for “Which home do you mean?” is not for a home they start now.
  const { about, ...waits } = which && !starts && (answer || await justAsked(db, input, questionMark(which.confirmation.id))) ? which.confirmation.payload : {};
  const wanted = merged(waits, saidNow);
  // The planner says whether they want this home saved. It stays with that home until they say otherwise, and never moves to another one.
  const save = input.homeChange?.save ?? (waits.unsaved ? "no" : undefined);
  const marked = (home: HomeDetails) => wishing(home, save);
  if (save && !(search && aboutSaved)) await setAskFirst(db, input, save === "no");
  const showUnsaved = (home: HomeDetails) => showHome(db, tenantId, home, now, search?.areaLabel, note);
  /** “A flat in Yaba” is enough of a kind when the person wrote it so. “I need an apartment” alone leaves the bedrooms open. */
  const details = (known: HomeDetails) => ({ ...(written && !known.apartmentType && wanted.apartmentType && (wanted.areaLabel || wanted.maxRentMinorUnits) ? { apartmentType: wanted.apartmentType } : {}), ...newDetails(known, wanted) });
  const saysDetails = Object.keys(newDetails({}, wanted)).length > 0 || !!wanted.preferences;
  // Words that Neo cannot account for may be a wish or a period it missed. Everything about this home must be plain before it is saved without a yes.
  const plain = (typed || (!saysDetails && !note && !quote && !/\d/.test(text) && isPlainRequest(text, { apartmentType: "apartment flat house place accommodation" })))
    && (!prompt || await allPlain(db, input, prompt));
  const turn = { ...input, plain }, free = typed && plain && !await mustAskFirst(db, input);
  // A detail after “Replace your search?” may be for either home. Only “don’t save it” plainly answers that question.
  if (search && other && !aboutSaved && !aboutOther && !((prompt || (save && !saysDetails)) && await justAsked(db, input, questionMark(other.confirmation.id)))) {
    const { given, other: offered } = other.confirmation.payload, place = offered?.areaLabel ?? given?.areaLabel;
    const body = note + "Which home do you mean: the new one" + (place ? " in " + place : "") + ", or your saved search in " + search.areaLabel + "? Nothing changed.";
    const pending = await createDomainConfirmation(db, whichHome, { ...whichScope(input, userId), payload: { ...marked(wanted), about: { search: { id: search.id, version: search.version }, other: other.confirmation.id } }, displayedSummary: body, expiresAt: inMinutes(now, 15), now,
      idempotencyKey: "property-which:" + propertyWatchIdentity(input, userId) + ":" + input.eventId });
    return { body, choices: whichButtons(pending.token) };
  }
  if (which) await cancelDomainConfirmation(db, whichHome, { ...whichScope(input, userId), token: which.token, now });
  if (answer && (aboutOther ? !other || other.confirmation.id !== about?.other : !search || search.id !== about?.search?.id || search.version !== about.search.version)) return stale;

  if (other && !(search && aboutSaved)) {
    const { given: before = {}, other: offered, another } = other.confirmation.payload, question = other.confirmation, asksKind = !replaces && question.payload.version === 0;
    // “To rent please, my lease is ending” answers whether they want to rent, buy or book a short stay.
    if (wantsToRent && asksKind && !saysDetails) return askHome(db, turn, row, marked(before), { note });
    // A complete home is only offered, so a correction changes the offer and a no keeps the details given before.
    const offering = offered ?? (missingDetails(before).length ? undefined : before);
    // Another home takes nothing from this one and is only offered, so a no keeps this one.
    // A request that repeats all of it, and maybe adds the rent, is the same home.
    const second = starts && !asksKind && !!homeLimits(offering ?? before) && Object.keys(newDetails(wanted, offering ?? before)).length > 0, from = second ? {} : offering ?? before;
    const repeat = (left = note) => asksKind ? save ? askKind(db, turn, marked(before)) : { ...askAgain(), body: left + question.displayedSummary }
      : askHome(db, turn, row, another ? before : marked(before), { other: offered && marked(offered), another, note: left });
    // The same home asked for again is not another one.
    if (second && !replaces && Object.keys(wanted).length && !Object.keys(newDetails(offering ?? before, wanted)).length) return repeat();
    const said = details(from), home = marked(merged(from, said));
    // The offer is the first home too, unless it is another one or changes what was given before.
    const sameHome = offering && !Object.keys(newDetails(offering, before)).length;
    const kept = second || another ? (second && sameHome && !another ? offering : before) : marked(before);
    const complete = !missingDetails(home).length, replacesDetail = Object.keys(newDetails(home, before)).length > 0;
    // Shown and not saved, so there is nothing left to ask about it. A first home keeps its own question.
    if (complete && home.unsaved) {
      const result = await showUnsaved(home);
      if (another && !second) return thenAsk(result, await askHome(db, turn, row, before));
      if (!second) await dropOther();
      return result;
    }
    // From here this home has one question, like any other home that is not saved.
    if (replaces) await dropOther();
    // A whole new home takes the place of one that was only offered instead of the saved search.
    if (complete && typed && second && replaces) return { save: home };
    // The home Neo offered, written out again in full, is a yes to it. Replacing the saved search still has its own question.
    if (starts && typed && !second && offering && !Object.keys(said).length && !missingDetails(saidNow).length && (replaces || await justAsked(db, input, questionMark(question.id)))) return { save: home };
    if (complete && free && !replacesDetail && !second && !offering && !replaces) return { save: home };
    // “Yes, Lekki” repeats what Neo offered and “Yes, save it” asks for it, so each is a yes to it.
    if (offering && (typed || save === "yes") && !note && !replaces && agrees.test(text) && !Object.keys(said).length && await justAsked(db, input, questionMark(question.id)))
      return missingDetails(offering).length ? askHome(db, turn, row, marked(offering)) : { save: marked(offering) };
    if (Object.keys(said).length) return second || offering || complete ? askHome(db, turn, row, kept, { other: home, another: second || another, note })
      : askHome(db, turn, row, home, { note });
    if (replaces) return askHome(db, turn, row, before, { note });
    const again = await repeat(note || (save || wantsToRent || Object.keys(newDetails({}, wanted)).length ? "" : "I couldn’t tell what to add from that. "));
    return save === "no" ? { ...again, body: "Okay, I won’t save it. " + again.body } : again;
  }
  // A new home. What the planner understood is shown, and nothing is saved before a yes. A saved search stays as it is.
  if (starts) {
    const home = marked(details({})), given = Object.keys(details({})).length > 0, complete = !missingDetails(home).length;
    if (complete && home.unsaved) return showUnsaved(home);
    // With a saved search, Neo asks whether this home replaces it.
    if (complete && (row?.complete ? typed : free)) return { save: home };
    // “I’m looking for an apartment” does not say whether they want to rent.
    if (!given && !note && isHousing(text) && !/\b(?:rent|lease)/i.test(text)) return askKind(db, turn, home);
    return askHome(db, turn, row, complete ? {} : home, { note, ...(complete ? { other: home } : {}) });
  }
  if (!search || !scope) return;
  if (await otherHomeSearch(db, userId, now)) return { body: "Which home search do you mean? Nothing changed." };
  shown.saved = true;
  rememberHome(input, search);
  // “Three bedrooms”, then “and raise it to 1.5m”: the second adds to the change that still waits for an answer.
  const waiting = live(await findOpenDomainConfirmation(db, searchChange, { ...scope, actionType: "change_search" }))?.confirmation.payload.edit;
  const edit = merged(waiting ?? {}, newDetails({ ...search, ...waiting }, wanted)), saved = summary(search);
  if (save === "no") {
    // The search they no longer want saved ends only after its own question.
    if (!waiting && !saysDetails) return stopLookingFor(db, { ...input, homeStop: { item: "saved_home" } }, undefined, shown);
    await dropChanges(db, scope);
    return Object.keys(newDetails(search, wanted)).length ? showUnsaved({ ...search, ...edit }) : { body: note + "Okay, nothing changed. Your search is still saved: " + homeNamed(search) + "." };
  }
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
  const { row, search: saved, other, replaces, dropOther, askAgain } = await homesOpen(db, input);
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
    if (stopsOther) return { body: "I stopped looking for both homes. You won’t get more alerts for your saved search." };
    if (!other) return { body: stoppedLooking };
    const next = replaces ? await askHome(db, input, undefined, other.confirmation.payload.given ?? {}) : askAgain();
    return { ...next, body: stoppedLooking + " " + next.body };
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
  const said = input.text?.trim() ?? "", tenantId = input.homesBrowseTenantId;
  if (!tenantId) return stopMonitoring.test(said) ? { body: "I can’t check property watches on this number. Nothing was changed." }
    : input.homeChange || input.homeStop || catalogue.test(said) ? { body: "I can’t check rentals on this number yet. Nothing was saved." } : undefined;
  const person = await notificationParticipant(db, input.userId);
  if (!person) return;
  const owner = { ...input, phone: person.phone };
  if (input.unread) {
    // What they said may have been “don’t save it”.
    await setAskFirst(db, owner, true);
    const question = await homeQuestion(db, owner, input.userId);
    return { body: "I couldn’t read that just now, so nothing changed. " + (question ?? "Please send it again.") };
  }
  const chosen = input.choiceId ? input.choiceId.startsWith("pw:which:") : !input.homeChange && whichAnswer.test(said);
  const stopped = input.homeChange || input.homeStop ? undefined : await stopAnswered(db, input, input.userId);
  if (input.choiceId?.startsWith("pw:stop:") && !stopped) return notStopped;
  if (stopped || input.homeStop) return stopLookingFor(db, owner, stopped, shown);
  const changed: Reply | { save?: HomeDetails } | undefined = input.homeChange || chosen ? await changeHome(db, owner, chosen, shown) : {};
  if (!changed || "body" in changed) return changed;
  let have = changed.save;
  // From here the message is a command or an answer, or a home to save. The words of a request are not read again.
  const row = await current(db, owner);
  let text = have ? "" : await savedAnswer(db, owner, row) ?? said;
  const stopping = stopMonitoring.test(text);
  const declining = !input.choiceId && declineReplacement.test(text);
  const replacing = input.choiceId ? input.choiceId.startsWith("pw:replace:") : declining || replaceAnswer.test(text);
  if (replacing && (!row || row.status !== "draft" || row.ambiguous)) return stale;
  const prompt = await openPrompt(db, input, input.userId);
  const answer = !prompt || have ? undefined : input.choiceId ? input.choiceId === yesButton(prompt.token).id ? "yes" : undefined : await promptAnswer(db, owner, prompt);
  if (row?.ambiguous) return severalSearches;
  const about = have || answer ? "current" : await quotedSearch(db, owner, row);
  if (about === "elsewhere") return;
  if (about === "other") {
    shown.saved = true;
    return wrongQuote(row!);
  }
  if (stopping && !row) return { body: "I couldn’t find an apartment watch on this number. Nothing changed." };
  if (!input.choiceId && catalogue.test(text)) {
    const listings = await findHomesRequestedListings(db, { tenantId, criteria: {}, now: input.now, limit: 1 });
    const status = listings.length ? "Yes, Neo has published rentals." : "I couldn’t verify a published rental on Neo right now.";
    if (!row?.complete) return { body: status };
    const saved = await getHomesSearchOwned(db, { tenantId, actorId: input.userId, participantId: row.participant_id,
      subscriptionId: row.id, conversationIdentity: propertyWatchIdentity(input, input.userId) });
    return { body: status + "\n" + await browse(db, saved, input.now) };
  }
  const expiresAt = inMinutes(input.now, 15);
  const permission = input.deliveryAvailable && input.registerWatch
    ? await propertyPermission(db, input.userId, person.phone) : false;
  const delivery = permission === true || (permission === undefined && (!row || row.step !== "watching"))
    ? input.registerWatch : undefined;
  const kind = kindScope(input, input.userId);
  const endPrompt = () => cancelDomainConfirmation(db, prompts, { ...kind, token: prompt!.token, now: input.now });
  if (prompt && !have) {
    const { version, given: before = {}, other: offered, another } = prompt.confirmation.payload, turn = { ...input, plain: await allPlain(db, owner, prompt) };
    if (version === 0) {
      const choices = buttons({ id: prompt.confirmation.id, version: 0 }, "kind");
      const selection = choices.find(c => input.choiceId ? c.id === input.choiceId : c.title.toLowerCase() === text.toLowerCase());
      if (selection && selection.title !== "Rent") return { body: "I can only check long-term rentals here. Would you like to rent?", choices };
      if (selection) return askHome(db, turn, row, before, homeLimits(before) || before.preferences ? {} : { first: "Send the area, number of bedrooms and yearly rent limit together." });
    } else if (!input.choiceId && updates.test(text) && !row?.complete) return askHome(db, turn, row, before, { other: offered, another });
    else if (answer === "no") {
      // The no was to another home, so the one that was waiting keeps its own question.
      if (offered) return askHome(db, turn, row, before);
      await endPrompt();
      return { body: "Okay. I didn’t search, and nothing was saved." };
    } else if (answer) {
      // The question showed the whole home, so a yes also confirms what the planner read.
      const home = offered ?? before;
      if (missingDetails(home).length) return askHome(db, turn, row, home);
      if (home.unsaved) {
        if (another) return thenAsk(await showHome(db, tenantId, home, input.now), await askHome(db, turn, row, before));
        await endPrompt();
        return showHome(db, tenantId, home, input.now, row?.complete ? row.area : undefined);
      }
      have = home;
    }
  }
  if (have && prompt) await endPrompt();
  if (have && !row?.complete) await setAskFirst(db, owner, false);
  if (!row && input.choiceId && !have) return stale;
  if (!replacing && !have && !input.choiceId && !stopping && (!row || !follows(row.step, text))) return;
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
  const waits = <T extends { confirmation: { expiresAt: string; payload: { version: number } } }>(change: T | undefined) =>
    change && change.confirmation.expiresAt > input.now && change.confirmation.payload.version === search.version ? change : undefined;
  const changeWaiting = async () => waits(await findOpenDomainConfirmation(db, searchChange, { ...rentScope, actionType: "change_search" }));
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
  } else if (input.choiceId && row && !replacing && !have) {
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
  if (search.status === "draft" && /^notify me[.!?]?$/i.test(text)) {
    const preview = await findOpenDomainConfirmation(db, prompts, replaceScope);
    if (preview && preview.confirmation.expiresAt > input.now && preview.confirmation.payload.version === search.version)
      return { body: "Which home search do you mean? Your saved search is still in " + search.areaLabel + ". No alerts changed." };
  }
  // Bind the reply to the displayed draft and exact request without storing another copy of the message.
  const replaceKey = (eventId: string, body: string) =>
    "replace:" + hash(search.id, String(search.version), search.updatedAt, row?.step ?? "", eventId, body.trim());
  let replacement;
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
    // Never resume across a turn whose ownership cannot be verified. A wish not to save has already ended the offer.
    if (history.slice(0, history.indexOf(prior)).some(turn => !turn.body)) return stale;
    if (!pending || pending.confirmation.expiresAt <= input.now || pending.confirmation.payload.version !== search.version
        || await otherHomeSearch(db, input.userId, input.now) || !await verifiedWatchTurn(db, input, person.phone)) return stale;
    const choice = replaceButtons(pending.token).find(b => input.choiceId ? b.id === input.choiceId : text.toLowerCase().startsWith(b.title.toLowerCase()));
    if (!choice) return stale;
    if (choice.title === "Keep search") {
      await cancelDomainConfirmation(db, prompts, { ...replaceScope, token: pending.token });
      return { body: "I kept your " + search.areaLabel + " search. Alerts are unchanged." };
    }
    replacement = pending;
    have = pending.confirmation.payload.given;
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
  if (search.status !== "draft" && have) {
    const other = { tenantId, areaLabel: have.areaLabel, apartmentType: have.apartmentType, preferences: have.preferences,
      maxRentMinorUnits: have.maxRentMinorUnits, maxRentPeriod: "annual" as const, feeTreatment: "rent_only" as const };
    shown.saved = false;
    return { body: await browse(db, other, input.now) + " Your " + search.areaLabel + " search is unchanged. Cancel that watch before saving another." };
  }
  if (search.status === "paused" && resumeWatch(text)) {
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
  if (row?.step === "results" && !have && (updates.test(text) || (!delivery && resumeWatch(text)))) {
    const result = await browse(db, search, input.now);
    return step("results", result);
  }
  if (row?.step === "results" && resumeWatch(text) && !have)
    return step("move", "When would you like to move in? Send YYYY-MM-DD or choose Flexible.");
  if (/^nearby areas[.!?]?$/i.test(text)) {
    return { body: "Which nearby area or city should I check? Your " + search.areaLabel + " search stays unchanged."
      + (search.status === "draft" ? " No alerts are active." : "") };
  }
  if (/^(?:rent|edit search)[.!?]?$/i.test(text)) return step("details", "Send the area, number of bedrooms and yearly rent limit together.");
  const area = publicHomesAreaLabel(have?.areaLabel), amount = have?.maxRentMinorUnits;
  if (!have || !area || !have.apartmentType || !amount) {
    const body = "What area, apartment type and yearly rent limit should I check?";
    return search.maxRentMinorUnits ? { body: body + " Your search is unchanged." } : step("details", body);
  }
  const c = have;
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
      displayedSummary: body, expiresAt, idempotencyKey: replaceKey(input.eventId, input.choiceId ?? said) });
    return { body, choices: replaceButtons(pending.token) };
  }
  if (replacement) await claimDomainConfirmation(db, prompts, { ...replaceScope, token: replacement.token, confirmationEventId: input.eventId });
  search = await updateHomesSearch(db, { ...scope, expectedVersion: search.version, apartmentType: c.apartmentType, areaLabel: area,
    preferences: c.preferences ?? "", maxRentMinorUnits: amount, maxRentPeriod: "annual", feeTreatment: "rent_only", notificationConsent: false });
  if (replacement) await completeDomainConfirmation(db, prompts, { tenantId, id: replacement.confirmation.id, now: input.now, result: { version: search.version } });
  const result = await browse(db, search, input.now);
  if (!delivery) return step("results", result);
  return step("results", result + " Should I keep looking? Say “Notify me” to start a watch.");
}
