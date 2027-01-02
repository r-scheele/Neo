import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { normalizeNigerianWhatsAppPhone } from "../../../platform/neo-api/src/shared/phone";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import {
  DEFAULT_PRESENTATION_ROUTE_CAPABILITIES,
  normalizeReplyText,
  renderPresentation,
  type Interaction,
  type PresentationOffer,
} from "../../../platform/neo-api/src/shared/presentation";

/**
 * Homes presentation offers, stored in the existing append-only `homes_search_events` journal.
 * Confirmation reviews without an offer are noted in `homes_journey_events` (below).
 * Every offer hangs off the search it belongs to (a match offer off the matched search) and is
 * looked up by the participant it was rendered for.
 */
export const HOMES_OFFER_PURPOSE = {
  review: "homes:search:review-action",
  options: "homes:renter:options",
  visits: "homes:renter:visits",
  interest: "homes:connection:interest",
  listerConsent: "homes:connection:lister-consent",
} as const;

export const HOMES_OFFER_TTL_MS = 15 * 60_000;
const OFFER_RENDERED_EVENT = "search_offer_rendered";
const OFFER_RETIRED_EVENT = "search_offer_retired";

export type HomesOfferInput = { tenantId: string; sourceEventId: string; traceId: string; event: Pick<WhatsAppInboundWebhookEvent, "fromPhoneNumber"> };
export type HomesOfferTarget = { subscriptionId: string; participantId: string; version: number };

/** The draft search's match alerts question. */
export const HOMES_ALERTS_PURPOSE = "homes:search:set-notification-consent";

/** What a refusal can answer: a search action, sharing contacts, or match alerts. */
export type HomesAsked = "action" | "contact" | "alerts";

