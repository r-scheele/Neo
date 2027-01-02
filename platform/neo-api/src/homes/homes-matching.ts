import type { MediaInput } from './homes-native-media';
import type { HomesRenterScope, HomesPropertyDetail } from './homes-renter-journey';
import { createHash, randomUUID } from "node:crypto";

import { publicHomesAreaLabel } from "./homes-listings";
import type { HomesSearchSubscription } from "./homes-searches";
import { homesAccessAlertDeliveryPlan, homesAccessAlertDeliveryPlans } from "./mobile-access-passes/access-pass-entitlements";
import { applicationUrl, readEnv } from "../shared/env";
import { homesNativeMediaAllowed } from "./homes-native-media";
import { homesPropertyDetail } from "./homes-renter-journey";
import { formatNaira, homesCostBreakdown, rentalBudgetLimits, type HomesCostFee } from "./homes-costs";
import type { AppDatabase } from "../shared/db";
import { enqueueOutboxCommand, enqueueOutboxCommands, DeferredCommandError, HomesMatchAlertNotSentError, type OutboxCommand } from "../shared/durable-queue";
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
import type { MaybePromise, WhatsAppOutboundDelivery, WhatsAppProvider, WhatsAppOutboundMessagePayload } from "../shared/whatsapp-contracts";
import { apartmentAlertsStopped } from "../shared/notifications/preferences";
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
  commerce_watch_step?: string | null; flexible_move_in?: boolean;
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

type MatchingInput = { tenantId: string; routeId: string; channelAddress: { businessAccountId: string; phoneNumberId: string }; sourceEventId: string; traceId: string; now?: string; urgencyAccessEnabled?: boolean };
type MatchingResult = { eligible: HomesMatch[]; queuedAlerts: number };

export async function evaluateHomesListingMatches(db: AppDatabase, input: MatchingInput & { listingId: string; subscriptionId?: string }): Promise<MatchingResult> {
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
  const travel = await freshTravelEvidence(db, listing, searches, now);
  const matched: MatchedPair[] = [];
  for (const search of searches) {
    if (search.participant_id === listing.owner_participant_id) continue;
    const decision = await matchDecision(db, listing, fees, search, now, false, travel);
    if (decision.eligible) matched.push({ listing, search, decision });
  }
  return await recordMatches(db, matched, input, now);
}

/**
 * Saves the matches that are missing and queues the alerts that are due: one listing for many searches, or, with
 * `group`, many listings for one search. A group never waits for a listing while it holds others. It stops before the
 * first one that is in use or changed and names it in `busy`, so the caller can take that one on its own, in its turn.
 */
async function recordMatches(db: AppDatabase, matched: MatchedPair[], input: MatchingInput, now: string, group = false): Promise<MatchingResult & { busy?: string }> {
  if (!matched.length) return { eligible: [], queuedAlerts: 0 };
  const saved = await savedMatches(db, matched);
  const unsaved = matched.some((item) => !saved.has(savedMatchKey(item)));
  // Nothing to write means no lock: an alert being sent holds the listing, and refreshes waiting for it could use up the connections it needs.
  if (!unsaved) {
    const entries = entriesOf(matched, saved);
    if (!(await alertsDue(db, entries)).length) return { eligible: entries.map(({ match }) => match), queuedAlerts: 0 };
  }
  // Erasure locks people before withdrawing their listings. Take the same order before any match or alert write.
  return await db.transaction(async (transaction) => {
    const { listing, search } = matched[0]!;
    const people = await transaction.query<{ id: string; canonical_phone: string }>(
      "SELECT id, canonical_phone FROM homes_participants WHERE tenant_id = $1 AND id = ANY($2::text[]) AND erased_at IS NULL ORDER BY id FOR KEY SHARE",
      [input.tenantId, group ? [search.participant_id] : [listing.owner_participant_id, ...matched.map(({ search }) => search.participant_id)]],
    );
    if (!people.length) return { eligible: [], queuedAlerts: 0 };
    if (!group) {
      const live = await transaction.queryOne(
        `SELECT id FROM homes_listings WHERE tenant_id = $1 AND id = $2 AND version = $3 AND owner_participant_id = $4
           AND status = 'published' AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at > $5) FOR SHARE`,
        [input.tenantId, listing.id, listing.version, listing.owner_participant_id, now],
      );
      if (!live || !people.some((person) => person.id === listing.owner_participant_id)) return { eligible: [], queuedAlerts: 0 };
    }
    const ready = group ? await lockGroup(transaction, matched, now, unsaved) : matched;
    const busy = matched[ready.length]?.listing.id;
    const phones = new Map(people.map((row) => [row.id, row.canonical_phone]));
    // Searches were read before this lock. Someone erased meanwhile is left out: their search here still holds the old conversation identity.
    const present = ready.filter(({ search }) => phones.has(search.participant_id));
    if (!present.length) return { eligible: [], queuedAlerts: 0, busy };
    const entries = entriesOf(present, unsaved ? await saveMatches(transaction, present, saved, now) : saved);
    return { eligible: entries.map(({ match }) => match), queuedAlerts: await queueMatchAlerts(transaction, entries, phones, input, now), busy };
  });
}

