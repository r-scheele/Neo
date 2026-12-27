import type { MediaInput } from './homes-native-media';
import type { HomesRenterScope, HomesPropertyDetail } from './homes-renter-journey';
import { createHash, randomUUID } from "node:crypto";

import { publicHomesAreaLabel } from "./homes-listings";
import type { HomesSearchSubscription } from "./homes-searches";
import { homesAccessAlertDeliveryPlan } from "./mobile-access-passes/access-pass-entitlements";
import { applicationUrl, readEnv } from "../shared/env";
import { homesNativeMediaAllowed } from "./homes-native-media";
import { homesPropertyDetail } from "./homes-renter-journey";
import { formatNaira, homesCostBreakdown, rentalBudgetLimits, type HomesCostFee } from "./homes-costs";
import type { AppDatabase } from "../shared/db";
import { enqueueOutboxCommand, DeferredCommandError, type OutboxCommand } from "../shared/durable-queue";
import type { UploadStorage } from "../shared/uploads";
import {
  claimDomainConfirmation,
  PlatformDomainConfirmationError,
  readBoundDomainConfirmation,
  completeDomainConfirmation,
  createDomainConfirmation,
  defineDomainConfirmationRegistration,
  findOpenDomainConfirmation,
} from "../shared/platform/domain-confirmation";
import type { WhatsAppProvider, WhatsAppOutboundMessagePayload } from "../shared/whatsapp-contracts";
import { guardOutboundDisclosure, type DisclosureSubjectKey } from "../shared/platform/outbound-disclosure";
import { recordExternalContentDecision, refuseExternalContentAction, type DisclosureDenialReason } from "../shared/platform/security-refusal";
import { homesContactVisible, readHomesPrivacySettings } from "./mobile-privacy-notifications/privacy";

export type HomesMatch = {
  id: string; tenantId: string; listingId: string; listingVersion: number; subscriptionId: string; subscriptionVersion: number;
  seekerParticipantId: string; listerParticipantId: string; status: "eligible" | "interested" | "declined" | "introduced" | "stale" | "expired";
  eligibilityDigest: string; reasons: string[]; annualTotalMinorUnits: number; distanceKm?: number; distanceEvidenceType?: "great_circle";
  travelEvidenceId?: string; createdAt: string; updatedAt: string;
};

export type HomesMatchAlertCommandPayload = {
  kind?: "match_alert";
  alertId: string;
  matchId: string;
  routeId: string;
  channelAddress: { businessAccountId: string; phoneNumberId: string; routeId: string };
  toPhoneNumber: string;
};
export type HomesDomainNotificationCommandPayload = HomesMatchAlertCommandPayload | {
  kind: "rental_cost_change"; listingId: string; listingVersion: number; recipientParticipantId: string; routeId: string;
  channelAddress: { businessAccountId: string; phoneNumberId: string; routeId: string }; toPhoneNumber: string;
} | {
  kind: "match_media";
  matchId: string;
  seekerParticipantId: string;
  mediaId: string;
  routeId: string;
  channelAddress: { businessAccountId: string; phoneNumberId: string; routeId: string };
  toPhoneNumber: string;
} | {
  kind: "lister_consent";
  matchId: string;
  interestId: string;
  listerParticipantId: string;
  routeId: string;
  channelAddress: { businessAccountId: string; phoneNumberId: string; routeId: string };
  toPhoneNumber: string;
} | {
  kind: "introduction";
  introductionId: string;
  recipientParticipantId: string;
  allowContact?: boolean;
  /** Jobs queued before contacts were resolved at send time; never written now. */
  otherPhoneNumber?: string;
  routeId: string;
  channelAddress: { businessAccountId: string; phoneNumberId: string; routeId: string };
  /** Jobs queued before contacts were resolved at send time; never written now. */
  toPhoneNumber?: string;
};

type ListingRow = {
  id: string; tenant_id: string; owner_participant_id: string; conversation_identity: string; source_route_id: string; status: string;
  apartment_type: string | null; rent_minor_units: string | number | null; rent_period: "monthly" | "annual" | null;
  rent_periods_due_upfront: number | null; fees_confirmed: boolean; rental_costs_json: string | null;
  availability_date: string | null; latitude: string | number | null; longitude: string | number | null; area_label: string | null;
  version: number; expires_at: string | null; published_at: string | null; created_at: string; updated_at: string;
};
type SearchRow = {
  id: string; tenant_id: string; participant_id: string; conversation_identity: string; source_route_id: string; status: string;
  apartment_type: string | null; area_label: string | null; reference_latitude: string | number | null; reference_longitude: string | number | null;
  hard_requirements: string | null; preferences: string | null; max_upfront_minor_units: string | number | null; allow_incomplete_costs: boolean;
  max_rent_minor_units: string | number | null; max_rent_period: "monthly" | "annual" | null; fee_treatment: "rent_only" | "rent_plus_disclosed_fees" | null;
  move_in_start: string | null; move_in_end: string | null; max_distance_km: string | number | null; desired_travel_minutes: number | null;
  travel_mode: "driving" | "walking" | "transit" | null; notification_preference: "standard" | "instant" | null;
  notification_consent: boolean; version: number; expires_at: string | null; created_at: string; updated_at: string;
};
type MatchRow = {
  id: string; tenant_id: string; listing_id: string; listing_version: number; subscription_id: string; subscription_version: number;
  seeker_participant_id: string; lister_participant_id: string; status: HomesMatch["status"]; eligibility_digest: string; reason_json: string;
  annual_total_minor_units: string | number; distance_km: string | number | null; distance_evidence_type: "great_circle" | null;
  travel_evidence_id: string | null; created_at: string; updated_at: string;
};
export type MatchAlertListing = {
  apartment_type: string | null;
  area_label: string | null;
  rent_minor_units: string | number | null;
  rent_period: "monthly" | "annual" | null;
  availability_date: string | null;
  rent_periods_due_upfront: number | null; fees_confirmed: boolean; rental_costs_json: string | null;
};
export type InterestPayload = { matchId: string; listingId: string; listingVersion: number; subscriptionId: string; subscriptionVersion: number; seekerParticipantId: string; eligibilityDigest: string };
export type ConsentPayload = { matchId: string; interestId: string; listingId: string; listingVersion: number; listerParticipantId: string; eligibilityDigest: string };

export const INTEREST_CONFIRMATION = defineDomainConfirmationRegistration<"homes", "express_interest", InterestPayload>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "neo-homes-interest-actions-v1",
  codecs: { express_interest: { payloadSchemaVersion: "neo-homes-interest-v1", validate(payload) { if (!payload?.matchId || !payload.listingId || !payload.subscriptionId || !payload.seekerParticipantId || !/^[a-f0-9]{64}$/.test(payload.eligibilityDigest)) throw new Error("Homes interest requires an exact match binding."); } } },
});
export const CONSENT_CONFIRMATION = defineDomainConfirmationRegistration<"homes", "consent_introduction", ConsentPayload>({
  schemaVersion: "neo-domain-confirmation-registration-v1", domain: "homes", actionContractVersion: "neo-homes-introduction-actions-v1",
  codecs: { consent_introduction: { payloadSchemaVersion: "neo-homes-introduction-consent-v1", validate(payload) { if (!payload?.matchId || !payload.interestId || !payload.listerParticipantId || !/^[a-f0-9]{64}$/.test(payload.eligibilityDigest)) throw new Error("Homes introduction consent requires an exact match and lister binding."); } } },
});

export async function queueHomesRentalCostChangeNotifications(db: AppDatabase, input: {
  tenantId: string; listingId: string; listingVersion: number; routeId: string; channelAddress: { businessAccountId: string; phoneNumberId: string }; traceId: string;
}): Promise<void> {
  const people = await db.query<{ id: string; canonical_phone: string }>(`SELECT DISTINCT p.id,p.canonical_phone FROM homes_participants p
    JOIN homes_interests i ON i.tenant_id=p.tenant_id AND i.seeker_participant_id=p.id JOIN homes_search_subscriptions s ON s.id=i.subscription_id AND s.tenant_id=i.tenant_id
    WHERE i.tenant_id=$1 AND i.listing_id=$2 AND i.status='expressed' AND s.notification_consent=TRUE AND s.status='active' AND (s.expires_at IS NULL OR s.expires_at > $3)`, [input.tenantId, input.listingId, new Date().toISOString()]);
  for (const person of people) await enqueueOutboxCommand<HomesDomainNotificationCommandPayload>(db, {
    tenantId: input.tenantId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification", aggregateType: "homes_listing", aggregateId: input.listingId,
    payload: { kind: "rental_cost_change", listingId: input.listingId, listingVersion: input.listingVersion, recipientParticipantId: person.id, routeId: input.routeId, channelAddress: { ...input.channelAddress, routeId: input.routeId }, toPhoneNumber: person.canonical_phone },
    idempotencyKey: `homes-cost-change:${input.listingId}:v${input.listingVersion}:${person.id}`, orderingSequence: input.listingVersion, provider: "meta", traceId: input.traceId,
  });
}

export async function recordHomesTravelEvidence(db: AppDatabase, input: {
  tenantId: string; listingId: string; subscriptionId: string; provider: string; travelMode: "driving" | "walking" | "transit";
  durationMinutes: number; observedAt: string; freshUntil: string; providerReference: string; now?: string;
}): Promise<string> {
  if (!Number.isInteger(input.durationMinutes) || input.durationMinutes <= 0 || input.freshUntil <= input.observedAt || !input.provider.trim()) throw new Error("Homes travel evidence must be positive, sourced, and fresh after observation.");
  const hash = sha256(input.providerReference);
  const existing = await db.queryOne<{ id: string }>("SELECT id FROM homes_travel_evidence WHERE tenant_id = $1 AND listing_id = $2 AND subscription_id = $3 AND provider = $4 AND travel_mode = $5 AND observed_at = $6", [input.tenantId, input.listingId, input.subscriptionId, input.provider, input.travelMode, input.observedAt]);
  if (existing) return existing.id;
  const id = randomUUID(); const now = input.now ?? new Date().toISOString();
  await db.execute(`INSERT INTO homes_travel_evidence (id, tenant_id, listing_id, subscription_id, evidence_type, provider, travel_mode, duration_minutes, observed_at, fresh_until, provider_reference_hash, created_at)
    VALUES ($1, $2, $3, $4, 'provider_route_time', $5, $6, $7, $8, $9, $10, $11)`, [id, input.tenantId, input.listingId, input.subscriptionId, input.provider, input.travelMode, input.durationMinutes, input.observedAt, input.freshUntil, hash, now]);
  return id;
}

