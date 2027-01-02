import type { AppDatabase } from "../../shared/db";
import { homesContactVisible } from "../mobile-privacy-notifications/privacy";
import { publicHomesAreaLabel } from "../homes-listings";
import { homesCostBreakdown, readHomesCostFees, type HomesCostFee } from "../homes-costs";
import type {
  HomesConnectionListingSummary,
  HomesConnectionConsentState,
  HomesConnectionContactProjection,
  HomesConnectionRequestStatus,
  HomesConnectionsScope,
  HomesInterestedPerson,
  HomesInterestRequest,
} from "./types";

/**
 * Read projections for the mobile interest lane.
 *
 * These queries mirror the eligibility rules the Homes domain applies when it
 * stages an interest: the listing must still be published and unexpired, the
 * search must still be active and consented, and both records must still be
 * on the version the match was built from. A request about a listing that
 * moved on is stale, not pending.
 */

export type HomesConnectionMatchRow = {
  interest_id: string | null;
  interest_status: string | null;
  review_expires_at?: string | null;
  expressed_at: string | null;
  interest_updated_at: string | null;
  match_id: string;
  match_status: string;
  listing_id: string;
  listing_version: number;
  match_listing_version: number;
  subscription_id: string;
  subscription_version: number;
  match_subscription_version: number;
  seeker_participant_id: string;
  lister_participant_id: string;
  eligibility_digest: string;
  reason_json: string;
  apartment_type: string | null;
  area_label: string | null;
  rent_minor_units: string | number | null;
  rent_period: "monthly" | "annual" | null;
  rent_periods_due_upfront: number | null;
  availability_date: string | null;
  fees_confirmed: boolean;
  rental_costs_json: string | null;
  listing_status: string;
  listing_expires_at: string | null;
  search_status: string;
  search_expires_at: string | null;
  notification_consent: boolean;
  lister_consent: string | null;
  introduction_id: string | null;
  introduced_at: string | null;
};

const MATCH_SELECT = `
  SELECT m.id AS match_id, m.status AS match_status, m.listing_id AS listing_id, l.version AS listing_version,
    m.listing_version AS match_listing_version, m.subscription_id AS subscription_id, s.version AS subscription_version,
    m.subscription_version AS match_subscription_version, m.seeker_participant_id AS seeker_participant_id,
    m.lister_participant_id AS lister_participant_id, m.eligibility_digest AS eligibility_digest, m.reason_json AS reason_json,
    l.apartment_type AS apartment_type, l.area_label AS area_label, l.rent_minor_units AS rent_minor_units,
    l.rent_period AS rent_period, l.rent_periods_due_upfront AS rent_periods_due_upfront,
    l.availability_date AS availability_date, l.fees_confirmed AS fees_confirmed, l.rental_costs_json,
    l.status AS listing_status, l.expires_at AS listing_expires_at,
    s.status AS search_status, s.expires_at AS search_expires_at, s.notification_consent AS notification_consent
  FROM homes_matches m
  JOIN homes_listings l ON l.id = m.listing_id AND l.tenant_id = m.tenant_id
  JOIN homes_search_subscriptions s ON s.id = m.subscription_id AND s.tenant_id = m.tenant_id`;

const REQUEST_SELECT = `
  SELECT i.id AS interest_id, i.status AS interest_status, i.expressed_at AS expressed_at, i.updated_at AS interest_updated_at,
    (SELECT MAX(pc.expires_at) FROM platform_pending_confirmations pc WHERE pc.tenant_id = i.tenant_id
      AND pc.subject_id = i.id AND pc.domain = 'homes' AND pc.action_type = 'express_interest'
      AND pc.status IN ('awaiting_confirmation', 'expired')) AS review_expires_at,
    m.id AS match_id, m.status AS match_status, m.listing_id AS listing_id, l.version AS listing_version,
    m.listing_version AS match_listing_version, m.subscription_id AS subscription_id, s.version AS subscription_version,
    m.subscription_version AS match_subscription_version, m.seeker_participant_id AS seeker_participant_id,
    m.lister_participant_id AS lister_participant_id, m.eligibility_digest AS eligibility_digest, m.reason_json AS reason_json,
    l.apartment_type AS apartment_type, l.area_label AS area_label, l.rent_minor_units AS rent_minor_units,
    l.rent_period AS rent_period, l.rent_periods_due_upfront AS rent_periods_due_upfront,
    l.availability_date AS availability_date, l.fees_confirmed AS fees_confirmed, l.rental_costs_json,
    l.status AS listing_status, l.expires_at AS listing_expires_at,
    s.status AS search_status, s.expires_at AS search_expires_at, s.notification_consent AS notification_consent,
    c.status AS lister_consent, intro.id AS introduction_id, intro.introduced_at AS introduced_at
  FROM homes_interests i
  JOIN homes_matches m ON m.id = i.match_id AND m.tenant_id = i.tenant_id
  JOIN homes_listings l ON l.id = m.listing_id AND l.tenant_id = m.tenant_id
  JOIN homes_search_subscriptions s ON s.id = m.subscription_id AND s.tenant_id = m.tenant_id
  LEFT JOIN homes_introduction_consents c ON c.tenant_id = m.tenant_id AND c.match_id = m.id AND c.party = 'lister'
  LEFT JOIN homes_introductions intro ON intro.tenant_id = m.tenant_id AND intro.match_id = m.id`;