/**
 * Locks a group of listings that fit one search, and returns those before the first one it could not take. The person
 * and then the search come first, as in erasure and in a change to the search, while nothing else is held yet.
 */
async function lockGroup(db: AppDatabase, matched: MatchedPair[], now: string, unsaved: boolean): Promise<MatchedPair[]> {
  const { search } = matched[0]!;
  // Saved matches need no search FK lock. Delivery may hold that search for the duration of a send.
  const unchanged = await db.queryOne(`SELECT s.id FROM homes_search_subscriptions s
    WHERE s.id = $1 AND s.version = $2 AND s.tenant_id = $3 AND s.participant_id = $4 AND s.status = 'active'
      AND s.notification_consent = TRUE AND (s.expires_at IS NULL OR s.expires_at > $5) ${unsaved ? "FOR KEY SHARE OF s" : ""}`,
    [search.id, search.version, search.tenant_id, search.participant_id, now]);
  if (!unchanged) return [];
  const held = new Set((await db.query<{ id: string }>(`SELECT l.id FROM unnest($1::text[], $2::int[], $3::text[]) AS read(id, version, owner_id)
    JOIN homes_listings l ON l.id = read.id AND l.version = read.version AND l.owner_participant_id = read.owner_id
    JOIN homes_participants o ON o.id = l.owner_participant_id AND o.tenant_id = l.tenant_id AND o.erased_at IS NULL
    WHERE l.tenant_id = $4 AND l.status = 'published' AND l.published_at IS NOT NULL AND (l.expires_at IS NULL OR l.expires_at > $5)
      AND l.ctid <> ALL (ARRAY(SELECT format('(%s,%s)', w.page, w.tuple)::tid FROM pg_locks w WHERE w.locktype = 'tuple'
        AND w.relation = 'homes_listings'::regclass AND w.database = (SELECT oid FROM pg_database WHERE datname = current_database())))
    FOR KEY SHARE OF o SKIP LOCKED FOR SHARE OF l SKIP LOCKED`,
    [matched.map(({ listing }) => listing.id), matched.map(({ listing }) => listing.version),
      matched.map(({ listing }) => listing.owner_participant_id), search.tenant_id, now])).map((row) => row.id));
  const stop = matched.findIndex(({ listing }) => !held.has(listing.id));
  return stop < 0 ? matched : matched.slice(0, stop);
}

/** The listings that fit the search, in the same order. */
async function fittingListings(db: AppDatabase, search: SearchRow, listings: ListingRow[], now: string): Promise<MatchedPair[]> {
  const fees = await matchCostFeesBatch(db, search.tenant_id, listings.map((listing) => listing.id));
  const matched: MatchedPair[] = [];
  for (const listing of listings) {
    if (search.participant_id === listing.owner_participant_id) continue;
    const decision = await matchDecision(db, listing, fees.get(listing.id) ?? [], search, now);
    if (decision.eligible) matched.push({ listing, search, decision });
  }
  return matched;
}

const activeSearch = (db: AppDatabase, tenantId: string, subscriptionId: string, now: string) => db.queryOne<SearchRow>(
  "SELECT * FROM homes_search_subscriptions WHERE tenant_id = $1 AND status = 'active' AND notification_consent = TRUE AND (expires_at IS NULL OR expires_at > $2) AND id = $3", [tenantId, now, subscriptionId]);

/** The most listings a refresh saves in one transaction. It limits how long a change to one of them can have to wait. */
const REFRESH_GROUP_SIZE = 50;

/** The database or the connection failed, not one listing. A connection that was cut often has no code, because its error comes from the driver. */
export function databaseUnavailable(error: unknown): boolean {
  const { code, message, name } = (error ?? {}) as { code?: string; message?: string; name?: string };
  return code ? /^(?:08|53|57|58)|^E[A-Z]+$/.test(code) : name !== "TypeError" && /connect/i.test(message ?? "");
}

/**
 * The same rows and answer as evaluateHomesListingMatches for each listing in turn, with the reads and writes shared.
 * `grouping` counts the groups that failed in a row. After two the cause is not one listing, so the rest of the refresh goes one by one.
 */
async function evaluateListingsTogether(db: AppDatabase, input: MatchingInput & { subscriptionId: string }, listingIds: string[], now: string, grouping: { failures: number }): Promise<MatchingResult> {
  const result: MatchingResult = { eligible: [], queuedAlerts: 0 };
  const add = (part: MatchingResult) => { result.eligible.push(...part.eligible); result.queuedAlerts += part.queuedAlerts; };
  for (let rest = listingIds; rest.length;) {
    const ids = rest.slice(0, REFRESH_GROUP_SIZE);
    let next: string | undefined = ids[0];
    if (grouping.failures < 2) try {
      const group = await evaluateListingGroup(db, input, ids, now);
      grouping.failures = 0;
      add(group);
      next = group.busy;
    } catch (error) {
      grouping.failures += 1;
      const { code, name } = (error ?? {}) as { code?: string; name?: string };
      console.error("homes.matching.group_failed", code ?? name ?? "unknown");
      // A failed group left nothing behind. Its first listing is then taken on its own: one that cannot be saved still fails the refresh there, after those before it were saved.
      if (databaseUnavailable(error)) throw error;
    }
    if (next) add(await evaluateHomesListingMatches(db, { ...input, listingId: next, now }));
    rest = rest.slice(next ? rest.indexOf(next) + 1 : ids.length);
  }
  return result;
}