export async function evaluateHomesListingMatches(db: AppDatabase, input: {
  tenantId: string; listingId: string; subscriptionId?: string; routeId: string; channelAddress: { businessAccountId: string; phoneNumberId: string }; sourceEventId: string; traceId: string; now?: string; urgencyAccessEnabled?: boolean;
}): Promise<{ eligible: HomesMatch[]; queuedAlerts: number }> {
  const now = input.now ?? new Date().toISOString();
  const listing = await db.queryOne<ListingRow>("SELECT * FROM homes_listings WHERE id = $1 AND tenant_id = $2", [input.listingId, input.tenantId]);
  if (!listing || listing.status !== "published" || !listing.published_at || listing.expires_at && listing.expires_at <= now) return { eligible: [], queuedAlerts: 0 };
  const fees = await matchCostFees(db, input.tenantId, listing.id);
  const searches = await db.query<SearchRow>(
    input.subscriptionId
      ? "SELECT * FROM homes_search_subscriptions WHERE tenant_id = $1 AND status = 'active' AND notification_consent = TRUE AND (expires_at IS NULL OR expires_at > $2) AND id = $3 ORDER BY id"
      : "SELECT * FROM homes_search_subscriptions WHERE tenant_id = $1 AND status = 'active' AND notification_consent = TRUE AND (expires_at IS NULL OR expires_at > $2) ORDER BY id",
    input.subscriptionId ? [input.tenantId, now, input.subscriptionId] : [input.tenantId, now],
  );
  const eligible: HomesMatch[] = [];
  let queuedAlerts = 0;
  for (const search of searches) {
    if (search.participant_id === listing.owner_participant_id) continue;
    const decision = await matchDecision(db, listing, fees, search, now);
    if (!decision.eligible) continue;
    const match = await upsertMatch(db, listing, search, decision, now);
    eligible.push(match);
    if (await queueMatchAlert(db, match, search, input, now)) queuedAlerts += 1;
  }
  return { eligible, queuedAlerts };
}

export async function evaluateHomesSearchMatches(db: AppDatabase, input: {
  tenantId: string; subscriptionId: string; routeId: string; channelAddress: { businessAccountId: string; phoneNumberId: string }; sourceEventId: string; traceId: string; now?: string; urgencyAccessEnabled?: boolean;
}): Promise<{ eligible: HomesMatch[]; queuedAlerts: number }> {
  const now = input.now ?? new Date().toISOString();
  const listings = await db.query<{ id: string }>(
    "SELECT id FROM homes_listings WHERE tenant_id = $1 AND status = 'published' AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at > $2) ORDER BY id",
    [input.tenantId, now],
  );
  const eligible: HomesMatch[] = [];
  let queuedAlerts = 0;
  for (const listing of listings) {
    const evaluated = await evaluateHomesListingMatches(db, { ...input, listingId: listing.id, now });
    eligible.push(...evaluated.eligible);
    queuedAlerts += evaluated.queuedAlerts;
  }
  return { eligible, queuedAlerts };
}

/** `matched`: only its alert still waits. `measuredAt` is the last travel time, or "" if there was none. */
export type HomesTravelQuestion = { searchVersion: number; homes: { listingId: string; latitude: number; longitude: number; matched: boolean; measuredAt: string }[] };

/** The match `m` of search `s` and home `l` as both are now. */
const CURRENT_MATCH = "homes_matches m ON m.tenant_id = l.tenant_id AND m.listing_id = l.id AND m.listing_version = l.version AND m.subscription_id = s.id AND m.subscription_version = s.version";
/** Match `m` should still get an alert. False when alerts are off or the person was alerted about this home, also by another search. */
const ALERT_DUE = `(NOT EXISTS (SELECT 1 FROM homes_mobile_notification_preferences p WHERE p.tenant_id = s.tenant_id AND p.participant_id = s.participant_id AND p.kind = 'match_alert' AND p.enabled = FALSE)
    AND NOT EXISTS (SELECT 1 FROM homes_match_alerts a JOIN homes_matches o ON o.id = a.match_id AND o.tenant_id = a.tenant_id WHERE a.tenant_id = s.tenant_id AND a.recipient_participant_id = s.participant_id
      AND o.listing_id = l.id AND o.listing_version = l.version AND (a.status IN ('pending','reconciling','delivered') OR (o.id = m.id AND a.outbox_command_id IS NOT NULL))))`;

/**
 * The homes that pass every rule of a travel-limited search except the travel time, and have no usable
 * travel evidence yet. Only these are worth asking the route service about. A matched home needs no travel
 * time any more, except to send its alert: delivery checks it once more. The pins are private: they are for
 * that question only. Returns undefined when the search may not be matched at all.
 */
export async function homesAwaitingTravelEvidence(db: AppDatabase, input: { tenantId: string; subscriptionId: string; now: string; listingIds?: string[] }): Promise<HomesTravelQuestion | undefined> {
  const search = await db.queryOne<SearchRow>("SELECT * FROM homes_search_subscriptions WHERE tenant_id = $1 AND status = 'active' AND notification_consent = TRUE AND (expires_at IS NULL OR expires_at > $2) AND id = $3", [input.tenantId, input.now, input.subscriptionId]);
  if (!search) return undefined;
  const homes: HomesTravelQuestion["homes"] = [];
  for (let after = ""; ;) {
    const rows = await db.query<ListingRow & { measured_at: string | null; matched: boolean }>(`SELECT l.*, m.id IS NOT NULL AS matched, (SELECT max(e.observed_at) FROM homes_travel_evidence e WHERE e.tenant_id = l.tenant_id AND e.listing_id = l.id AND e.subscription_id = $6) AS measured_at
      FROM homes_listings l JOIN homes_search_subscriptions s ON s.tenant_id = l.tenant_id AND s.id = $6 LEFT JOIN ${CURRENT_MATCH}
      WHERE l.tenant_id = $1 AND l.status = 'published' AND l.published_at IS NOT NULL
      AND (m.id IS NULL OR ${ALERT_DUE} OR EXISTS (SELECT 1 FROM homes_match_alerts a WHERE a.tenant_id = m.tenant_id AND a.match_id = m.id AND a.status = 'pending'))
      AND (l.expires_at IS NULL OR l.expires_at > $2) AND l.latitude IS NOT NULL AND l.longitude IS NOT NULL AND l.owner_participant_id <> $3
      AND l.id > $4 AND ($5::text[] IS NULL OR l.id = ANY($5::text[]))
      AND NOT EXISTS (SELECT 1 FROM homes_travel_evidence e WHERE e.tenant_id = l.tenant_id AND e.listing_id = l.id AND e.subscription_id = $6
        AND e.travel_mode = $7 AND e.fresh_until > $2 AND e.observed_at >= $8 AND e.observed_at >= l.updated_at)
      ORDER BY l.id LIMIT 500`, [input.tenantId, input.now, search.participant_id, after, input.listingIds ?? null, search.id, search.travel_mode, search.updated_at]);
    const fees = rows.length ? await matchCostFeesBatch(db, input.tenantId, rows.map((row) => row.id)) : new Map<string, HomesCostFee[]>();
    for (const listing of rows) {
      const decision = await matchDecision(db, listing, fees.get(listing.id) ?? [], { ...search, desired_travel_minutes: null }, input.now);
      if (decision.eligible) homes.push({ listingId: listing.id, latitude: Number(listing.latitude), longitude: Number(listing.longitude), matched: listing.matched, measuredAt: listing.measured_at ?? "" });
    }
    if (rows.length < 500) return { searchVersion: search.version, homes };
    after = rows[rows.length - 1]!.id;
  }
}

/**
 * Homes whose usable travel time is inside the limit, but whose match or due alert was never written,
 * for example because the process stopped in between. Homes without a match come first.
 */
export async function homesMeasuredWithoutAlert(db: AppDatabase, input: { tenantId: string; subscriptionId: string; now: string }): Promise<{ listingId: string; matched: boolean }[]> {
  const rows = await db.query<{ id: string; matched: boolean }>(`SELECT DISTINCT l.id, m.id IS NOT NULL AS matched
    FROM homes_search_subscriptions s
    JOIN homes_listings l ON l.tenant_id = s.tenant_id AND l.status = 'published'
    JOIN homes_travel_evidence e ON e.tenant_id = l.tenant_id AND e.listing_id = l.id AND e.subscription_id = s.id AND e.travel_mode = s.travel_mode
      AND e.fresh_until > $3 AND e.observed_at >= s.updated_at AND e.observed_at >= l.updated_at AND e.duration_minutes <= s.desired_travel_minutes
    LEFT JOIN ${CURRENT_MATCH}
    WHERE s.tenant_id = $1 AND s.id = $2 AND (m.id IS NULL OR ${ALERT_DUE})
    ORDER BY matched, l.id`, [input.tenantId, input.subscriptionId, input.now]);
  return rows.map((row) => ({ listingId: row.id, matched: row.matched }));
}

/**
 * An alert without its message was cut off between the two writes, and no later match gets past it. If the
 * message exists, the two are joined. If not, nothing was sent, so the alert is removed and matching writes
 * both again. The lock is the one alerts are written under, so an alert that is being written is not touched.
 */
export async function homesRepairCutOffAlerts(db: AppDatabase, input: { tenantId: string; subscriptionId: string; now: string }): Promise<void> {
  const cutOff = await db.query<{ id: string; recipient_participant_id: string; listing_id: string; listing_version: number }>(`SELECT a.id, a.recipient_participant_id, m.listing_id, m.listing_version
    FROM homes_matches m JOIN homes_match_alerts a ON a.tenant_id = m.tenant_id AND a.match_id = m.id AND a.status = 'pending' AND a.outbox_command_id IS NULL WHERE m.tenant_id = $1 AND m.subscription_id = $2`, [input.tenantId, input.subscriptionId]);
  for (const alert of cutOff) await db.withAdvisoryLock(`homes-alert:${input.tenantId}:${alert.recipient_participant_id}:${alert.listing_id}:${alert.listing_version}`, async () => {
    await db.execute("UPDATE homes_match_alerts a SET outbox_command_id = o.id, updated_at = $2 FROM outbox_commands o WHERE a.id = $1 AND a.outbox_command_id IS NULL AND o.idempotency_key = a.idempotency_key", [alert.id, input.now]);
    await db.execute("DELETE FROM homes_match_alerts WHERE id = $1 AND status = 'pending' AND outbox_command_id IS NULL", [alert.id]);
  });
}

export async function homesRentalCostNotificationAllowed(db: AppDatabase, command: OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "rental_cost_change" }>>): Promise<boolean> {
 const payload = command.payload;
 const allowed = await db.queryOne(`SELECT p.canonical_phone FROM homes_participants p JOIN homes_interests i ON i.tenant_id=p.tenant_id AND i.seeker_participant_id=p.id
      JOIN homes_search_subscriptions s ON s.id=i.subscription_id AND s.tenant_id=i.tenant_id JOIN homes_listings l ON l.id=i.listing_id AND l.tenant_id=i.tenant_id
      WHERE p.tenant_id=$1 AND p.id=$2 AND l.id=$3 AND l.status='published' AND l.version >= $4 AND i.status='expressed' AND s.notification_consent=TRUE AND s.status='active' AND (s.expires_at IS NULL OR s.expires_at > $5) AND (l.expires_at IS NULL OR l.expires_at > $5) LIMIT 1`, [command.tenantId, payload.recipientParticipantId, payload.listingId, payload.listingVersion, new Date().toISOString()]);
 return Boolean(allowed && allowed.canonical_phone === payload.toPhoneNumber);
}