/** A stable, non identifying label for the other party before consent. */
export function maskedParticipantLabel(participantId: string): string {
  const suffix = participantId.replaceAll("-", "").slice(-4).toUpperCase();
  return suffix ? `Searcher ${suffix}` : "Searcher";
}

/** True when the match, listing and search behind a request are all still current. */
export function isCurrentConnectionRow(row: HomesConnectionMatchRow, now: string): boolean {
  return (
    row.listing_status === "published" &&
    !(row.listing_expires_at && row.listing_expires_at <= now) &&
    row.search_status === "active" &&
    row.notification_consent &&
    !(row.search_expires_at && row.search_expires_at <= now) &&
    row.match_listing_version === row.listing_version &&
    row.match_subscription_version === row.subscription_version
  );
}

/** The public listing facts a request can show. No coordinates, no contacts. */
export async function connectionListingSummary(
  db: AppDatabase,
  scope: HomesConnectionsScope,
  row: HomesConnectionMatchRow,
): Promise<HomesConnectionListingSummary> {
  return listingSummary(scope, row, await readHomesCostFees(db, scope.tenantId, [row.listing_id]));
}

function listingSummary(scope: HomesConnectionsScope, row: HomesConnectionMatchRow, fees: Map<string, HomesCostFee[]>): HomesConnectionListingSummary {
  const costs = homesCostBreakdown(
    {
      rentMinorUnits: row.rent_minor_units === null ? undefined : Number(row.rent_minor_units),
      rentPeriod: row.rent_period ?? undefined,
      rentPeriodsDueUpfront: row.rent_periods_due_upfront ?? undefined,
      feesConfirmed: row.fees_confirmed,
      ...(row.rental_costs_json ? { rentalCosts: JSON.parse(row.rental_costs_json) } : {}),
    },
    fees.get(row.listing_id) ?? [],
  );
  return {
    matchId: row.match_id,
    listingId: row.listing_id,
    ...listingTitle(scope, row),
    rentMinorUnits: row.rent_minor_units === null ? null : Number(row.rent_minor_units),
    rentPeriod: row.rent_period,
    availabilityDate: row.availability_date,
    reasons: parseReasons(row.reason_json),
    ...(costs.rentalCosts ? { rentalCosts: costs.rentalCosts } : {}),
    upfront: { knownMinorUnits: costs.knownUpfrontMinorUnits, complete: costs.complete, unknowns: costs.unknowns, lines: costs.lines },
  };
}

/** The detailed status of one request, for either side. */
export function connectionRequestStatus(row: HomesConnectionMatchRow, now = new Date().toISOString()): HomesConnectionRequestStatus {
  if (row.introduction_id) return "introduced";
  if (row.interest_status === "withdrawn") return "withdrawn";
  if (row.interest_status === "declined") return "declined";
  if (row.interest_status === "expired") return "expired";
  if (!isCurrentConnectionRow(row, now) || !["eligible", "interested"].includes(row.match_status)) return "expired";
  if (row.interest_status === "review" && row.review_expires_at && row.review_expires_at <= now) return "expired";
  if (row.interest_status === "review") return "awaiting_confirmation";
  if (row.lister_consent === "declined") return "declined";
  return "awaiting_approval";
}

/** Declines are canonical interest state even when no lister consent row was created. */
export function connectionListerConsent(row: Pick<HomesConnectionMatchRow, "interest_status" | "lister_consent">): HomesConnectionConsentState {
  if (row.interest_status === "declined" || row.lister_consent === "declined") return "declined";
  return row.lister_consent === "consented" ? "consented" : "pending";
}

/** Plain wording of what happens next. The app shows it as it is written. */
export function connectionNextStep(row: HomesConnectionMatchRow, status: HomesConnectionRequestStatus): string {
  switch (status) {
    case "awaiting_confirmation":
      return "You are reviewing this apartment. Send your interest to let the person who listed this apartment know.";
    case "awaiting_approval":
      return "Your interest was sent. The person who listed this apartment has to agree before contact details are shared.";
    case "introduced":
      return "Both of you agreed. You can now talk directly and arrange a visit.";
    case "declined":
      return "This request was declined. No contact details were shared.";
    case "withdrawn":
      return "You withdrew this request. No contact details were shared.";
    case "expired":
      return "This request expired before it was answered. No contact details were shared.";
  }
}