async function evaluateListingGroup(db: AppDatabase, input: MatchingInput & { subscriptionId: string }, listingIds: string[], now: string) {
  // The page may be stale by now, so the search, the listings and their fees are read again before writing.
  const search = await activeSearch(db, input.tenantId, input.subscriptionId, now);
  if (!search) return { eligible: [], queuedAlerts: 0 };
  const listings = await db.query<ListingRow>("SELECT * FROM homes_listings WHERE tenant_id = $1 AND status = 'published' AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at > $2) AND id = ANY($3::text[]) ORDER BY id", [input.tenantId, now, listingIds]);
  return await recordMatches(db, await fittingListings(db, search, listings, now), input, now, true);
}

export async function evaluateHomesSearchMatches(db: AppDatabase, input: MatchingInput & { subscriptionId: string }): Promise<MatchingResult> {
  const now = input.now ?? new Date().toISOString();
  const eligible: HomesMatch[] = [];
  let queuedAlerts = 0;
  const grouping = { failures: 0 };
  const pageSize = 500;
  let afterId = "";
  while (true) {
    const search = await activeSearch(db, input.tenantId, input.subscriptionId, now);
    if (!search) break;
    const listings = await db.query<ListingRow>(
      "SELECT * FROM homes_listings WHERE tenant_id = $1 AND status = 'published' AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at > $2) AND id > $3 ORDER BY id LIMIT $4",
      [input.tenantId, now, afterId, pageSize],
    );
    if (!listings.length) break;
    const fitting = (await fittingListings(db, search, listings, now)).map(({ listing }) => listing.id);
    const matches = await settledMatches(db, search, fitting);
    const open = fitting.filter((listingId) => !matches.has(listingId));
    // Travel evidence belongs to one listing and expires within minutes, so a travel-limited search keeps taking them one by one.
    const parts = search.desired_travel_minutes === null ? [await evaluateListingsTogether(db, input, open, now, grouping)] : [];
    if (!parts.length) for (const listingId of open) parts.push(await evaluateHomesListingMatches(db, { ...input, listingId, now }));
    for (const part of parts) {
      for (const match of part.eligible) matches.set(match.listingId, match);
      queuedAlerts += part.queuedAlerts;
    }
    eligible.push(...fitting.flatMap((listingId) => matches.get(listingId) ?? []));
    if (listings.length < pageSize) break;
    afterId = listings[listings.length - 1]!.id;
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
 return Boolean(allowed && allowed.canonical_phone === payload.toPhoneNumber
  && !await apartmentAlertsStopped(db, payload.toPhoneNumber));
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

/**
 * What the queue entry o of alert a says about its sends. The alert itself can say "failed" while staff send it again, or "suppressed"
 * because its search was switched off after the send. "taken": WhatsApp has the alert, or may have it and only a receipt or staff can tell.
 * "sending": an attempt has started and its worker has not stored the outcome yet. A completed entry whose reference is not Neo's own
 * "homes-alert:" has WhatsApp's message id, so it was sent.
 */
const MATCH_ALERT_SEND = `CASE WHEN o.status = 'reconciling' OR o.response_json::jsonb ->> 'dispatchState' = 'started' OR o.response_json::jsonb #>> '{receipt,status}' IN ('sent','delivered','read')
    OR (o.status = 'completed' AND o.provider_reference NOT LIKE 'homes-alert:%') THEN 'taken'
  WHEN o.status IN ('pending','retry','processing') AND o.response_json::jsonb ->> 'homesMatchAlertSend' = 'started' THEN 'sending' END`;
/** WhatsApp turned the last try down for now, as with its rate limit. Until the next try a receipt may still come. */
const MATCH_ALERT_WAITS = "(o.status = 'retry' AND o.error_type = 'ProviderResponseError')";

/** Records once that WhatsApp took the alert, also after an earlier attempt failed. An alert suppressed in the meantime stays suppressed. Needs an open transaction. */
export async function recordHomesMatchAlertDelivered(db: AppDatabase, command: OutboxCommand<HomesMatchAlertCommandPayload>, providerReference: string): Promise<void> {
  const now = new Date().toISOString();
  const recorded = await db.execute("UPDATE homes_match_alerts SET status = 'delivered', provider_reference_hash = $1, delivered_at = $2, updated_at = $2, error_code = NULL WHERE id = $3 AND tenant_id = $4 AND status IN ('pending', 'failed')", [sha256(providerReference), now, command.payload.alertId, command.tenantId]);
  if (recorded.changes) await connectionEvent(db, { tenantId: command.tenantId, subjectType: "alert", subjectId: command.payload.alertId, actorId: "homes-worker", eventType: "match_alert_delivered", sourceEventId: command.id, traceId: command.traceId, metadata: { delivered: true }, now });
}

/** Everything slow is done. Calling it starts the provider call at once. */
export type PreparedHomesSend = () => MaybePromise<WhatsAppOutboundDelivery>;

export async function dispatchHomesMatchAlert(db: AppDatabase, command: OutboxCommand<HomesMatchAlertCommandPayload>, prepare: (match: HomesMatch, listing: MatchAlertListing, fees: HomesCostFee[]) => Promise<PreparedHomesSend>, options?: { urgencyAccessEnabled?: boolean }): Promise<{ providerReference: string; response?: unknown }> {
const recipient = await db.queryOne<{ recipient_participant_id: string }>("SELECT recipient_participant_id FROM homes_match_alerts WHERE id=$1 AND tenant_id=$2", [command.payload.alertId, command.tenantId]);
if (!recipient) throw new Error("Homes match alert is not available in this tenant.");
return db.withAdvisoryLock(`homes-mobile-preference:${command.tenantId}:${recipient.recipient_participant_id}:match_alert`, () => db.transaction(async db => {
let now = new Date().toISOString();
const current = await currentMatchEligibility(db, command.payload.matchId, now);
// Mutations lock their owning row before suppressing alerts; delivery must follow that order too.
// A shared lock blocks withdrawal but lets another seeker refresh this listing during dispatch.
const listingState = current && await db.queryOne<ListingRow>("SELECT * FROM homes_listings WHERE id=$1 AND tenant_id=$2 FOR SHARE", [current.listingId, command.tenantId]);
const searchState = current && await db.queryOne<SearchRow>("SELECT * FROM homes_search_subscriptions WHERE id=$1 AND tenant_id=$2 FOR UPDATE", [current.subscriptionId, command.tenantId]);
const alert = await db.queryOne<{ status: string; eligibility_digest: string; match_id: string; recipient_participant_id: string; route_id: string; outbox_command_id: string }>("SELECT status, eligibility_digest, match_id, recipient_participant_id, route_id, outbox_command_id FROM homes_match_alerts WHERE id = $1 AND tenant_id = $2 FOR UPDATE", [command.payload.alertId, command.tenantId]);
if (!alert) throw new Error("Homes match alert is not available in this tenant.");
if (alert.status === "suppressed") return { providerReference: `homes-alert:${command.payload.alertId}:suppressed` };
if (alert.status === "delivered") return { providerReference: `homes-alert:${command.payload.alertId}:delivered` };
const staffOwned = await db.queryOne("SELECT t.id FROM homes_operations_tasks t JOIN homes_match_alerts a ON a.recipient_participant_id=t.participant_id AND a.tenant_id=t.tenant_id WHERE a.id=$1 AND t.kind='support' AND t.status='claimed'", [command.payload.alertId]);
if (staffOwned) { await db.execute("UPDATE homes_match_alerts SET status='suppressed',error_code='staff_owned',updated_at=$1 WHERE id=$2", [new Date().toISOString(),command.payload.alertId]); return { providerReference: `homes-alert:${command.payload.alertId}:staff-owned` }; }
const other = current && await db.queryOne<{ taken: boolean; next_try: string | null }>(`SELECT a.status IN ('delivered','reconciling') OR ${MATCH_ALERT_SEND} IS NOT DISTINCT FROM 'taken' AS taken,
    CASE WHEN ${MATCH_ALERT_WAITS} THEN o.next_attempt_at END AS next_try
  FROM homes_match_alerts a JOIN homes_matches m ON m.id=a.match_id AND m.tenant_id=a.tenant_id
  LEFT JOIN outbox_commands o ON o.id=a.outbox_command_id
  WHERE a.tenant_id=$1 AND a.recipient_participant_id=$2 AND m.listing_id=$3 AND m.listing_version=$4 AND a.id<>$5
    AND (a.status IN ('delivered','reconciling') OR ${MATCH_ALERT_SEND} IS NOT NULL OR ${MATCH_ALERT_WAITS}) ORDER BY 1 DESC LIMIT 1`, [command.tenantId, alert.recipient_participant_id, current.listingId, current.listingVersion, command.payload.alertId]);
const recipientPhone = await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id=$1 AND tenant_id=$2", [alert.recipient_participant_id, command.tenantId]);
const preference = await db.queryOne<{ enabled: boolean }>("SELECT enabled FROM homes_mobile_notification_preferences WHERE tenant_id=$1 AND participant_id=$2 AND kind='match_alert'", [command.tenantId, alert.recipient_participant_id]);
now = new Date().toISOString();
const eligible = listingState && searchState && await matchDecision(db, listingState, await matchCostFees(db, command.tenantId!, listingState.id), searchState, now);
if (!current || current.tenantId !== command.tenantId || current.eligibilityDigest !== alert.eligibility_digest
  || alert.match_id !== current.id || alert.outbox_command_id !== command.id || other?.taken || alert.recipient_participant_id !== current.seekerParticipantId
  || recipientPhone?.canonical_phone !== command.payload.toPhoneNumber || preference?.enabled === false
  || alert.route_id !== command.payload.routeId || command.payload.channelAddress.routeId !== alert.route_id
  || !searchState || searchState.participant_id !== current.seekerParticipantId || !searchState.notification_consent || searchState.status !== 'active'
  || (searchState.expires_at && searchState.expires_at <= now) || searchState.version !== current.subscriptionVersion
  || !listingState || listingState.status !== 'published' || !listingState.published_at || (listingState.expires_at && listingState.expires_at <= now)
  || listingState.owner_participant_id !== current.listerParticipantId || listingState.version !== current.listingVersion || !eligible?.eligible) {
    await db.execute("UPDATE homes_match_alerts SET status = 'suppressed', error_code = 'ineligible_before_delivery', updated_at = $1 WHERE id = $2", [now, command.payload.alertId]);
    return { providerReference: `homes-alert:${command.payload.alertId}:suppressed` };
  }
// The other alert may still turn out to be refused, and then this one is the person's only alert.
if (other?.next_try && other.next_try > now) throw new DeferredCommandError(other.next_try, "Another alert about this home waits for its next try.");
if (other) throw new HomesMatchAlertNotSentError("Another alert about this home is being sent to the same person.");
const plan = homesUrgencyAccessRolloutEnabled(options?.urgencyAccessEnabled)
    ? await homesAccessAlertDeliveryPlan(db, { tenantId: command.tenantId ?? current.tenantId, participantId: current.seekerParticipantId, listedAt: command.createdAt, now })
    : undefined;
if (plan && Date.parse(now) < Date.parse(plan.deliverAfter)) throw new DeferredCommandError(plan.deliverAfter);
const listing = await db.queryOne<MatchAlertListing>(
    "SELECT apartment_type, area_label, rent_minor_units, rent_period, rent_periods_due_upfront, fees_confirmed, rental_costs_json, availability_date FROM homes_listings WHERE id = $1 AND tenant_id = $2",
    [current.listingId, command.tenantId],
  );
if (!listing) throw new Error("Homes match listing is unavailable before delivery.");
const stopped = async () => {
  if (!await apartmentAlertsStopped(db, command.payload.toPhoneNumber)) return;
  await db.execute("UPDATE homes_match_alerts SET status='suppressed',error_code='stopped',updated_at=$1 WHERE id=$2", [new Date().toISOString(), command.payload.alertId]);
  return { providerReference: `homes-alert:${command.payload.alertId}:suppressed` };
};
// Before preparing, so a stopped alert uses no allowance. Again after it, as the last read before the provider call.
const before = await stopped();
if (before) return before;
const send = await prepare(current, listing, await matchCostFees(db, current.tenantId, current.listingId));
const meanwhile = await stopped();
if (meanwhile) return meanwhile;
const delivery = await send();
await recordHomesMatchAlertDelivered(db, command, delivery.providerMessageId);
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

type MatchDecision = { eligible: boolean; reasons: string[]; annualTotal: number; distanceKm?: number; travelEvidenceId?: string };
type MatchedPair = { listing: ListingRow; search: SearchRow; decision: MatchDecision };
type MatchedEntry = { match: HomesMatch; search: SearchRow };
type TravelEvidence = Map<string, { id: string; duration_minutes: number }>;

async function matchDecision(db: AppDatabase, listing: ListingRow, fees: HomesCostFee[], search: SearchRow, now: string, browsing = false, travel?: TravelEvidence): Promise<MatchDecision> {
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
  if (!listing.availability_date || (!browsing && !availableBy && !search.flexible_move_in) || (availableBy && listing.availability_date > availableBy)) return { eligible: false, reasons: [], annualTotal };
  let distanceKm: number | undefined;
  if (search.reference_latitude !== null && search.reference_longitude !== null && listing.latitude !== null && listing.longitude !== null) {
    distanceKm = haversine(Number(listing.latitude), Number(listing.longitude), Number(search.reference_latitude), Number(search.reference_longitude));
    if (search.max_distance_km !== null && distanceKm > Number(search.max_distance_km)) return { eligible: false, reasons: [], annualTotal, distanceKm };
  } else if ((!browsing || search.area_label) && !sameArea(publicHomesAreaLabel(listing.area_label) ?? null, search.area_label)) return { eligible: false, reasons: [], annualTotal };
  let travelEvidenceId: string | undefined;
  if (search.desired_travel_minutes !== null) {
    const evidence = (travel ?? await freshTravelEvidence(db, listing, [search], now)).get(search.id);
    if (!evidence || evidence.duration_minutes > search.desired_travel_minutes) return { eligible: false, reasons: [], annualTotal, distanceKm };
    travelEvidenceId = evidence.id;
  }
  return { eligible: true, annualTotal, distanceKm, travelEvidenceId, reasons: ["apartment type", ...(!costs.complete ? ["Possible match: Total package not confirmed; lister must confirm missing charges"] : []), ...(annualMaximum !== undefined ? [search.fee_treatment === "rent_plus_disclosed_fees" ? "Total package limit" : "rent limit"] : []), ...(search.max_upfront_minor_units !== null ? ["Total package limit"] : []), "availability", ...(distanceKm !== undefined ? ["straight-line distance"] : ["area"]), ...(travelEvidenceId ? ["fresh provider travel evidence"] : [])] };
}

/** The newest usable travel evidence for this listing, by search id. */
async function freshTravelEvidence(db: AppDatabase, listing: ListingRow, searches: SearchRow[], now: string): Promise<TravelEvidence> {
  const wanted = searches.filter((search) => search.desired_travel_minutes !== null);
  if (!wanted.length) return new Map();
  const rows = await db.query<{ subscription_id: string; id: string; duration_minutes: number }>(`SELECT DISTINCT ON (e.subscription_id) e.subscription_id, e.id, e.duration_minutes
    FROM unnest($3::text[], $4::text[], $5::text[]) AS s(id, travel_mode, updated_at)
    JOIN homes_travel_evidence e ON e.tenant_id = $1 AND e.listing_id = $2 AND e.subscription_id = s.id AND e.travel_mode = s.travel_mode
    WHERE e.fresh_until > $6 AND e.observed_at >= s.updated_at AND e.observed_at >= $7 ORDER BY e.subscription_id, e.observed_at DESC, e.id DESC`,
  [listing.tenant_id, listing.id, wanted.map((search) => search.id), wanted.map((search) => search.travel_mode), wanted.map((search) => search.updated_at), now, listing.updated_at]);
  return new Map(rows.map((row) => [row.subscription_id, row]));
}

const savedMatchKey = ({ listing, search }: MatchedPair) => `${listing.id}:${listing.version}:${search.id}:${search.version}`;

async function savedMatches(db: AppDatabase, matched: MatchedPair[]): Promise<Map<string, HomesMatch>> {
  return new Map((await db.query<MatchRow>("SELECT * FROM homes_matches WHERE tenant_id = $1 AND listing_id = ANY($2::text[]) AND listing_version = ANY($3::int[]) AND subscription_id = ANY($4::text[])",
    [matched[0]!.listing.tenant_id, [...new Set(matched.map(({ listing }) => listing.id))], [...new Set(matched.map(({ listing }) => listing.version))], [...new Set(matched.map(({ search }) => search.id))]]))
    .map((row) => [`${row.listing_id}:${row.listing_version}:${row.subscription_id}:${row.subscription_version}`, mapMatch(row)]));
}

/** One match per pair, in the same order. */
function entriesOf(matched: MatchedPair[], saved: Map<string, HomesMatch>): MatchedEntry[] {
  return matched.map((item) => {
    const match = saved.get(savedMatchKey(item));
    if (!match) throw new Error("Homes match creation did not converge.");
    return { match, search: item.search };
  });
}

/** Saves the matches that were missing and returns all of them. */
async function saveMatches(db: AppDatabase, matched: MatchedPair[], saved: Map<string, HomesMatch>, now: string): Promise<Map<string, HomesMatch>> {
  const missing = matched.filter((item) => !saved.has(savedMatchKey(item)));
  await db.execute(`INSERT INTO homes_matches (id, tenant_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, lister_participant_id, status, eligibility_digest, reason_json, annual_total_minor_units, distance_km, distance_evidence_type, travel_evidence_id, created_at, updated_at)
    SELECT m.id,$1,m.listing_id,m.listing_version,m.search_id,m.search_version,m.seeker_id,m.lister_id,'eligible',m.digest,m.reasons,m.annual_total,m.distance_km,CASE WHEN m.distance_km IS NOT NULL THEN 'great_circle' END,m.travel_id,$2,$2
    FROM unnest($3::text[],$4::text[],$5::int[],$6::text[],$7::text[],$8::int[],$9::text[],$10::text[],$11::text[],$12::bigint[],$13::numeric[],$14::text[])
      AS m(id,listing_id,listing_version,lister_id,search_id,search_version,seeker_id,digest,reasons,annual_total,distance_km,travel_id) ON CONFLICT DO NOTHING`,
  [matched[0]!.listing.tenant_id, now,
    missing.map(() => randomUUID()), missing.map(({ listing }) => listing.id), missing.map(({ listing }) => listing.version), missing.map(({ listing }) => listing.owner_participant_id),
    missing.map(({ search }) => search.id), missing.map(({ search }) => search.version), missing.map(({ search }) => search.participant_id),
    missing.map(({ listing, search, decision }) => sha256(JSON.stringify({ listingId: listing.id, listingVersion: listing.version, subscriptionId: search.id, subscriptionVersion: search.version, annualTotal: decision.annualTotal, distanceKm: decision.distanceKm, travelEvidenceId: decision.travelEvidenceId, reasons: decision.reasons }))),
    missing.map(({ decision }) => JSON.stringify(decision.reasons)), missing.map(({ decision }) => decision.annualTotal),
    missing.map(({ decision }) => decision.distanceKm ?? null), missing.map(({ decision }) => decision.travelEvidenceId ?? null)]);
  return await savedMatches(db, matched);
}

// The paid urgency benefits are a rollout. Off means the alert path behaves
// exactly as it did before passes existed: no wait, standard queue order.
// The owning services receive the validated RuntimeEnv flag from their entry
// points. There is deliberately no process.env fallback: a `.env` value is not
// process.env, and a split would silently drop the paid benefit and the wait.
function homesUrgencyAccessRolloutEnabled(explicit?: boolean): boolean {
  return explicit === true;
}

/** The alerts still to queue: at most one per person for each listing version, and none for a person who opted out. */
async function alertsDue(db: AppDatabase, entries: MatchedEntry[]): Promise<(MatchedEntry & { key: string; id?: string })[]> {
  const { tenantId } = entries[0]!.match;
  const people = [...new Set(entries.map(({ search }) => search.participant_id))];
  const optedOut = new Set((await db.query<{ participant_id: string }>("SELECT participant_id FROM homes_mobile_notification_preferences WHERE tenant_id=$1 AND participant_id=ANY($2::text[]) AND kind='match_alert' AND enabled=FALSE", [tenantId, people])).map((row) => row.participant_id));
  const homeOf = (participantId: string, listingId: string, listingVersion: number) => `${participantId}:${listingId}:${listingVersion}`;
  // As in settledMatches, the alert lookup stays out of the joins, so the plan does not depend on fresh statistics.
  const alerted = new Set((await db.query<{ seeker_participant_id: string; listing_id: string; listing_version: number; alerted: boolean }>(`SELECT m.seeker_participant_id, m.listing_id, m.listing_version,
      EXISTS (SELECT 1 FROM homes_match_alerts a WHERE a.tenant_id=m.tenant_id AND a.match_id=m.id AND a.recipient_participant_id=m.seeker_participant_id
        AND (a.status IN ('pending','reconciling','delivered') OR EXISTS (SELECT 1 FROM outbox_commands o WHERE o.id=a.outbox_command_id AND ${MATCH_ALERT_SEND} IS NOT NULL))) AS alerted
    FROM homes_matches m WHERE m.tenant_id=$1 AND m.seeker_participant_id=ANY($2::text[]) AND m.listing_id=ANY($3::text[]) AND m.listing_version=ANY($4::int[])`,
  [tenantId, people, [...new Set(entries.map(({ match }) => match.listingId))], [...new Set(entries.map(({ match }) => match.listingVersion))]]))
    .filter((row) => row.alerted).map((row) => homeOf(row.seeker_participant_id, row.listing_id, row.listing_version)));
  const keyOf = (match: HomesMatch) => `homes-match-alert:${match.id}:${match.eligibilityDigest}`;
  const existing = new Map((await db.query<{ id: string; idempotency_key: string; outbox_command_id: string | null }>("SELECT id, idempotency_key, outbox_command_id FROM homes_match_alerts WHERE idempotency_key = ANY($1::text[])", [entries.map(({ match }) => keyOf(match))])).map((row) => [row.idempotency_key, row]));
  return entries.flatMap(({ match, search }) => {
    // Commerce watches must never use the listing publisher’s Homes number.
    if (search.commerce_watch_step) return [];
    const key = keyOf(match);
    const known = existing.get(key);
    const home = homeOf(search.participant_id, match.listingId, match.listingVersion);
    if (optedOut.has(search.participant_id) || alerted.has(home) || known?.outbox_command_id) return [];
    if (!known) alerted.add(home);
    return [{ match, search, key, id: known?.id }];
  });
}

/** Queues the alerts that are due and returns how many. Needs an open transaction. */
async function queueMatchAlerts(db: AppDatabase, entries: MatchedEntry[], phones: Map<string, string>, input: MatchingInput, now: string): Promise<number> {
  // One person at a time per listing: without this, two searches refreshed together would each send them an alert.
  await db.query("SELECT pg_advisory_xact_lock(key) FROM (SELECT DISTINCT hashtext(name) AS key FROM unnest($1::text[]) AS name ORDER BY key) AS keys",
    [entries.map(({ match, search }) => `homes-alert:${input.tenantId}:${search.participant_id}:${match.listingId}:${match.listingVersion}`)]);
  const due = (await alertsDue(db, entries)).flatMap(({ id, ...alert }) => {
    const phone = phones.get(alert.search.participant_id);
    return phone === undefined ? [] : [{ ...alert, phone, id: id ?? randomUUID(), created: !id }];
  });
  if (!due.length) return 0;
  const created = due.filter((alert) => alert.created);
  if (created.length) await db.execute(`INSERT INTO homes_match_alerts (id, tenant_id, match_id, recipient_participant_id, route_id, conversation_identity, eligibility_digest, status, idempotency_key, created_at, updated_at)
    SELECT a.id,$1,a.match_id,a.participant_id,$2,a.conversation_identity,a.digest,'pending',a.key,$3,$3
    FROM unnest($4::text[],$5::text[],$6::text[],$7::text[],$8::text[],$9::text[]) AS a(id,match_id,participant_id,conversation_identity,digest,key)`,
  [input.tenantId, input.routeId, now, created.map(({ id }) => id), created.map(({ match }) => match.id), created.map(({ search }) => search.participant_id),
    created.map(({ search }) => search.conversation_identity), created.map(({ match }) => match.eligibilityDigest), created.map(({ key }) => key)]);
  const plans = homesUrgencyAccessRolloutEnabled(input.urgencyAccessEnabled)
    ? await homesAccessAlertDeliveryPlans(db, { tenantId: input.tenantId, participantIds: [...new Set(due.map(({ search }) => search.participant_id))], listedAt: now, now })
    : undefined;
  const queued = await enqueueOutboxCommands<HomesMatchAlertCommandPayload>(db, due.map(({ id, key, phone, match, search }) => {
    const plan = plans?.get(search.participant_id);
    return {
      tenantId: input.tenantId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "domain_notification",
      aggregateType: "homes_subscription", aggregateId: search.id, payload: { alertId: id, matchId: match.id, routeId: input.routeId, channelAddress: { ...input.channelAddress, routeId: input.routeId }, toPhoneNumber: phone },
      idempotencyKey: key, orderingSequence: 0, priority: plan?.priority ?? 100, notBefore: plan?.deliverAfter ?? now, now, provider: "meta", traceId: input.traceId,
    };
  }));
  await db.execute("UPDATE homes_match_alerts a SET outbox_command_id = q.command_id, updated_at = $1 FROM unnest($2::text[], $3::text[]) AS q(alert_id, command_id) WHERE a.id = q.alert_id AND a.outbox_command_id IS NULL",
    [now, due.map(({ id }) => id), queued.map(({ command }) => command.id)]);
  await connectionEvent(db, { tenantId: input.tenantId, subjectType: "alert", subjectId: due.map(({ id }) => id), actorId: "homes-matcher", eventType: "match_alert_queued", sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: { relevant: true }, now });
  return due.length;
}

/** Recheck current costs and availability, including corrections made without a version change. */
export async function currentCommerceRentalMatch(db: AppDatabase, tenantId: string, matchId: string, now: string) {
  const match = await currentMatchEligibility(db, matchId, now);
  if (!match || match.tenantId !== tenantId || match.seekerParticipantId === match.listerParticipantId) return;
  const listing = await db.queryOne<ListingRow>("SELECT * FROM homes_listings WHERE tenant_id=$1 AND id=$2 FOR SHARE", [tenantId, match.listingId]);
  const search = await db.queryOne<SearchRow>("SELECT * FROM homes_search_subscriptions WHERE tenant_id=$1 AND id=$2 FOR SHARE", [tenantId, match.subscriptionId]);
  if (!listing?.published_at || listing.owner_participant_id !== match.listerParticipantId || search?.commerce_watch_step !== "watching"
      || search.participant_id !== match.seekerParticipantId || !await currentMatchEligibility(db, matchId, now)) return;
  if ((await matchDecision(db, listing, await matchCostFees(db, tenantId, listing.id), search, now)).eligible) return match;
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

/**
 * Matches a refresh can take as they are, by listing: evaluateHomesListingMatches would write nothing for them.
 * The match belongs to the home and the search as they are now, and the person already has an alert for this
 * version of the home, also from another search, whose message is queued or sent. Anything else is not returned.
 */
async function settledMatches(db: AppDatabase, search: SearchRow, listingIds: string[]): Promise<Map<string, HomesMatch>> {
  if (!listingIds.length) return new Map();
  // The alert lookup stays out of the joins: joined to the matches, it took seconds whenever the planner had no fresh statistics.
  const rows = await db.query<MatchRow & { current: boolean; alerted: boolean }>(`SELECT m.*, m.subscription_id = s.id AND m.subscription_version = s.version AND m.status IN ('eligible','interested','introduced') AS current,
      EXISTS (SELECT 1 FROM homes_match_alerts a WHERE a.tenant_id = m.tenant_id AND a.match_id = m.id AND a.recipient_participant_id = s.participant_id
        AND a.status IN ('pending','reconciling','delivered') AND a.outbox_command_id IS NOT NULL) AS alerted
    FROM homes_search_subscriptions s JOIN homes_matches m ON m.tenant_id = s.tenant_id AND m.seeker_participant_id = s.participant_id AND m.listing_id = ANY($2::text[])
    JOIN homes_listings l ON l.id = m.listing_id AND l.version = m.listing_version AND l.status = 'published'
    WHERE s.id = $1 AND s.status = 'active' AND s.notification_consent = TRUE`, [search.id, listingIds]);
  const alerted = new Set(rows.filter((row) => row.alerted).map((row) => row.listing_id));
  return new Map(rows.filter((row) => row.current && alerted.has(row.listing_id)).map((row) => [row.listing_id, mapMatch(row)]));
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
  const numbers: Record<string, string> = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10" };
  const normalize = (value: string | null) => (value ?? "").toLowerCase()
    .replace(/(\d)\s*[- ]?bed(?:room)?/g, "$1 bedroom")
    .replace(/bed(?:room)?/g, "bedroom").replace(/[^a-z0-9]+/g, " ")
    .replace(/\bself contain\b/g, "self contained")
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/g, word => numbers[word]).replace(/\bapartment\b/g, "flat").trim();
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
async function connectionEvent(db: AppDatabase, input: { tenantId: string; subjectType: "match" | "alert" | "interest" | "consent" | "introduction"; subjectId: string | string[]; actorId: string; eventType: string; sourceEventId: string; traceId: string; metadata: Record<string, unknown>; now: string }): Promise<void> { const subjects = [input.subjectId].flat(); await db.execute(`INSERT INTO homes_connection_events (id,tenant_id,subject_type,subject_id,actor_id,event_type,source_event_id,trace_id,metadata_json,created_at) SELECT e.id,$2,$3,e.subject_id,$5,$6,$7,$8,$9,$10 FROM unnest($1::text[],$4::text[]) AS e(id,subject_id) ON CONFLICT DO NOTHING`, [subjects.map(() => randomUUID()), input.tenantId, input.subjectType, subjects, input.actorId, input.eventType, input.sourceEventId, input.traceId, JSON.stringify(input.metadata), input.now]); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }

type HomesMediaPreviewPort = (db: AppDatabase, input: Omit<MediaInput, 'event' | 'conversationIdentity'>, scope: HomesRenterScope, detail: HomesPropertyDetail, mediaId?: string) => Promise<{ message: WhatsAppOutboundMessagePayload }>;