export async function queueHomesMatchMediaNotifications(db: AppDatabase, input: {
  tenantId: string; matchId: string; seekerParticipantId: string; routeId: string;
  channelAddress: { businessAccountId: string; phoneNumberId: string }; traceId: string; now?: string;
}): Promise<string[]> {
  const now = input.now ?? new Date().toISOString();
  const match = await currentMatchEligibility(db, input.matchId, now, true);
  if (!match || match.status !== "interested" || match.seekerParticipantId !== input.seekerParticipantId) return [];
  const consent = await db.queryOne<{ status: string }>("SELECT status FROM homes_introduction_consents WHERE tenant_id = $1 AND match_id = $2 AND participant_id = $3 AND party = 'seeker'", [input.tenantId, match.id, input.seekerParticipantId]);
  if (consent?.status !== "consented") return [];
  const seeker = await participantPhone(db, input.tenantId, input.seekerParticipantId);
  const media = await db.query<{ id: string }>(`SELECT m.id FROM homes_listing_media m JOIN homes_listings l ON l.tenant_id=m.tenant_id AND l.id=m.listing_id AND l.owner_participant_id=m.owner_participant_id
    LEFT JOIN homes_media_preference p ON p.tenant_id=m.tenant_id AND p.participant_id=$3
    WHERE m.tenant_id=$1 AND m.listing_id=$2 AND m.status='approved' AND m.media_type='photo' AND l.matched_media_permission=TRUE
      AND COALESCE(p.mode,'standard') IN ('standard','photos_only') AND m.classification IN ('interior','exterior','surroundings')
    ORDER BY CASE m.classification WHEN 'interior' THEN 0 ELSE 1 END,m.created_at,m.id LIMIT 1`, [input.tenantId, match.listingId, input.seekerParticipantId]);
  const commands: string[] = [];
  for (const item of media) {
    const queued = await enqueueOutboxCommand<HomesDomainNotificationCommandPayload>(db, {
      tenantId: input.tenantId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
      aggregateType: "homes_match", aggregateId: match.id,
      payload: { kind: "match_media", matchId: match.id, seekerParticipantId: input.seekerParticipantId, mediaId: item.id, routeId: input.routeId,
        channelAddress: { ...input.channelAddress, routeId: input.routeId }, toPhoneNumber: seeker },
      idempotencyKey: `homes-match-media:${match.id}:${item.id}`, orderingSequence: 0, provider: "meta", traceId: input.traceId,
    });
    commands.push(queued.command.id);
  }
  return commands;
}

export async function dispatchHomesMatchAlert(db: AppDatabase, command: OutboxCommand<HomesMatchAlertCommandPayload>, send: (match: HomesMatch, listing: MatchAlertListing, fees: HomesCostFee[]) => ReturnType<WhatsAppProvider["sendMessage"]>, options?: { urgencyAccessEnabled?: boolean }): Promise<{ providerReference: string; response?: unknown }> {
const recipient = await db.queryOne<{ recipient_participant_id: string }>("SELECT recipient_participant_id FROM homes_match_alerts WHERE id=$1 AND tenant_id=$2", [command.payload.alertId, command.tenantId]);
if (!recipient) throw new Error("Homes match alert is not available in this tenant.");
return db.withAdvisoryLock(`homes-mobile-preference:${command.tenantId}:${recipient.recipient_participant_id}:match_alert`, () => db.transaction(async db => {
let now = new Date().toISOString();
const current = await currentMatchEligibility(db, command.payload.matchId, now);
// Mutations lock their owning row before suppressing alerts; delivery must follow that order too.
const listingState = current && await db.queryOne<ListingRow>("SELECT * FROM homes_listings WHERE id=$1 AND tenant_id=$2 FOR UPDATE", [current.listingId, command.tenantId]);
const searchState = current && await db.queryOne<SearchRow>("SELECT * FROM homes_search_subscriptions WHERE id=$1 AND tenant_id=$2 FOR UPDATE", [current.subscriptionId, command.tenantId]);
const alert = await db.queryOne<{ status: string; eligibility_digest: string; match_id: string; recipient_participant_id: string; route_id: string; outbox_command_id: string }>("SELECT status, eligibility_digest, match_id, recipient_participant_id, route_id, outbox_command_id FROM homes_match_alerts WHERE id = $1 AND tenant_id = $2 FOR UPDATE", [command.payload.alertId, command.tenantId]);
if (!alert) throw new Error("Homes match alert is not available in this tenant.");
if (alert.status === "suppressed") return { providerReference: `homes-alert:${command.payload.alertId}:suppressed` };
if (alert.status === "delivered") return { providerReference: `homes-alert:${command.payload.alertId}:delivered` };
const staffOwned = await db.queryOne("SELECT t.id FROM homes_operations_tasks t JOIN homes_match_alerts a ON a.recipient_participant_id=t.participant_id AND a.tenant_id=t.tenant_id WHERE a.id=$1 AND t.kind='support' AND t.status='claimed'", [command.payload.alertId]);
if (staffOwned) { await db.execute("UPDATE homes_match_alerts SET status='suppressed',error_code='staff_owned',updated_at=$1 WHERE id=$2", [new Date().toISOString(),command.payload.alertId]); return { providerReference: `homes-alert:${command.payload.alertId}:staff-owned` }; }
const duplicate = current && await db.queryOne(`SELECT a.id FROM homes_match_alerts a JOIN homes_matches m ON m.id=a.match_id AND m.tenant_id=a.tenant_id
  LEFT JOIN outbox_commands o ON o.id=a.outbox_command_id
  WHERE a.tenant_id=$1 AND a.recipient_participant_id=$2 AND m.listing_id=$3 AND m.listing_version=$4 AND a.id<>$5
    AND (a.status IN ('delivered','reconciling') OR (a.status='pending' AND o.status='reconciling')) LIMIT 1`, [command.tenantId, alert.recipient_participant_id, current.listingId, current.listingVersion, command.payload.alertId]);
const recipientPhone = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id=$1 AND tenant_id=$2", [alert.recipient_participant_id, command.tenantId]);
const preference = await db.queryOne<{ enabled: boolean }>("SELECT enabled FROM homes_mobile_notification_preferences WHERE tenant_id=$1 AND participant_id=$2 AND kind='match_alert'", [command.tenantId, alert.recipient_participant_id]);
now = new Date().toISOString();
const eligible = listingState && searchState && await matchDecision(db, listingState, await matchCostFees(db, command.tenantId!, listingState.id), searchState, now);
if (!current || current.tenantId !== command.tenantId || current.eligibilityDigest !== alert.eligibility_digest
  || alert.match_id !== current.id || alert.outbox_command_id !== command.id || duplicate || alert.recipient_participant_id !== current.seekerParticipantId
  || recipientPhone?.canonical_phone !== command.payload.toPhoneNumber || preference?.enabled === false
  || alert.route_id !== command.payload.routeId || command.payload.channelAddress.routeId !== alert.route_id
  || !searchState || searchState.participant_id !== current.seekerParticipantId || !searchState.notification_consent || searchState.status !== 'active'
  || (searchState.expires_at && searchState.expires_at <= now) || searchState.version !== current.subscriptionVersion
  || !listingState || listingState.status !== 'published' || !listingState.published_at || (listingState.expires_at && listingState.expires_at <= now)
  || listingState.owner_participant_id !== current.listerParticipantId || listingState.version !== current.listingVersion || !eligible?.eligible) {
    await db.execute("UPDATE homes_match_alerts SET status = 'suppressed', error_code = 'ineligible_before_delivery', updated_at = $1 WHERE id = $2", [now, command.payload.alertId]);
    return { providerReference: `homes-alert:${command.payload.alertId}:suppressed` };
  }
const plan = homesUrgencyAccessRolloutEnabled(options?.urgencyAccessEnabled)
    ? await homesAccessAlertDeliveryPlan(db, { tenantId: command.tenantId ?? current.tenantId, participantId: current.seekerParticipantId, listedAt: command.createdAt, now })
    : undefined;
if (plan && Date.parse(now) < Date.parse(plan.deliverAfter)) throw new DeferredCommandError(plan.deliverAfter);
const listing = await db.queryOne<MatchAlertListing>(
    "SELECT apartment_type, area_label, rent_minor_units, rent_period, rent_periods_due_upfront, fees_confirmed, rental_costs_json, availability_date FROM homes_listings WHERE id = $1 AND tenant_id = $2",
    [current.listingId, command.tenantId],
  );
if (!listing) throw new Error("Homes match listing is unavailable before delivery.");
const delivery = await send(current, listing, await matchCostFees(db, current.tenantId, current.listingId));
const deliveredAt = new Date().toISOString();
await db.execute("UPDATE homes_match_alerts SET status = 'delivered', provider_reference_hash = $1, delivered_at = $2, updated_at = $3 WHERE id = $4 AND status = 'pending'", [sha256(delivery.providerMessageId), deliveredAt, deliveredAt, command.payload.alertId]);
await connectionEvent(db, { tenantId: command.tenantId ?? current.tenantId, subjectType: "alert", subjectId: command.payload.alertId, actorId: "homes-worker", eventType: "match_alert_delivered", sourceEventId: command.id, traceId: command.traceId, metadata: { delivered: true }, now: deliveredAt });
return { providerReference: delivery.providerMessageId, response: delivery.rawPayload };
}));
}

export async function queueHomesListerConsentNotification(db: AppDatabase, input: {
  tenantId: string; matchId: string; interestId: string; listerParticipantId: string; routeId: string;
  channelAddress: { businessAccountId: string; phoneNumberId: string }; sourceEventId: string; traceId: string;
}): Promise<string> {
  const phone = await participantPhone(db, input.tenantId, input.listerParticipantId);
  const queued = await enqueueOutboxCommand<HomesDomainNotificationCommandPayload>(db, {
    tenantId: input.tenantId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
    aggregateType: "homes_match", aggregateId: input.matchId, payload: { kind: "lister_consent", matchId: input.matchId, interestId: input.interestId,
      listerParticipantId: input.listerParticipantId, routeId: input.routeId, channelAddress: { ...input.channelAddress, routeId: input.routeId }, toPhoneNumber: phone },
    idempotencyKey: `homes-lister-consent:${input.interestId}`, orderingSequence: 0, provider: "meta", traceId: input.traceId,
  });
  return queued.command.id;
}

type HomesIntroductionDelivery = {
  tenantId: string; routeId: string; channelAddress: { businessAccountId: string; phoneNumberId: string }; traceId: string;
};

class HomesIntroductionDeliveryDenied extends Error {
  constructor(readonly reason: DisclosureDenialReason) { super(reason); }
}