function seekerRows(db: AppDatabase, scope: HomesConnectionsScope) {
  return db.query<HomesConnectionMatchRow>(
    `${REQUEST_SELECT} WHERE i.tenant_id = $1 AND i.seeker_participant_id = $2 ORDER BY i.updated_at DESC, i.id DESC LIMIT 50`,
    [scope.tenantId, scope.participantId],
  );
}

function interestedRows(db: AppDatabase, scope: HomesConnectionsScope) {
  return db.query<HomesConnectionMatchRow>(
    `${REQUEST_SELECT} WHERE i.tenant_id = $1 AND m.lister_participant_id = $2 AND i.status IN ('expressed', 'declined')
      ORDER BY (i.expressed_at IS NULL), i.expressed_at DESC, i.id DESC LIMIT 50`,
    [scope.tenantId, scope.participantId],
  );
}

function introducedRows(db: AppDatabase, scope: HomesConnectionsScope) {
  return db.query<HomesConnectionMatchRow>(
    `${REQUEST_SELECT} WHERE i.tenant_id = $1 AND (m.seeker_participant_id = $2 OR m.lister_participant_id = $2) AND intro.id IS NOT NULL
      ORDER BY intro.introduced_at DESC, intro.id DESC LIMIT 50`,
    [scope.tenantId, scope.participantId],
  );
}

function listingTitle(scope: HomesConnectionsScope, row: HomesConnectionMatchRow) {
  return {
    apartmentType: row.apartment_type,
    areaLabel: row.lister_participant_id === scope.participantId ? row.area_label : publicHomesAreaLabel(row.area_label) ?? null,
  };
}

/** Only the fields used by the three tabs. Details and contacts stay on their own reads. */
export async function connectionsOverview(db: AppDatabase, scope: HomesConnectionsScope) {
  const now = new Date().toISOString();
  const [requests, people, connections] = await Promise.all([
    seekerRows(db, scope), interestedRows(db, scope), introducedRows(db, scope),
  ]);
  return {
    requests: requests.map((row) => ({
      interestId: row.interest_id!,
      matchId: row.match_id,
      listing: listingTitle(scope, row),
      updatedAt: row.interest_updated_at ?? row.match_id,
      status: connectionRequestStatus(row, now),
    })),
    people: people.map((row) => ({
      interestId: row.interest_id!,
      seeker: { label: maskedParticipantLabel(row.seeker_participant_id) },
      listing: listingTitle(scope, row),
      status: connectionRequestStatus(row, now),
    })),
    connections: connections.map((row) => ({
      introductionId: row.introduction_id!,
      matchId: row.match_id,
      interestId: row.interest_id!,
      viewerParty: row.seeker_participant_id === scope.participantId ? "seeker" : "lister",
      listing: listingTitle(scope, row),
      introducedAt: row.introduced_at ?? row.interest_updated_at ?? row.match_id,
    })),
  };
}

/** Every request the seeker sent, newest first. Feature 27 and 32. */
export async function listSeekerInterestRequests(db: AppDatabase, scope: HomesConnectionsScope, now = new Date().toISOString()): Promise<HomesInterestRequest[]> {
  const rows = await seekerRows(db, scope);
  const fees = await readHomesCostFees(db, scope.tenantId, rows.map((row) => row.listing_id));
  const requests: HomesInterestRequest[] = [];
  for (const row of rows) {
    const status = connectionRequestStatus(row, now);
    requests.push({
      interestId: row.interest_id!,
      matchId: row.match_id,
      listing: listingSummary(scope, row, fees),
      status,
      listerConsent: connectionListerConsent(row),
      expressedAt: row.expressed_at,
      updatedAt: row.interest_updated_at ?? row.match_id,
      nextStep: connectionNextStep(row, status),
    });
  }
  return requests;
}

/** Requests waiting on the lister, plus the ones already answered. Feature 28. */
export async function listInterestedPeople(db: AppDatabase, scope: HomesConnectionsScope, now = new Date().toISOString()): Promise<HomesInterestedPerson[]> {
  const rows = await interestedRows(db, scope);
  const fees = await readHomesCostFees(db, scope.tenantId, rows.map((row) => row.listing_id));
  const people: HomesInterestedPerson[] = [];
  for (const row of rows) {
    const status = connectionRequestStatus(row, now);
    people.push({
      interestId: row.interest_id!,
      matchId: row.match_id,
      listing: listingSummary(scope, row, fees),
      status,
      seeker: { label: maskedParticipantLabel(row.seeker_participant_id) },
      expressedAt: row.expressed_at,
      updatedAt: row.interest_updated_at ?? row.match_id,
    });
  }
  return people;
}