/** A whole message that says no to that question. Words about one question never answer another. */
export function isHomesRefusal(body: string, asked: HomesAsked): boolean {
  const text = normalizeReplyText(body).replace(/(?<![.!])[.!]+$/, "");
  if (/^(?:no|nope|nah|no,? thanks|no,? thank you|not now|cancel|never ?mind|(?:don['’]?t|do not) confirm(?: it)?)$/.test(text)) return true;
  if (asked === "contact") return /^(?:don['’]?t|do not) share(?: (?:it|this|my (?:contact|number|details)))?$/.test(text);
  return asked === "alerts" && /^(?:no alerts|(?:don['’]?t|do not) notify(?: me)?)$/.test(text);
}

/** A worker retry with the same sourceEventId renders the same offer, so either delivered copy's buttons work. */
export function homesOfferId(sourceEventId: string): string {
  return createHash("sha256").update(`homes-search-offer:${sourceEventId}`).digest("hex").slice(0, 32);
}

/**
 * Renders and stores one engine offer. Undefined (nothing stored) when the engine cannot carry the
 * whole interaction in one message, so a question is never cut short while its buttons stay.
 */
export async function renderHomesOffer(
  db: AppDatabase,
  input: HomesOfferInput,
  target: HomesOfferTarget,
  interaction: Interaction,
  now: string,
  listButtonText?: string,
): Promise<WhatsAppOutboundMessagePayload | undefined> {
  const offerId = homesOfferId(input.sourceEventId);
  const rendered = renderPresentation(interaction, DEFAULT_PRESENTATION_ROUTE_CAPABILITIES, {
    deliveryEligibility: { mode: "in_session" }, offerId, now, ...(listButtonText ? { listButtonText } : {}),
  });
  if (rendered.status !== "rendered" || rendered.continuationPayloads.length > 0) return undefined;
  await insertOfferEvent(db, input, target, OFFER_RENDERED_EVENT, `${input.sourceEventId}:offer:${offerId}`, storable(rendered.offer), now);
  const payload = rendered.payload;
  // The channel also carries an interactive body at the top level (as `homesReply` does).
  return payload.messageType === "interactive" && payload.body === undefined && payload.interactive?.body
    ? { ...payload, body: payload.interactive.body }
    : payload;
}

/**
 * What resolving needs and nothing more, because journal rows outlive "Delete search": no message
 * text (a review repeats private criteria), no area names (list rows keep their number only) and no
 * confirmation token (its id is enough to rebuild it from the confirmation record).
 */
function storable(offer: PresentationOffer): PresentationOffer {
  const { footer: _footer, headerText: _header, ...interaction } = offer.interaction;
  const list = offer.purpose === HOMES_OFFER_PURPOSE.options;
  return { ...offer, interaction: { ...interaction, body: offer.purpose, choices: interaction.choices.map(({ description: _description, ...choice }, index) => {
    const reply = choice.action.args.reply;
    return {
      ...choice,
      ...(list ? { label: String(index + 1) } : {}),
      action: typeof reply === "string" && reply.startsWith("confirm:homes:") ? { ...choice.action, args: { confirmationId: reply.split(":")[3]! } } : choice.action,
    };
  }) } };
}

const REVIEW_SHOWN_EVENT = "review_prompt_shown";
const REVIEW_RETIRED_EVENT = "review_prompt_retired";
const REVIEW_BUTTON = /^confirm:homes:(publish_listing|permit_matched_media|permit_matched_videos|accept_self_visit):([0-9a-f-]{36}):/i;

export type HomesReviewPrompt = { promptId: string; participantId: string; confirmationId: string; actionType: string; createdAt: string };
export type HomesScreen = { kind: "offer"; offer: StoredHomesOffer } | { kind: "review"; review: HomesReviewPrompt };

/**
 * Publication, permission and visit reviews are confirmation buttons with no engine offer, and a
 * lister may have no search to journal one on. That one was shown is kept in the participant's
 * journey journal, so the on-screen rule covers it too.
 */
export async function recordHomesReviewShown(db: AppDatabase, input: HomesOfferInput, message: WhatsAppOutboundMessagePayload, now: string): Promise<void> {
  if (message.interactive?.type !== "button") return;
  const review = message.interactive.buttons.map((button) => REVIEW_BUTTON.exec(button.id)).find(Boolean);
  if (!review) return;
  const participantId = await findHomesParticipantId(db, input);
  if (participantId) await insertReviewEvent(db, input, participantId, review[2]!, REVIEW_SHOWN_EVENT, input.sourceEventId, { actionType: review[1] }, now);
}

export async function retireHomesReview(db: AppDatabase, input: HomesOfferInput, review: HomesReviewPrompt, now: string): Promise<void> {
  await insertReviewEvent(db, input, review.participantId, review.confirmationId, REVIEW_RETIRED_EVENT,
    `${input.sourceEventId}:retire:${review.promptId}`, { promptId: review.promptId }, now);
}

/** A later outbound prompt (a notification) replaces whatever was on screen for typed replies. */
export async function retireShownHomesOffer(db: AppDatabase, input: { tenantId: string; phoneNumber?: string; participantId?: string; sourceEventId: string; traceId: string }): Promise<void> {
  const participant = await db.queryOne<{ id: string; canonical_phone: string }>("SELECT id, canonical_phone FROM homes_participants WHERE tenant_id = $1 AND (id = $2 OR canonical_phone = $3)",
    [input.tenantId, input.participantId ?? null, input.phoneNumber ? normalizeNigerianWhatsAppPhone(input.phoneNumber) : null]);
  if (!participant) return;
  const turn = { ...input, event: { fromPhoneNumber: participant.canonical_phone } };
  const now = new Date().toISOString();
  const shown = await readParticipantOffer(db, { tenantId: input.tenantId, participantId: participant.id });
  if (shown && !shown.retired) await retireHomesOffer(db, turn, shown.target, shown.offer.offerId, now);
  const review = await readLatestReview(db, input.tenantId, participant.id);
  if (review && !review.retired) await retireHomesReview(db, turn, review, now);
}

const OFFER_PASSED_EVENT = "search_offer_passed";

/**
 * The prompt still showing when a turn starts: the latest offer or review sent to this person that
 * no other turn retired or moved on from. Receipt time plays no part here, because the queue runs
 * turns in the order they were sent and a turn can be received earlier than the prompt on screen.
 * Whether this message is recent enough to answer it is for the caller.
 */
export async function readHomesScreen(db: AppDatabase, input: HomesOfferInput): Promise<HomesScreen | undefined> {
  const participantId = await findHomesParticipantId(db, input);
  if (!participantId) return undefined;
  const latestOffer = await readParticipantOffer(db, { tenantId: input.tenantId, participantId, retryOf: input.sourceEventId });
  const latestReview = await readLatestReview(db, input.tenantId, participantId, input.sourceEventId);
  const offer = latestOffer && !latestOffer.retired && latestOffer.offer.offerId !== homesOfferId(input.sourceEventId)
    && !(await isHomesOfferPassed(db, input, latestOffer)) ? latestOffer : undefined;
  const review = latestReview && !latestReview.retired && latestReview.sourceEventId !== input.sourceEventId ? latestReview : undefined;
  if (review && (!offer || review.createdAt > offer.createdAt)) return { kind: "review", review };
  return offer ? { kind: "offer", offer } : undefined;
}

/** A pass written by this same event is ignored, so a redelivery resolves as before. */
async function isHomesOfferPassed(db: AppDatabase, input: HomesOfferInput, stored: StoredHomesOffer): Promise<boolean> {
  const offerId = stored.offer.offerId;
  return !!(await db.queryOne<{ id: string }>(
    `SELECT id FROM homes_search_events WHERE tenant_id = $1 AND subscription_id = $2 AND event_type = $3
       AND metadata_json::jsonb ->> 'offerId' = $4 AND source_event_id <> $5 LIMIT 1`,
    [input.tenantId, stored.target.subscriptionId, OFFER_PASSED_EVENT, offerId, `${input.sourceEventId}:passed:${offerId}`],
  ));
}

async function findHomesParticipantId(db: AppDatabase, input: HomesOfferInput): Promise<string | undefined> {
  return (await db.queryOne<{ id: string }>("SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2",
    [input.tenantId, normalizeNigerianWhatsAppPhone(input.event.fromPhoneNumber)]))?.id;
}

/** A retirement written by `retryOf` itself is ignored, as for stored offers. */
async function readLatestReview(db: AppDatabase, tenantId: string, participantId: string, retryOf?: string): Promise<(HomesReviewPrompt & { sourceEventId: string; retired: boolean }) | undefined> {
  const row = await db.queryOne<{ id: string; subject_id: string; source_event_id: string; metadata_json: string; created_at: string }>(
    `SELECT id, subject_id, source_event_id, metadata_json, created_at FROM homes_journey_events
     WHERE tenant_id = $1 AND participant_id = $2 AND event_type = $3 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [tenantId, participantId, REVIEW_SHOWN_EVENT],
  );
  if (!row) return undefined;
  const retired = await db.queryOne<{ id: string }>(
    `SELECT id FROM homes_journey_events WHERE tenant_id = $1 AND subject_id = $2 AND event_type = $3
       AND metadata_json::jsonb ->> 'promptId' = $4 AND ($5::text IS NULL OR source_event_id <> $5) LIMIT 1`,
    [tenantId, row.subject_id, REVIEW_RETIRED_EVENT, row.id, retryOf === undefined ? null : `${retryOf}:retire:${row.id}`],
  );
  return {
    promptId: row.id, participantId, confirmationId: row.subject_id, actionType: String(JSON.parse(row.metadata_json).actionType),
    createdAt: row.created_at, sourceEventId: row.source_event_id, retired: !!retired,
  };
}

async function insertReviewEvent(db: AppDatabase, input: HomesOfferInput, participantId: string, confirmationId: string, eventType: string, sourceEventId: string, metadata: unknown, now: string): Promise<void> {
  await db.execute(
    `INSERT INTO homes_journey_events (id, tenant_id, participant_id, subject_id, actor_id, event_type, source_event_id, metadata_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
    [randomUUID(), input.tenantId, participantId, confirmationId, input.event.fromPhoneNumber, eventType, sourceEventId, JSON.stringify(metadata), now],
  );
}

/** A later turn moved on: the offer's buttons still work, but a typed refusal no longer answers it. */
export async function passHomesScreen(db: AppDatabase, input: HomesOfferInput, screen: StoredHomesOffer, now: string): Promise<void> {
  const offerId = screen.offer.offerId;
  await insertOfferEvent(db, input, screen.target, OFFER_PASSED_EVENT, `${input.sourceEventId}:passed:${offerId}`, { offerId }, now);
}

/** Retires an offer once a later turn answers anything other than the offered choices. */
export async function retireHomesOffer(db: AppDatabase, input: HomesOfferInput, target: HomesOfferTarget, offerId: string, now: string, answer?: { declined: true }): Promise<void> {
  await insertOfferEvent(db, input, target, OFFER_RETIRED_EVENT, `${input.sourceEventId}:retire:${offerId}`, { offerId, ...answer }, now);
}

const ALERTS_DECLINED_EVENT = "search_alerts_declined";

/** Kept on the search itself, so it holds whether or not the question had a stored offer. */
export async function recordHomesAlertsDeclined(db: AppDatabase, input: HomesOfferInput, target: HomesOfferTarget, now: string): Promise<void> {
  await insertOfferEvent(db, input, target, ALERTS_DECLINED_EVENT, `${input.sourceEventId}:alerts-declined`, {}, now);
}

export async function hasDeclinedHomesAlerts(db: AppDatabase, tenantId: string, subscriptionId: string): Promise<boolean> {
  return !!(await db.queryOne<{ id: string }>("SELECT id FROM homes_search_events WHERE tenant_id = $1 AND subscription_id = $2 AND event_type = $3 LIMIT 1",
    [tenantId, subscriptionId, ALERTS_DECLINED_EVENT]));
}

/** True when the latest retirement of this offer was the customer declining it. */
export async function isHomesOfferDeclined(db: AppDatabase, tenantId: string, subscriptionId: string, offerId: string): Promise<boolean> {
  const latest = await db.queryOne<{ declined: string | null }>(
    `SELECT metadata_json::jsonb ->> 'declined' AS declined FROM homes_search_events
     WHERE tenant_id = $1 AND subscription_id = $2 AND event_type = $3 AND metadata_json::jsonb ->> 'offerId' = $4
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [tenantId, subscriptionId, OFFER_RETIRED_EVENT, offerId],
  );
  return latest?.declined === "true";
}

async function insertOfferEvent(db: AppDatabase, input: HomesOfferInput, target: HomesOfferTarget, eventType: string, sourceEventId: string, metadata: unknown, now: string): Promise<void> {
  await db.execute(
    `INSERT INTO homes_search_events (id, tenant_id, subscription_id, participant_id, actor_id, event_type, from_status, to_status, subscription_version, source_event_id, trace_id, metadata_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, $7, $8, $9, $10, $11)
     ON CONFLICT (tenant_id, subscription_id, source_event_id, event_type) DO NOTHING`,
    [randomUUID(), input.tenantId, target.subscriptionId, target.participantId, input.event.fromPhoneNumber, eventType, target.version, sourceEventId, input.traceId, JSON.stringify(metadata), now],
  );
}

export type StoredHomesOffer = { offer: PresentationOffer; target: HomesOfferTarget; retired: boolean; createdAt: string };
type OfferRow = { metadata_json: string; subscription_id: string; participant_id: string; subscription_version: number; created_at: string };

/**
 * The participant's offer with this id, or the latest one rendered to them when no id is given.
 * A retirement written by `retryOf` itself is ignored, so a redelivered event resolves as before.
 */
export async function readParticipantOffer(db: AppDatabase, input: { tenantId: string; participantId: string; offerId?: string; retryOf?: string }): Promise<StoredHomesOffer | undefined> {
  const row = await db.queryOne<OfferRow>(
    `SELECT metadata_json, subscription_id, participant_id, subscription_version, created_at FROM homes_search_events
     WHERE tenant_id = $1 AND participant_id = $2 AND event_type = $3
       AND ($4::text IS NULL OR metadata_json::jsonb ->> 'offerId' = $4)
     ORDER BY created_at DESC, subscription_version DESC, id DESC LIMIT 1`,
    [input.tenantId, input.participantId, OFFER_RENDERED_EVENT, input.offerId ?? null],
  );
  if (!row) return undefined;
  let offer: PresentationOffer;
  try {
    offer = JSON.parse(row.metadata_json) as PresentationOffer;
  } catch {
    return undefined;
  }
  return {
    offer,
    target: { subscriptionId: row.subscription_id, participantId: row.participant_id, version: row.subscription_version },
    retired: await isHomesOfferRetired(db, input.tenantId, row.subscription_id, offer.offerId, input.retryOf),
    createdAt: row.created_at,
  };
}

export async function isHomesOfferRetired(db: AppDatabase, tenantId: string, subscriptionId: string, offerId: string, retryOf?: string): Promise<boolean> {
  return !!(await db.queryOne<{ id: string }>(
    `SELECT id FROM homes_search_events WHERE tenant_id = $1 AND subscription_id = $2 AND event_type = $3
       AND metadata_json::jsonb ->> 'offerId' = $4 AND ($5::text IS NULL OR source_event_id <> $5) LIMIT 1`,
    [tenantId, subscriptionId, OFFER_RETIRED_EVENT, offerId, retryOf === undefined ? null : `${retryOf}:retire:${offerId}`],
  ));
}