export async function confirmAndQueueHomesIntroduction(
  db: AppDatabase,
  input: Parameters<typeof confirmHomesListerConsent>[1],
  delivery: Pick<HomesIntroductionDelivery, "routeId"> & { channelAddress?: HomesIntroductionDelivery["channelAddress"] },
) {
  try {
    const value = await db.transaction(async (tx) => {
      let introductionId: string;
      try {
        ({ introductionId } = await confirmHomesListerConsent(tx, input));
      } catch (error) {
        if (!(error instanceof PlatformDomainConfirmationError) || error.code !== "not_open") throw error;
        const confirmation = await readBoundDomainConfirmation(tx, CONSENT_CONFIRMATION, {
          tenantId: input.tenantId, token: input.token, actorId: input.actorId,
          subjectId: input.interestId, sessionId: input.conversationIdentity,
        });
        const result = confirmation.result as { introductionId?: unknown } | undefined;
        if (confirmation.status !== "completed" || typeof result?.introductionId !== "string") throw error;
        const existing = await tx.queryOne<{ id: string }>(
          `SELECT id FROM homes_introductions WHERE tenant_id = $1 AND id = $2 AND match_id = $3
             AND interest_id = $4 AND lister_participant_id = $5 AND status = 'introduced' AND disclosure_revoked_at IS NULL`,
          [input.tenantId, result.introductionId, input.matchId, input.interestId, input.listerParticipantId],
        );
        if (!existing) throw error;
        return { introductionId: existing.id, replayed: true };
      }
      if (!delivery.channelAddress) throw new HomesIntroductionDeliveryDenied("recipient_unavailable");
      await enqueueHomesIntroductionNotifications(tx, {
        routeId: delivery.routeId, channelAddress: delivery.channelAddress,
        tenantId: input.tenantId, traceId: input.traceId, introductionId,
      });
      return { introductionId, replayed: false };
    }, { requireTopLevel: true });
    return { allowed: true as const, value };
  } catch (error) {
    if (!(error instanceof HomesIntroductionDeliveryDenied)) throw error;
    return await refuseExternalContentAction(db, input.traceId, { event: "outbound_pii_guard_triggered", reason: error.reason });
  }
}

async function enqueueHomesIntroductionNotifications(db: AppDatabase, input: HomesIntroductionDelivery & { introductionId: string }) {
  const { tenantId, introductionId } = input;
  const introduction = await readHomesIntroductionDisclosure(db, tenantId, introductionId);
  if (!introduction) throw new HomesIntroductionDeliveryDenied("introduction_unavailable");
  const [seeker, lister] = await readHomesIntroductionPeople(db, tenantId, introduction);
  if (!seeker || !lister) throw new HomesIntroductionDeliveryDenied("unresolved_subject");
  const pairs = [[seeker, lister], [lister, seeker]] as const;
  const notifications: { recipient: typeof seeker; allowContact: boolean }[] = [];

  for (const [recipient, owner] of pairs) {
    const settings = await readHomesPrivacySettings(db, { tenantId, participantId: owner.id });
    const fieldVisible = homesContactVisible({ introduced: true, contactVisibleAfterIntroduction: settings.contactVisibleAfterIntroduction });
    const purpose = "homes_introduction";
    const decision = await guardOutboundDisclosure(db, {
      eventId: input.traceId, purpose,
      grant: { recordId: introductionId, tenantId, purpose, owner: owner.subjectKey, recipient: recipient.subjectKey, expiresAt: null },
      recipient: { tenantId, subjectKey: recipient.subjectKey },
      fields: fieldVisible ? [{ tenantId, subjectKey: owner.subjectKey, kind: "phone" }] : [],
    });
    if (!decision.allowed) throw new HomesIntroductionDeliveryDenied(decision.reason);
    notifications.push({ recipient, allowContact: decision.fields.length > 0 });
  }

  // Both disclosure decisions are settled before inserting either recipient's job.
  for (const { recipient, allowContact } of notifications) {
    await enqueueOutboxCommand<HomesDomainNotificationCommandPayload>(db, {
      tenantId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
      aggregateType: "homes_match", aggregateId: introduction.match_id, payload: { kind: "introduction", introductionId,
        recipientParticipantId: recipient.id, allowContact, routeId: input.routeId, channelAddress: { ...input.channelAddress, routeId: input.routeId } },
      idempotencyKey: `homes-introduction:${introductionId}:${recipient.id}`, orderingSequence: 1, provider: "meta", traceId: input.traceId,
    });
  }
}

export async function declineHomesMatch(db: AppDatabase, input: { tenantId: string; matchId: string; seekerParticipantId: string; sourceEventId: string; traceId: string; now?: string }): Promise<void> {
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute("UPDATE homes_matches SET status = 'declined', updated_at = $1 WHERE id = $2 AND tenant_id = $3 AND seeker_participant_id = $4 AND status = 'eligible'", [now, input.matchId, input.tenantId, input.seekerParticipantId]);
  if (Number(changed.changes) !== 1) throw new Error("Homes match is not available to decline.");
  await connectionEvent(db, { tenantId: input.tenantId, subjectType: "match", subjectId: input.matchId, actorId: input.seekerParticipantId, eventType: "match_declined", sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: {}, now });
}

export async function declineHomesIntroduction(db: AppDatabase, input: { tenantId: string; matchId: string; listerParticipantId: string; sourceEventId: string; traceId: string; now?: string }): Promise<void> {
  await db.transaction(async (transaction) => {
    const now = input.now ?? new Date().toISOString();
    await transaction.queryOne("SELECT id FROM homes_interests WHERE tenant_id = $1 AND match_id = $2 FOR UPDATE", [input.tenantId, input.matchId]);
    const changed = await transaction.execute("UPDATE homes_matches SET status = 'declined', updated_at = $1 WHERE id = $2 AND tenant_id = $3 AND lister_participant_id = $4 AND status = 'interested'", [now, input.matchId, input.tenantId, input.listerParticipantId]);
    if (Number(changed.changes) !== 1) throw new Error("Homes introduction is not available to decline.");
    await transaction.execute("UPDATE homes_interests SET status = 'declined', updated_at = $1 WHERE tenant_id = $2 AND match_id = $3 AND status = 'expressed'", [now, input.tenantId, input.matchId]);
    await connectionEvent(transaction, { tenantId: input.tenantId, subjectType: "match", subjectId: input.matchId, actorId: input.listerParticipantId, eventType: "introduction_declined", sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: {}, now });
  });
}

export async function withdrawHomesInterest(db: AppDatabase, input: { tenantId: string; interestId: string; seekerParticipantId: string; sourceEventId: string; traceId: string; now?: string }): Promise<void> {
  await db.transaction(async (transaction) => {
    const now = input.now ?? new Date().toISOString();
    const interest = await transaction.queryOne<{ match_id: string; status: string }>("SELECT match_id, status FROM homes_interests WHERE id = $1 AND tenant_id = $2 AND seeker_participant_id = $3 FOR UPDATE", [input.interestId, input.tenantId, input.seekerParticipantId]);
    if (!interest || !["review", "expressed"].includes(interest.status)) throw new Error("Homes interest is not available to withdraw.");
    const introduction = await transaction.queryOne("SELECT id FROM homes_introductions WHERE tenant_id = $1 AND match_id = $2", [input.tenantId, interest.match_id]);
    if (introduction) throw new Error("An introduced Homes interest cannot be withdrawn.");
    await transaction.execute("UPDATE homes_interests SET status = 'withdrawn', updated_at = $1 WHERE id = $2 AND tenant_id = $3", [now, input.interestId, input.tenantId]);
    await transaction.execute("UPDATE homes_matches SET status = 'declined', updated_at = $1 WHERE id = $2 AND tenant_id = $3 AND status IN ('eligible','interested')", [now, interest.match_id, input.tenantId]);
    await connectionEvent(transaction, { tenantId: input.tenantId, subjectType: "interest", subjectId: input.interestId, actorId: input.seekerParticipantId, eventType: "interest_withdrawn", sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: {}, now });
  });
}

export async function stageHomesInterest(db: AppDatabase, input: {
  tenantId: string; matchId: string; seekerParticipantId: string; actorId: string; conversationIdentity: string; sourceEventId: string; traceId: string; expiresAt: string; now?: string;
}): Promise<{ interestId: string; summary: string; token: string }> {
  const now = input.now ?? new Date().toISOString();
  const match = await currentMatchEligibility(db, input.matchId, now);
  if (!match || match.seekerParticipantId !== input.seekerParticipantId || match.status !== "eligible") throw new Error("Homes interest requires a current eligible match owned by this searcher.");
  const reviewDigest = sha256([match.id, match.listingId, match.listingVersion, match.subscriptionId, match.subscriptionVersion, match.eligibilityDigest, input.seekerParticipantId].join(":"));
  let interest = await db.queryOne<{ id: string }>("SELECT id FROM homes_interests WHERE tenant_id = $1 AND match_id = $2 AND seeker_participant_id = $3", [input.tenantId, match.id, input.seekerParticipantId]);
  if (!interest) {
    interest = { id: randomUUID() };
    await db.execute(`INSERT INTO homes_interests (id, tenant_id, match_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, status, review_digest, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'review', $9, $10, $11)`, [interest.id, input.tenantId, match.id, match.listingId, match.listingVersion, match.subscriptionId, match.subscriptionVersion, input.seekerParticipantId, reviewDigest, now, now]);
  }
  const costsListing = await db.queryOne<ListingRow>("SELECT * FROM homes_listings WHERE tenant_id=$1 AND id=$2", [input.tenantId, match.listingId]);
  const costSummary = costsListing ? homesCostBreakdown(costListing(costsListing), await matchCostFees(db, input.tenantId, match.listingId)).lines.join("\n") : "Total package not confirmed";
  const summary = costSummary + "\n\n" + `Request an introduction for this ${match.reasons.join(", ")} match. Your contact is shared only if the person who listed this apartment also consents.`;
  const open = await findOpenDomainConfirmation(db, INTEREST_CONFIRMATION, { tenantId: input.tenantId, actorId: input.actorId, subjectId: interest.id, sessionId: input.conversationIdentity, actionType: "express_interest" });
  if (open && open.confirmation.expiresAt > now && open.confirmation.payload.eligibilityDigest === match.eligibilityDigest) return { interestId: interest.id, summary: open.confirmation.displayedSummary, token: open.token };
  const confirmation = await createDomainConfirmation(db, INTEREST_CONFIRMATION, {
    tenantId: input.tenantId, actionType: "express_interest", actorId: input.actorId, subjectType: "homes_interest", subjectId: interest.id,
    sessionId: input.conversationIdentity, payload: { matchId: match.id, listingId: match.listingId, listingVersion: match.listingVersion, subscriptionId: match.subscriptionId, subscriptionVersion: match.subscriptionVersion, seekerParticipantId: input.seekerParticipantId, eligibilityDigest: match.eligibilityDigest },
    displayedSummary: summary, expiresAt: input.expiresAt, idempotencyKey: `homes-interest:${interest.id}:${reviewDigest}:${input.sourceEventId}`, now,
  });
  return { interestId: interest.id, summary, token: confirmation.token };
}