/** Applies the contact owner's privacy switch to a canonical participant relationship. */
export async function readHomesConnectionContact(db: AppDatabase, scope: HomesConnectionsScope, ownerParticipantId: string): Promise<HomesConnectionContactProjection> {
  return (await readContacts(db, scope, [ownerParticipantId])).get(ownerParticipantId)!;
}

/** One contact decision per requested person, from a single read. */
async function readContacts(db: AppDatabase, scope: HomesConnectionsScope, ownerParticipantIds: string[]): Promise<Map<string, HomesConnectionContactProjection>> {
  if (!ownerParticipantIds.length) return new Map();
  // An erased owner has no contact to show, and a revoked introduction discloses nothing.
  const rows = await db.query<{ id: string; canonical_phone: string; contact_visible: boolean; introduced: boolean }>(`
    SELECT p.id, p.canonical_phone, COALESCE(privacy.contact_visible_after_introduction, TRUE) AS contact_visible,
      EXISTS(SELECT 1 FROM homes_introductions intro WHERE intro.tenant_id = p.tenant_id AND intro.status = 'introduced'
        AND intro.disclosure_revoked_at IS NULL
        AND ((intro.seeker_participant_id = $3 AND intro.lister_participant_id = p.id)
          OR (intro.lister_participant_id = $3 AND intro.seeker_participant_id = p.id))) AS introduced
    FROM homes_participants p LEFT JOIN homes_mobile_privacy_settings privacy ON privacy.tenant_id = p.tenant_id AND privacy.participant_id = p.id
    WHERE p.tenant_id = $1 AND p.id = ANY($2::text[]) AND p.erased_at IS NULL`, [scope.tenantId, [...new Set(ownerParticipantIds)], scope.participantId]);
  const owners = new Map(rows.map((row) => [row.id, row]));
  return new Map(ownerParticipantIds.map((ownerParticipantId) => {
    const owner = owners.get(ownerParticipantId);
    const isOwner = scope.participantId === ownerParticipantId;
    const visible = !!owner && homesContactVisible({
      owner: isOwner, staff: scope.authorizedStaff, introduced: owner.introduced, contactVisibleAfterIntroduction: owner.contact_visible,
    });
    return [ownerParticipantId, { visible, canonicalPhone: visible ? owner!.canonical_phone : null,
      basis: !visible ? "not_authorized" : isOwner ? "owner" : scope.authorizedStaff ? "staff" : "completed_introduction" }];
  }));
}

/** A completed introduction with the contact details both sides agreed to share. Feature 31. */
export async function listIntroducedConnections(
  db: AppDatabase,
  scope: HomesConnectionsScope,
): Promise<Array<{ introductionId: string; matchId: string; interestId: string; viewerParty: "seeker" | "lister"; listing: HomesConnectionListingSummary; otherPartyPhone: string | null; contact: HomesConnectionContactProjection; introducedAt: string }>> {
  const rows = await introducedRows(db, scope);
  const connections: Array<{ introductionId: string; matchId: string; interestId: string; viewerParty: "seeker" | "lister"; listing: HomesConnectionListingSummary; otherPartyPhone: string | null; contact: HomesConnectionContactProjection; introducedAt: string }> = [];
  const otherParty = (row: HomesConnectionMatchRow) => row.seeker_participant_id === scope.participantId ? row.lister_participant_id : row.seeker_participant_id;
  const fees = await readHomesCostFees(db, scope.tenantId, rows.map((row) => row.listing_id));
  const contacts = await readContacts(db, scope, rows.map(otherParty));
  for (const row of rows) {
    const contact = contacts.get(otherParty(row))!;
    connections.push({
      introductionId: row.introduction_id!,
      matchId: row.match_id,
      interestId: row.interest_id!,
      viewerParty: row.seeker_participant_id === scope.participantId ? "seeker" : "lister",
      listing: listingSummary(scope, row, fees),
      otherPartyPhone: contact.canonicalPhone,
      contact,
      introducedAt: row.introduced_at ?? row.interest_updated_at ?? row.match_id,
    });
  }
  return connections;
}

/** One request, read with the same rules the lists use. */
export async function loadConnectionRequest(
  db: AppDatabase,
  tenantId: string,
  interestId: string,
): Promise<HomesConnectionMatchRow | undefined> {
  return await db.queryOne<HomesConnectionMatchRow>(`${REQUEST_SELECT} WHERE i.tenant_id = $1 AND i.id = $2`, [tenantId, interestId]);
}

/** One match, read with the listing and search state behind it. */
export async function loadConnectionMatch(
  db: AppDatabase,
  tenantId: string,
  matchId: string,
): Promise<HomesConnectionMatchRow | undefined> {
  return await db.queryOne<HomesConnectionMatchRow>(`${MATCH_SELECT} WHERE m.tenant_id = $1 AND m.id = $2`, [tenantId, matchId]);
}

function parseReasons(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