export async function confirmHomesInterest(db: AppDatabase, input: {
  tenantId: string; interestId: string; seekerParticipantId: string; actorId: string; conversationIdentity: string; token: string; confirmationEventId: string; traceId: string; now?: string;
}): Promise<{ interestId: string; matchId: string; listerParticipantId: string }> {
  return await db.transaction(async (transaction) => {
    await lockInterestCostDisclosure(transaction, input.tenantId, input.interestId);
    const now = input.now ?? new Date().toISOString();
    const confirmation = await claimDomainConfirmation(transaction, INTEREST_CONFIRMATION, { tenantId: input.tenantId, token: input.token, actorId: input.actorId, subjectId: input.interestId, sessionId: input.conversationIdentity, confirmationEventId: input.confirmationEventId, now });
    const match = await currentMatchEligibility(transaction, confirmation.payload.matchId, now);
    if (!match || match.status !== "eligible" || match.seekerParticipantId !== input.seekerParticipantId || match.listingVersion !== confirmation.payload.listingVersion || match.subscriptionVersion !== confirmation.payload.subscriptionVersion || match.eligibilityDigest !== confirmation.payload.eligibilityDigest) throw new Error("Homes match changed after interest review.");
    const changed = await transaction.execute("UPDATE homes_interests SET status = 'expressed', expressed_at = $1, updated_at = $2 WHERE id = $3 AND tenant_id = $4 AND status = 'review' AND seeker_participant_id = $5", [now, now, input.interestId, input.tenantId, input.seekerParticipantId]);
    if (Number(changed.changes) !== 1) throw new Error("Homes interest is no longer open.");
    await transaction.execute("UPDATE homes_matches SET status = 'interested', updated_at = $1 WHERE id = $2 AND status = 'eligible'", [now, match.id]);
    await transaction.execute(`INSERT INTO homes_introduction_consents (id, tenant_id, match_id, interest_id, participant_id, party, status, match_digest, consented_at, source_event_id, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'seeker', 'consented', $6, $7, $8, $9, $10) ON CONFLICT (tenant_id, match_id, party) DO NOTHING`, [randomUUID(), input.tenantId, match.id, input.interestId, input.seekerParticipantId, match.eligibilityDigest, now, input.confirmationEventId, now, now]);
    await completeDomainConfirmation(transaction, INTEREST_CONFIRMATION, { tenantId: input.tenantId, id: confirmation.id, result: { interestId: input.interestId, status: "expressed" }, now });
    await connectionEvent(transaction, { tenantId: input.tenantId, subjectType: "interest", subjectId: input.interestId, actorId: input.actorId, eventType: "interest_expressed", sourceEventId: input.confirmationEventId, traceId: input.traceId, metadata: { currentMatch: true }, now });
    return { interestId: input.interestId, matchId: match.id, listerParticipantId: match.listerParticipantId };
  });
}

export async function stageHomesListerConsent(db: AppDatabase, input: {
  tenantId: string; matchId: string; interestId: string; listerParticipantId: string; actorId: string; conversationIdentity: string; sourceEventId?: string; expiresAt: string; now?: string;
}): Promise<{ summary: string; token: string }> {
  const now = input.now ?? new Date().toISOString();
  const match = await getMatch(db, input.matchId);
  const interest = await db.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1 AND tenant_id = $2 AND match_id = $3", [input.interestId, input.tenantId, match.id]);
  if (!interest || interest.status !== "expressed" || match.status !== "interested" || match.listerParticipantId !== input.listerParticipantId || !(await currentMatchEligibility(db, match.id, now, true))) throw new Error("Homes introduction consent requires a current expressed interest for this lister.");
  const summary = `A qualified searcher asked to connect about your listing. Share both WhatsApp numbers with each other? The workflow ends after introduction.`;
  const open = await findOpenDomainConfirmation(db, CONSENT_CONFIRMATION, { tenantId: input.tenantId, actorId: input.actorId, subjectId: input.interestId, sessionId: input.conversationIdentity, actionType: "consent_introduction" });
  if (open && open.confirmation.expiresAt > now && open.confirmation.payload.eligibilityDigest === match.eligibilityDigest) return { summary: open.confirmation.displayedSummary, token: open.token };
  const confirmation = await createDomainConfirmation(db, CONSENT_CONFIRMATION, {
    tenantId: input.tenantId, actionType: "consent_introduction", actorId: input.actorId, subjectType: "homes_interest", subjectId: input.interestId,
    sessionId: input.conversationIdentity, payload: { matchId: match.id, interestId: input.interestId, listingId: match.listingId, listingVersion: match.listingVersion, listerParticipantId: input.listerParticipantId, eligibilityDigest: match.eligibilityDigest },
    displayedSummary: summary, expiresAt: input.expiresAt, idempotencyKey: `homes-lister-consent:${input.interestId}:${match.eligibilityDigest}:${input.sourceEventId ?? input.expiresAt}`, now,
  });
  return { summary, token: confirmation.token };
}

export async function confirmHomesListerConsent(db: AppDatabase, input: {
  tenantId: string; matchId: string; interestId: string; listerParticipantId: string; actorId: string; conversationIdentity: string; token: string; confirmationEventId: string; traceId: string; now?: string;
}): Promise<{ introductionId: string; seekerPhone: string; listerPhone: string }> {
  return await db.transaction(async (transaction) => {
    const interestState = await lockInterestCostDisclosure(transaction, input.tenantId, input.interestId);
    const now = input.now ?? new Date().toISOString();
    const confirmation = await claimDomainConfirmation(transaction, CONSENT_CONFIRMATION, { tenantId: input.tenantId, token: input.token, actorId: input.actorId, subjectId: input.interestId, sessionId: input.conversationIdentity, confirmationEventId: input.confirmationEventId, now });
    if (!interestState || interestState.status !== "expressed" || interestState.match_id !== input.matchId) throw new Error("Homes interest is no longer open.");
    const match = await currentMatchEligibility(transaction, input.matchId, now, true);
    if (!match || match.status !== "interested" || match.id !== confirmation.payload.matchId || match.listingVersion !== confirmation.payload.listingVersion || match.eligibilityDigest !== confirmation.payload.eligibilityDigest || match.listerParticipantId !== input.listerParticipantId) throw new Error("Homes match changed before introduction consent.");
    const seekerConsent = await transaction.queryOne<{ status: string }>("SELECT status FROM homes_introduction_consents WHERE tenant_id = $1 AND match_id = $2 AND party = 'seeker'", [input.tenantId, match.id]);
    if (seekerConsent?.status !== "consented") throw new Error("The searcher has not consented to this introduction.");
    await transaction.execute(`INSERT INTO homes_introduction_consents (id, tenant_id, match_id, interest_id, participant_id, party, status, match_digest, consented_at, source_event_id, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'lister', 'consented', $6, $7, $8, $9, $10) ON CONFLICT (tenant_id, match_id, party) DO NOTHING`, [randomUUID(), input.tenantId, match.id, input.interestId, input.listerParticipantId, match.eligibilityDigest, now, input.confirmationEventId, now, now]);
    const introductionDigest = sha256([input.tenantId, match.id, input.interestId, match.seekerParticipantId, match.listerParticipantId, match.eligibilityDigest].join(":"));
    let introduction = await transaction.queryOne<{ id: string }>("SELECT id FROM homes_introductions WHERE tenant_id = $1 AND match_id = $2", [input.tenantId, match.id]);
    if (!introduction) {
      introduction = { id: randomUUID() };
      await transaction.execute(`INSERT INTO homes_introductions (id, tenant_id, match_id, interest_id, listing_id, subscription_id, seeker_participant_id, lister_participant_id, status, introduction_digest, introduced_at, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'introduced', $9, $10, $11)`, [introduction.id, input.tenantId, match.id, input.interestId, match.listingId, match.subscriptionId, match.seekerParticipantId, match.listerParticipantId, introductionDigest, now, now]);
      await transaction.execute("UPDATE homes_matches SET status = 'introduced', updated_at = $1 WHERE id = $2", [now, match.id]);
    }
    await completeDomainConfirmation(transaction, CONSENT_CONFIRMATION, { tenantId: input.tenantId, id: confirmation.id, result: { introductionId: introduction.id, status: "introduced" }, now });
    const phones = await transaction.query<{ id: string; canonical_phone: string }>("SELECT id, canonical_phone FROM homes_participants WHERE id IN ($1, $2)", [match.seekerParticipantId, match.listerParticipantId]);
    const seekerPhone = phones.find((row) => row.id === match.seekerParticipantId)?.canonical_phone;
    const listerPhone = phones.find((row) => row.id === match.listerParticipantId)?.canonical_phone;
    if (!seekerPhone || !listerPhone) throw new Error("Homes introduction contacts are unavailable.");
    await connectionEvent(transaction, { tenantId: input.tenantId, subjectType: "introduction", subjectId: introduction.id, actorId: input.actorId, eventType: "mutual_consent_introduction_created", sourceEventId: input.confirmationEventId, traceId: input.traceId, metadata: { terminalOutcome: true }, now });
    return { introductionId: introduction.id, seekerPhone, listerPhone };
  });
}

async function lockInterestCostDisclosure(db: AppDatabase, tenantId: string, interestId: string) {
  const interest = await db.queryOne<{ status: string; match_id: string }>("SELECT status, match_id FROM homes_interests WHERE id = $1 AND tenant_id = $2 FOR UPDATE", [interestId, tenantId]);
  await db.queryOne(`SELECT l.id FROM homes_listings l JOIN homes_interests i ON i.listing_id=l.id AND i.tenant_id=l.tenant_id
    WHERE i.id=$1 AND i.tenant_id=$2 FOR SHARE OF l`, [interestId, tenantId]);
  return interest;
}

export async function homesMetrics(db: AppDatabase, tenantId: string): Promise<Record<string, number | null>> {
  const scalar = async (sql: string): Promise<number | null> => {
    const value = (await db.queryOne<{ value: string | number | null }>(sql, [tenantId]))?.value;
    return value === null || value === undefined ? null : Number(value);
  };
  return {
    listingsWithCanonicalCoordinates: await scalar("SELECT COUNT(*) AS value FROM homes_listings WHERE tenant_id = $1 AND latitude IS NOT NULL AND longitude IS NOT NULL"),
    listingsWithExteriorMedia: await scalar("SELECT COUNT(DISTINCT listing_id) AS value FROM homes_listing_media WHERE tenant_id = $1 AND classification IN ('exterior','surroundings') AND status = 'approved'"),
    qualifiedMatches: await scalar("SELECT COUNT(*) AS value FROM homes_matches WHERE tenant_id = $1"),
    deliveredAlerts: await scalar("SELECT COUNT(*) AS value FROM homes_match_alerts WHERE tenant_id = $1 AND status = 'delivered'"),
    interests: await scalar("SELECT COUNT(*) AS value FROM homes_interests WHERE tenant_id = $1 AND status = 'expressed'"),
    introductions: await scalar("SELECT COUNT(*) AS value FROM homes_introductions WHERE tenant_id = $1"),
    notificationOptOuts: await scalar("SELECT COUNT(*) AS value FROM homes_search_events WHERE tenant_id = $1 AND event_type IN ('search_paused','search_deleted','search_expired')"),
    abuseReports: await scalar("SELECT COUNT(*) AS value FROM homes_listing_reports WHERE tenant_id = $1"),
    listingCompletionSecondsAverage: await scalar("SELECT AVG(EXTRACT(EPOCH FROM (published_at::timestamptz - created_at::timestamptz))) AS value FROM homes_listings WHERE tenant_id = $1 AND published_at IS NOT NULL"),
    publicationToFirstInterestSecondsAverage: await scalar(`SELECT AVG(EXTRACT(EPOCH FROM (first_interest.expressed_at::timestamptz - listings.published_at::timestamptz))) AS value
      FROM homes_listings listings JOIN LATERAL (
        SELECT MIN(interests.expressed_at) AS expressed_at FROM homes_interests interests WHERE interests.tenant_id = listings.tenant_id AND interests.listing_id = listings.id AND interests.expressed_at IS NOT NULL
      ) first_interest ON first_interest.expressed_at IS NOT NULL WHERE listings.tenant_id = $1 AND listings.published_at IS NOT NULL`),
    qualifiedMatchRate: await scalar("SELECT CASE WHEN COUNT(DISTINCT subscription_id) = 0 THEN 0 ELSE COUNT(*)::numeric / COUNT(DISTINCT subscription_id) END AS value FROM homes_matches WHERE tenant_id = $1"),
    alertToInterestRate: await scalar(`SELECT CASE WHEN delivered.value = 0 THEN 0 ELSE interested.value::numeric / delivered.value END AS value FROM
      (SELECT COUNT(*) AS value FROM homes_match_alerts WHERE tenant_id = $1 AND status = 'delivered') delivered,
      (SELECT COUNT(*) AS value FROM homes_interests WHERE tenant_id = $1 AND status = 'expressed') interested`),
    introductionRate: await scalar(`SELECT CASE WHEN interested.value = 0 THEN 0 ELSE introduced.value::numeric / interested.value END AS value FROM
      (SELECT COUNT(*) AS value FROM homes_interests WHERE tenant_id = $1 AND status = 'expressed') interested,
      (SELECT COUNT(*) AS value FROM homes_introductions WHERE tenant_id = $1) introduced`),
    duplicateOrAbuseRate: await scalar(`SELECT CASE WHEN listings.value = 0 THEN 0 ELSE reports.value::numeric / listings.value END AS value FROM
      (SELECT COUNT(*) AS value FROM homes_listings WHERE tenant_id = $1) listings,
      (SELECT COUNT(*) AS value FROM homes_listing_reports WHERE tenant_id = $1) reports`),
    notificationOptOutRate: await scalar(`SELECT CASE WHEN activated.value = 0 THEN 0 ELSE opted_out.value::numeric / activated.value END AS value FROM
      (SELECT COUNT(*) AS value FROM homes_search_events WHERE tenant_id = $1 AND event_type = 'search_activated') activated,
      (SELECT COUNT(*) AS value FROM homes_search_events WHERE tenant_id = $1 AND event_type IN ('search_paused','search_deleted','search_expired')) opted_out`),
  };
}

/** The homes that this version of a travel-limited search already matched in their present version. */
async function homesWithCurrentMatch(db: AppDatabase, search: SearchRow, listings: ListingRow[]): Promise<Set<string>> {
  if (!search.id || search.desired_travel_minutes === null) return new Set();
  const versions = new Map(listings.map((listing) => [listing.id, listing.version]));
  const matches = await db.query<{ listing_id: string; listing_version: number }>(`SELECT listing_id, listing_version FROM homes_matches
    WHERE tenant_id = $1 AND subscription_id = $2 AND subscription_version = $3 AND listing_id = ANY($4::text[]) AND status IN ('eligible','interested')`,
    [search.tenant_id, search.id, search.version, [...versions.keys()]]);
  return new Set(matches.filter((match) => match.listing_version === versions.get(match.listing_id)).map((match) => match.listing_id));
}

/** Read-only discovery uses the same criteria and cost rules without creating matches or alerts. */
export async function findHomesRequestedListings(db: AppDatabase, input: { tenantId: string; criteria: Partial<HomesSearchSubscription>; now?: string; limit?: number; sort?: "newest" | "rent_asc" }): Promise<string[]> {
  const now = input.now ?? new Date().toISOString();
  const c = input.criteria;
  const search: SearchRow = {
    id: c.id ?? "", tenant_id: input.tenantId, participant_id: c.participantId ?? "", conversation_identity: "", source_route_id: "", status: "draft",
    apartment_type: c.apartmentType ?? null, area_label: c.areaLabel ?? null, reference_latitude: c.referenceLatitude ?? null, reference_longitude: c.referenceLongitude ?? null,
    hard_requirements: c.hardRequirements ?? null, preferences: c.preferences ?? null, max_rent_minor_units: c.maxRentMinorUnits ?? null, max_rent_period: c.maxRentPeriod ?? null,
    max_upfront_minor_units: c.maxUpfrontMinorUnits ?? null, fee_treatment: c.feeTreatment ?? "rent_only", allow_incomplete_costs: c.allowIncompleteCosts ?? true,
    move_in_start: c.moveInStart ?? null, move_in_end: c.moveInEnd ?? null, max_distance_km: c.maxDistanceKm ?? null, desired_travel_minutes: c.desiredTravelMinutes ?? null,
    travel_mode: c.travelMode ?? null, notification_preference: null, notification_consent: false, version: c.version ?? 1, expires_at: null, created_at: now, updated_at: c.updatedAt ?? now,
  };
  const annualRent = "(rent_minor_units * CASE WHEN rent_period='monthly' THEN 12 ELSE 1 END)";
  const sort = input.sort === "rent_asc" ? { value: annualRent, direction: "ASC", comparison: ">", type: "bigint" } : { value: "published_at", direction: "DESC", comparison: "<", type: "text" };
  const { rentMaximum } = rentalBudgetLimits({ maxRentMinorUnits: c.maxRentMinorUnits, maxUpfrontMinorUnits: c.maxUpfrontMinorUnits, feeTreatment: c.feeTreatment });
  const annualMaximum = rentMaximum === undefined ? undefined : rentMaximum * (c.maxRentPeriod === "monthly" ? 12 : 1);
  if (annualMaximum !== undefined && (!c.maxRentPeriod || !Number.isSafeInteger(annualMaximum))) return [];
  let cursor: { value: string | number; id: string } | undefined;
  const ids: string[] = [];
  while (true) {
    const rows = await db.query<ListingRow & { browse_sort: string | number }>(`SELECT *,${sort.value} AS browse_sort FROM homes_listings
      WHERE tenant_id=$1 AND status='published' AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at>$2)
      AND rent_minor_units>0 AND rent_period IN ('monthly','annual') AND availability_date IS NOT NULL
      AND ($3::${sort.type} IS NULL OR ${sort.value}${sort.comparison}$3::${sort.type} OR (${sort.value}=$3::${sort.type} AND id>$4))
      AND ($5::text IS NULL OR availability_date<=$5) AND ($6::bigint IS NULL OR ${annualRent}<=$6)
      ORDER BY ${sort.value} ${sort.direction},id LIMIT 100`, [input.tenantId, now, cursor?.value ?? null, cursor?.id ?? null, c.moveInEnd ?? c.moveInStart ?? null, annualMaximum ?? null]);
    if (!rows.length) break;
    const fees = await matchCostFeesBatch(db, input.tenantId, rows.map(row => row.id));
    const matched = await homesWithCurrentMatch(db, search, rows);
    for (const listing of rows) {
      // The travel time of a match was checked when it was made. It expires after minutes, the match does not.
      const rules = matched.has(listing.id) ? { ...search, desired_travel_minutes: null } : search;
      if ((await matchDecision(db, listing, fees.get(listing.id) ?? [], rules, now, true)).eligible) ids.push(listing.id);
      if (ids.length >= (input.limit ?? 30)) return ids;
    }
    if (rows.length < 100) break;
    const last = rows[rows.length - 1]!;
    cursor = { value: last.browse_sort, id: last.id };
  }
  return ids;
}

async function matchDecision(db: AppDatabase, listing: ListingRow, fees: HomesCostFee[], search: SearchRow, now: string, browsing = false): Promise<{ eligible: boolean; reasons: string[]; annualTotal: number; distanceKm?: number; travelEvidenceId?: string }> {
  const annualRent = Number(listing.rent_minor_units ?? 0) * (listing.rent_period === "monthly" ? 12 : 1);
  const { packageMaximum, rentMaximum } = rentalBudgetLimits({ maxRentMinorUnits: search.max_rent_minor_units === null ? undefined : Number(search.max_rent_minor_units), maxUpfrontMinorUnits: search.max_upfront_minor_units === null ? undefined : Number(search.max_upfront_minor_units), feeTreatment: search.fee_treatment ?? undefined });
  const annualMaximum = rentMaximum === undefined ? undefined : rentMaximum * (search.max_rent_period === "monthly" ? 12 : 1);
  const costs = homesCostBreakdown(costListing(listing), fees);
  const annualTotal = annualRent;
  const reject = { eligible: false, reasons: [], annualTotal };
  if(search.hard_requirements) return reject; // Unconfirmed extra must-haves need staff sourcing, never silent weakening.
  if (!costs.complete && (!search.allow_incomplete_costs || (browsing && packageMaximum !== undefined))) return reject;
  if (packageMaximum !== undefined && costs.knownUpfrontMinorUnits > packageMaximum) return reject;
  if (!listing.rent_period || !Number.isSafeInteger(annualTotal) || annualTotal <= 0 || ((!browsing || search.apartment_type) && !sameApartmentType(listing.apartment_type, search.apartment_type))) return reject;
  if (annualMaximum !== undefined && (!search.max_rent_period || !Number.isSafeInteger(annualMaximum) || annualRent > annualMaximum)) return reject;

  if (!browsing && annualMaximum === undefined && packageMaximum === undefined) return reject;
  const availableBy = search.move_in_end ?? search.move_in_start;
  if (!listing.availability_date || (!browsing && !availableBy) || (availableBy && listing.availability_date > availableBy)) return { eligible: false, reasons: [], annualTotal };
  let distanceKm: number | undefined;
  if (search.reference_latitude !== null && search.reference_longitude !== null && listing.latitude !== null && listing.longitude !== null) {
    distanceKm = haversine(Number(listing.latitude), Number(listing.longitude), Number(search.reference_latitude), Number(search.reference_longitude));
    if (search.max_distance_km !== null && distanceKm > Number(search.max_distance_km)) return { eligible: false, reasons: [], annualTotal, distanceKm };
  } else if ((!browsing || search.area_label) && !sameArea(publicHomesAreaLabel(listing.area_label) ?? null, search.area_label)) return { eligible: false, reasons: [], annualTotal };
  let travelEvidenceId: string | undefined;
  if (search.desired_travel_minutes !== null) {
    const evidence = await db.queryOne<{ id: string; duration_minutes: number }>(`SELECT id, duration_minutes FROM homes_travel_evidence WHERE tenant_id = $1 AND listing_id = $2 AND subscription_id = $3 AND travel_mode = $4 AND fresh_until > $5 AND observed_at >= $6 AND observed_at >= $7 ORDER BY observed_at DESC, id DESC LIMIT 1`, [search.tenant_id, listing.id, search.id, search.travel_mode, now, search.updated_at, listing.updated_at]);
    if (!evidence || evidence.duration_minutes > search.desired_travel_minutes) return { eligible: false, reasons: [], annualTotal, distanceKm };
    travelEvidenceId = evidence.id;
  }
  return { eligible: true, annualTotal, distanceKm, travelEvidenceId, reasons: ["apartment type", ...(!costs.complete ? ["Possible match: Total package not confirmed; lister must confirm missing charges"] : []), ...(annualMaximum !== undefined ? [search.fee_treatment === "rent_plus_disclosed_fees" ? "Total package limit" : "rent limit"] : []), ...(search.max_upfront_minor_units !== null ? ["Total package limit"] : []), "availability", ...(distanceKm !== undefined ? ["straight-line distance"] : ["area"]), ...(travelEvidenceId ? ["fresh provider travel evidence"] : [])] };
}

async function upsertMatch(db: AppDatabase, listing: ListingRow, search: SearchRow, decision: { reasons: string[]; annualTotal: number; distanceKm?: number; travelEvidenceId?: string }, now: string): Promise<HomesMatch> {
  const digest = sha256(JSON.stringify({ listingId: listing.id, listingVersion: listing.version, subscriptionId: search.id, subscriptionVersion: search.version, annualTotal: decision.annualTotal, distanceKm: decision.distanceKm, travelEvidenceId: decision.travelEvidenceId, reasons: decision.reasons }));
  let row = await db.queryOne<MatchRow>("SELECT * FROM homes_matches WHERE tenant_id = $1 AND listing_id = $2 AND listing_version = $3 AND subscription_id = $4 AND subscription_version = $5", [listing.tenant_id, listing.id, listing.version, search.id, search.version]);
  if (!row) {
    const id = randomUUID();
    await db.execute(`INSERT INTO homes_matches (id, tenant_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, lister_participant_id, status, eligibility_digest, reason_json, annual_total_minor_units, distance_km, distance_evidence_type, travel_evidence_id, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'eligible',$9,$10,$11,$12,$13,$14,$15,$16) ON CONFLICT DO NOTHING`, [id, listing.tenant_id, listing.id, listing.version, search.id, search.version, search.participant_id, listing.owner_participant_id, digest, JSON.stringify(decision.reasons), decision.annualTotal, decision.distanceKm ?? null, decision.distanceKm !== undefined ? "great_circle" : null, decision.travelEvidenceId ?? null, now, now]);
    row = await db.queryOne<MatchRow>("SELECT * FROM homes_matches WHERE tenant_id = $1 AND listing_id = $2 AND listing_version = $3 AND subscription_id = $4 AND subscription_version = $5", [listing.tenant_id, listing.id, listing.version, search.id, search.version]);
  }
  if (!row) throw new Error("Homes match creation did not converge.");
  return mapMatch(row);
}

// The paid urgency benefits are a rollout. Off means the alert path behaves
// exactly as it did before passes existed: no wait, standard queue order.
// The owning services receive the validated RuntimeEnv flag from their entry
// points. There is deliberately no process.env fallback: a `.env` value is not
// process.env, and a split would silently drop the paid benefit and the wait.
function homesUrgencyAccessRolloutEnabled(explicit?: boolean): boolean {
  return explicit === true;
}

async function queueMatchAlert(db: AppDatabase, match: HomesMatch, search: SearchRow, input: { tenantId: string; routeId: string; channelAddress: { businessAccountId: string; phoneNumberId: string }; sourceEventId: string; traceId: string; urgencyAccessEnabled?: boolean }, now: string): Promise<boolean> {
  return db.withAdvisoryLock(`homes-alert:${input.tenantId}:${search.participant_id}:${match.listingId}:${match.listingVersion}`, async () => {
  const preference = await db.queryOne<{ enabled: boolean }>("SELECT enabled FROM homes_mobile_notification_preferences WHERE tenant_id=$1 AND participant_id=$2 AND kind='match_alert'", [input.tenantId, search.participant_id]);
  if (preference?.enabled === false) return false;
  const prior = await db.queryOne(`SELECT a.id FROM homes_match_alerts a JOIN homes_matches m ON m.id=a.match_id AND m.tenant_id=a.tenant_id
    WHERE a.tenant_id=$1 AND a.recipient_participant_id=$2 AND m.listing_id=$3 AND m.listing_version=$4 AND a.status IN ('pending','reconciling','delivered')`, [input.tenantId, search.participant_id, match.listingId, match.listingVersion]);
  if (prior) return false;
  const phone = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id = $1 AND tenant_id = $2", [search.participant_id, input.tenantId]);
  if (!phone) return false;
  const idempotencyKey = `homes-match-alert:${match.id}:${match.eligibilityDigest}`;
  let alert = await db.queryOne<{ id: string; outbox_command_id: string | null }>("SELECT id, outbox_command_id FROM homes_match_alerts WHERE idempotency_key = $1", [idempotencyKey]);
  if (alert?.outbox_command_id) return false;
  if (!alert) {
    alert = { id: randomUUID(), outbox_command_id: null };
    await db.execute(`INSERT INTO homes_match_alerts (id, tenant_id, match_id, recipient_participant_id, route_id, conversation_identity, eligibility_digest, status, idempotency_key, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10) ON CONFLICT DO NOTHING`, [alert.id, input.tenantId, match.id, search.participant_id, input.routeId, search.conversation_identity, match.eligibilityDigest, idempotencyKey, now, now]);
    alert = await db.queryOne<{ id: string; outbox_command_id: string | null }>("SELECT id, outbox_command_id FROM homes_match_alerts WHERE idempotency_key = $1", [idempotencyKey]);
  }
  if (!alert || alert.outbox_command_id) return false;
  const plan = homesUrgencyAccessRolloutEnabled(input.urgencyAccessEnabled)
    ? await homesAccessAlertDeliveryPlan(db, { tenantId: input.tenantId, participantId: search.participant_id, listedAt: now, now })
    : undefined;
  const queued = await enqueueOutboxCommand<HomesMatchAlertCommandPayload>(db, {
    tenantId: input.tenantId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
    aggregateType: "homes_subscription", aggregateId: search.id, payload: { alertId: alert.id, matchId: match.id, routeId: input.routeId, channelAddress: { ...input.channelAddress, routeId: input.routeId }, toPhoneNumber: phone.canonical_phone },
    idempotencyKey, orderingSequence: 0, priority: plan?.priority ?? 100, notBefore: plan?.deliverAfter ?? now, now, provider: "meta", traceId: input.traceId,
  });
  await db.execute("UPDATE homes_match_alerts SET outbox_command_id = $1, updated_at = $2 WHERE id = $3 AND outbox_command_id IS NULL", [queued.command.id, now, alert.id]);
  await connectionEvent(db, { tenantId: input.tenantId, subjectType: "alert", subjectId: alert.id, actorId: "homes-matcher", eventType: "match_alert_queued", sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: { relevant: true }, now });
  return true;
  });
}

export async function currentMatchEligibility(db: AppDatabase, matchId: string, now: string, allowInterested = false): Promise<HomesMatch | undefined> {
  const row = await db.queryOne<MatchRow & { listing_status: string; listing_expires_at: string | null; search_status: string; consent: boolean; search_expires_at: string | null }>(`SELECT m.*, l.status AS listing_status, l.expires_at AS listing_expires_at, s.status AS search_status, s.notification_consent AS consent, s.expires_at AS search_expires_at
    FROM homes_matches m JOIN homes_listings l ON l.id = m.listing_id JOIN homes_search_subscriptions s ON s.id = m.subscription_id WHERE m.id = $1`, [matchId]);
  if (!row || row.listing_status !== "published" || row.listing_expires_at && row.listing_expires_at <= now || row.search_status !== "active" || !row.consent || row.search_expires_at && row.search_expires_at <= now || row.listing_version !== (await db.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE id = $1", [row.listing_id]))?.version || row.subscription_version !== (await db.queryOne<{ version: number }>("SELECT version FROM homes_search_subscriptions WHERE id = $1", [row.subscription_id]))?.version || (!allowInterested && row.status !== "eligible") || (allowInterested && !["eligible", "interested"].includes(row.status))) return undefined;
  return mapMatch(row);
}
async function getMatch(db: AppDatabase, id: string): Promise<HomesMatch> { const row = await db.queryOne<MatchRow>("SELECT * FROM homes_matches WHERE id = $1", [id]); if (!row) throw new Error("Homes match was not found."); return mapMatch(row); }

export function costListing(listing: Pick<ListingRow, "rent_minor_units" | "rent_period" | "rent_periods_due_upfront" | "fees_confirmed" | "rental_costs_json">) {
  return { rentMinorUnits: listing.rent_minor_units === null ? undefined : Number(listing.rent_minor_units), rentPeriod: listing.rent_period ?? undefined,
    ...(listing.rental_costs_json ? { rentalCosts: JSON.parse(listing.rental_costs_json) } : {}), rentPeriodsDueUpfront: listing.rent_periods_due_upfront ?? undefined, feesConfirmed: listing.fees_confirmed };
}
async function matchCostFees(db: AppDatabase, tenantId: string, listingId: string): Promise<HomesCostFee[]> {
  return (await matchCostFeesBatch(db, tenantId, [listingId])).get(listingId) ?? [];
}
async function matchCostFeesBatch(db: AppDatabase, tenantId: string, listingIds: string[]): Promise<Map<string, HomesCostFee[]>> {
  const rows = await db.query<{ listing_id: string; label: string; amount_minor_units: string | number; cadence: HomesCostFee["cadence"]; due_timing: HomesCostFee["dueTiming"]; refundable: boolean | null; upfront_periods: number | null; source_event_id: string }>(
    "SELECT listing_id, label, amount_minor_units, cadence, due_timing, refundable, upfront_periods, source_event_id FROM homes_listing_fees WHERE tenant_id = $1 AND listing_id = ANY($2) ORDER BY listing_id, label, id", [tenantId, listingIds]);
  const result = new Map<string, HomesCostFee[]>();
  for (const fee of rows) {
    const fees = result.get(fee.listing_id) ?? [];
    fees.push({ label: fee.label, amountMinorUnits: Number(fee.amount_minor_units), cadence: fee.cadence, dueTiming: fee.due_timing,
      ...(fee.refundable !== null ? { refundable: fee.refundable } : {}), ...(fee.upfront_periods !== null ? { periodsDueUpfront: fee.upfront_periods } : {}), sourceEventId: fee.source_event_id });
    result.set(fee.listing_id, fees);
  }
  return result;
}
export async function dispatchHomesListerConsentNotification(db: AppDatabase, command: OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "lister_consent" }>>, send: (match: HomesMatch) => ReturnType<WhatsAppProvider["sendMessage"]>): Promise<{ providerReference: string; response?: unknown }> {
const match = await currentMatchEligibility(db, command.payload.matchId, command.createdAt, true);
const interest = await db.queryOne<{ status: string }>("SELECT status FROM homes_interests WHERE id = $1 AND tenant_id = $2 AND match_id = $3 AND seeker_participant_id = $4", [command.payload.interestId, command.tenantId, command.payload.matchId, match?.seekerParticipantId ?? ""]);
if (!match || match.status !== "interested" || match.listerParticipantId !== command.payload.listerParticipantId || interest?.status !== "expressed") return { providerReference: `homes-consent:${command.payload.interestId}:suppressed` };
const delivery = await send(match);
return { providerReference: delivery.providerMessageId, response: delivery.rawPayload };
}
export async function dispatchHomesMatchMedia(
  db: AppDatabase,
  command: OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "match_media" }>>,
  previewMedia: HomesMediaPreviewPort,
 send: (message: WhatsAppOutboundMessagePayload) => ReturnType<WhatsAppProvider["sendMessage"]>,
  storage: UploadStorage | undefined,
  mediaConfig?: { baseUrl: string; secret: string },
): Promise<{ providerReference: string; response?: unknown }> {
const match = await currentMatchEligibility(db, command.payload.matchId, command.createdAt, true);
const consent = match && await db.queryOne<{ status: string }>("SELECT status FROM homes_introduction_consents WHERE tenant_id = $1 AND match_id = $2 AND participant_id = $3 AND party = 'seeker'", [command.tenantId, match.id, command.payload.seekerParticipantId]);
if (!match || match.status !== "interested" || match.seekerParticipantId !== command.payload.seekerParticipantId || consent?.status !== "consented") {
    return { providerReference: `homes-match-media:${command.payload.mediaId}:suppressed` };
  }
const scope = { tenantId: command.tenantId, participantId: command.payload.seekerParticipantId };
const detail = await homesPropertyDetail(db, scope, match.id, true);
if (!storage) throw new Error("Homes match media delivery requires private storage.");
const env = mediaConfig ? undefined : readEnv();
const secret = mediaConfig?.secret ?? env?.AUTH_SESSION_SECRET;
if (!secret) throw new Error("Homes media secret unavailable.");
const config = { baseUrl: mediaConfig?.baseUrl ?? applicationUrl(env!), secret };
const preview = await previewMedia(db, { tenantId: command.tenantId, sourceEventId: command.id, routeId: command.payload.routeId, uploadStorage: storage, mediaConfig: config }, scope, detail, command.payload.mediaId);
if (!preview.message.mediaUrl || !await homesNativeMediaAllowed(db, new URL(preview.message.mediaUrl), config.secret, command.payload.toPhoneNumber, command.payload.routeId)) {
    return { providerReference: `homes-match-media:${command.payload.mediaId}:suppressed` };
  }
const delivery = await send(preview.message);
return { providerReference: delivery.providerMessageId, response: delivery.rawPayload };
}
export type HomesIntroductionContacts = { toPhoneNumber: string; otherPhoneNumber: string | null };

async function readHomesIntroductionDisclosure(db: AppDatabase, tenantId: string, introductionId: string) {
  return await db.queryOne<{ match_id: string; seeker_participant_id: string; lister_participant_id: string }>(
    `SELECT i.match_id, i.seeker_participant_id, i.lister_participant_id
       FROM homes_introductions i
       JOIN homes_introduction_consents s ON s.tenant_id = i.tenant_id AND s.match_id = i.match_id
         AND s.interest_id = i.interest_id AND s.participant_id = i.seeker_participant_id AND s.party = 'seeker' AND s.status = 'consented'
       JOIN homes_introduction_consents l ON l.tenant_id = i.tenant_id AND l.match_id = i.match_id
         AND l.interest_id = i.interest_id AND l.participant_id = i.lister_participant_id AND l.party = 'lister' AND l.status = 'consented'
         AND l.match_digest = s.match_digest
      WHERE i.id = $1 AND i.tenant_id = $2 AND i.status = 'introduced' AND i.disclosure_revoked_at IS NULL
      FOR SHARE OF i`,
    [introductionId, tenantId],
  );
}

async function readHomesIntroductionPeople(
  db: AppDatabase,
  tenantId: string,
  introduction: { seeker_participant_id: string; lister_participant_id: string },
) {
  const pair = [introduction.seeker_participant_id, introduction.lister_participant_id];
  const people = await db.query<{ id: string; canonical_phone: string; user_id: string | null }>(
    `SELECT id, canonical_phone, user_id FROM homes_participants
      WHERE tenant_id = $1 AND id = ANY($2::text[]) AND erased_at IS NULL AND canonical_phone NOT LIKE 'deleted:%'
      ORDER BY id LIMIT 2 FOR SHARE`,
    [tenantId, pair],
  );
  return pair.map((id) => {
    const person = people.find((row) => row.id === id);
    const subjectKey: DisclosureSubjectKey = person?.user_id ? `user:${person.user_id}` : `homes:${id}`;
    return person && { ...person, subjectKey };
  });
}

export async function dispatchHomesIntroductionNotification(db: AppDatabase, command: OutboxCommand<Extract<HomesDomainNotificationCommandPayload, { kind: "introduction" }>>, send: (contacts: HomesIntroductionContacts) => ReturnType<WhatsAppProvider["sendMessage"]>): Promise<{ providerReference: string; response?: unknown }> {
  const suppressed = { providerReference: `homes-introduction:${command.payload.introductionId}:suppressed` };
  // The introduction and participant locks serialize disclosure with erasure and privacy settings.
  return await db.transaction(async (tx) => {
    const recordDenial = (reason: DisclosureDenialReason) =>
      recordExternalContentDecision(tx, command.id, { event: "outbound_pii_guard_triggered", reason });
    const introduction = await readHomesIntroductionDisclosure(tx, command.tenantId, command.payload.introductionId);
    if (!introduction) {
      await recordDenial("introduction_unavailable");
      return suppressed;
    }
    const people = await readHomesIntroductionPeople(tx, command.tenantId, introduction);
    const recipientId = command.payload.recipientParticipantId;
    const recipient = people.find((person) => person?.id === recipientId);
    const other = people.find((person) => person && person.id !== recipientId);
    if (!recipient || !other || (command.payload.toPhoneNumber !== undefined && command.payload.toPhoneNumber !== recipient.canonical_phone)) {
      await recordDenial("recipient_unavailable");
      return suppressed;
    }
    const settings = await readHomesPrivacySettings(tx, { tenantId: command.tenantId, participantId: other.id });
    const visible = command.payload.allowContact !== false
      && homesContactVisible({ introduced: true, contactVisibleAfterIntroduction: settings.contactVisibleAfterIntroduction });
    if (!visible) await recordDenial("contact_hidden");
    const delivery = await send({ toPhoneNumber: recipient.canonical_phone, otherPhoneNumber: visible ? other.canonical_phone : null });
    return { providerReference: delivery.providerMessageId, ...(visible ? { response: delivery.rawPayload } : {}) };
  });
}
async function participantPhone(db: AppDatabase, tenantId: string, participantId: string): Promise<string> { const row = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id = $1 AND tenant_id = $2", [participantId, tenantId]); if (!row) throw new Error("Homes participant contact is unavailable."); return row.canonical_phone; }
function mapMatch(row: MatchRow): HomesMatch { return { id: row.id, tenantId: row.tenant_id, listingId: row.listing_id, listingVersion: row.listing_version, subscriptionId: row.subscription_id, subscriptionVersion: row.subscription_version, seekerParticipantId: row.seeker_participant_id, listerParticipantId: row.lister_participant_id, status: row.status, eligibilityDigest: row.eligibility_digest, reasons: JSON.parse(row.reason_json) as string[], annualTotalMinorUnits: Number(row.annual_total_minor_units), ...(row.distance_km !== null ? { distanceKm: Number(row.distance_km), distanceEvidenceType: "great_circle" as const } : {}), ...(row.travel_evidence_id ? { travelEvidenceId: row.travel_evidence_id } : {}), createdAt: row.created_at, updatedAt: row.updated_at }; }
function sameApartmentType(left: string | null, right: string | null): boolean {
  const numbers: Record<string, string> = { one: "1", two: "2", three: "3", four: "4" };
  const normalize = (value: string | null) => (value ?? "").toLowerCase()
    .replace(/(\d)\s*[- ]?bed(?:room)?/g, "$1 bedroom")
    .replace(/bed(?:room)?/g, "bedroom").replace(/[^a-z0-9]+/g, " ")
    .replace(/\bself contain\b/g, "self contained")
    .replace(/\b(one|two|three|four)\b/g, word => numbers[word]).replace(/\bapartment\b/g, "flat").trim();
  const a = normalize(left); const b = normalize(right);
  return Boolean(a && b && (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `)));
}
function normalizeArea(value: string | null): string { return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
function sameArea(listingArea: string | null, searchArea: string | null): boolean {
  const listing = normalizeArea(listingArea);
  const search = normalizeArea(searchArea);
  if (!listing || !search) return false;
  if (listing === search) return true;
  const listingParts = (listingArea ?? "").split(",").map((part) => normalizeArea(part)).filter(Boolean);
  const searchParts = (searchArea ?? "").split(",").map((part) => normalizeArea(part)).filter(Boolean);
  return listingParts[0] === searchParts[0] && (listingParts.length === 1 || searchParts.length === 1);
}
function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number { const rad = Math.PI / 180; const a = Math.sin((lat2 - lat1) * rad / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lon2 - lon1) * rad / 2) ** 2; return Math.round(6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 1000) / 1000; }
async function connectionEvent(db: AppDatabase, input: { tenantId: string; subjectType: "match" | "alert" | "interest" | "consent" | "introduction"; subjectId: string; actorId: string; eventType: string; sourceEventId: string; traceId: string; metadata: Record<string, unknown>; now: string }): Promise<void> { await db.execute(`INSERT INTO homes_connection_events (id,tenant_id,subject_type,subject_id,actor_id,event_type,source_event_id,trace_id,metadata_json,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`, [randomUUID(), input.tenantId, input.subjectType, input.subjectId, input.actorId, input.eventType, input.sourceEventId, input.traceId, JSON.stringify(input.metadata), input.now]); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }

type HomesMediaPreviewPort = (db: AppDatabase, input: Omit<MediaInput, 'event' | 'conversationIdentity'>, scope: HomesRenterScope, detail: HomesPropertyDetail, mediaId?: string) => Promise<{ message: WhatsAppOutboundMessagePayload }>;
