import type { AppDatabase } from "../../shared/db";

import { assertStaffTenant, requireStaffCapability } from "./capability";
import type { StaffActor, StaffPerformanceDashboard, StaffPerformanceDashboardFilter, StaffPerformanceMetricDefinition } from "./types";

type Window = { from: string | null; to: string | null; area: string | null };

function inWindow(column: string): string {
  return `AND (${column} >= $2 OR $2::text IS NULL) AND (${column} <= $3 OR $3::text IS NULL)`;
}

/**
 * Every dashboard query carries the same four parameters (tenant, from, to,
 * area). The tail keeps the parameter list stable for queries that do not use
 * every placeholder, without changing what they count.
 */
const PARAMETER_TAIL = " AND ($2::text IS NOT DISTINCT FROM $2::text)"
  + " AND ($3::text IS NOT DISTINCT FROM $3::text)"
  + " AND ($4::text IS NOT DISTINCT FROM $4::text)";

/**
 * The staff performance dashboard. Every number comes from a Homes record that
 * the domain wrote, and every metric states its formula and its source table
 * so a reader can recompute it. Nothing is estimated or filled in.
 */
export async function staffPerformanceDashboard(
  db: AppDatabase,
  actor: StaffActor,
  filter: StaffPerformanceDashboardFilter = {},
): Promise<StaffPerformanceDashboard> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canViewPerformanceDashboard");
  const window: Window = {
    from: filter.fromTimestamp?.trim() || null,
    to: filter.toTimestamp?.trim() || null,
    area: filter.areaLabel?.trim() || null,
  };
  for (const date of [window.from, window.to]) if (date && (!/^\d{4}-\d{2}-\d{2}T/.test(date) || !Number.isFinite(Date.parse(date)))) throw new Error("Dashboard dates must be ISO timestamps.");
  if (window.from && window.to && Date.parse(window.from) > Date.parse(window.to)) throw new Error("Dashboard start must precede its end.");
  if (window.from) window.from = new Date(window.from).toISOString();
  if (window.to) window.to = new Date(window.to).toISOString();
  const params = [actor.tenantId, window.from, window.to, window.area];
  const scalar = async (sql: string): Promise<number | null> => {
    const row = await db.queryOne<{ value: string | number | null }>(`${sql}${PARAMETER_TAIL}`, params);
    if (row?.value === null || row?.value === undefined) return null;
    const value = Number(row.value);
    return Number.isFinite(value) ? value : null;
  };

  const listingPopulation = `listings.tenant_id = $1 ${inWindow("listings.created_at")} AND (listings.area_label = $4 OR $4::text IS NULL)`;
  const listingRows = `FROM homes_listings listings WHERE ${listingPopulation}`;

  const listingsCreated = (await scalar(`SELECT COUNT(*) AS value ${listingRows}`)) ?? 0;
  const listingsPublished = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_listing_events events
     JOIN homes_listings listings ON listings.id = events.listing_id AND listings.tenant_id = events.tenant_id
     WHERE events.tenant_id = $1 AND events.event_type = 'listing_published' ${inWindow("events.created_at")}
       AND (listings.area_label = $4 OR $4::text IS NULL)`,
  )) ?? 0;
  const listingsRejected = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_listing_events events
     JOIN homes_listings listings ON listings.id = events.listing_id AND listings.tenant_id = events.tenant_id
     WHERE events.tenant_id = $1 AND events.event_type = 'listing_rejected' ${inWindow("events.created_at")}
       AND (listings.area_label = $4 OR $4::text IS NULL)`,
  )) ?? 0;
  const listingsWithCanonicalCoordinates = (await scalar(
    `SELECT COUNT(*) AS value ${listingRows} AND listings.latitude IS NOT NULL AND listings.longitude IS NOT NULL`,
  )) ?? 0;
  const listingsWithExteriorMedia = (await scalar(
    `SELECT COUNT(DISTINCT listings.id) AS value FROM homes_listings listings
     JOIN homes_listing_media media ON media.listing_id = listings.id AND media.tenant_id = listings.tenant_id
     WHERE ${listingPopulation} AND media.classification IN ('exterior','surroundings') AND media.status = 'approved'`,
  )) ?? 0;
  const activeSearches = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_search_subscriptions searches
     WHERE searches.tenant_id = $1 AND searches.status = 'active'
       AND (searches.area_label = $4 OR $4::text IS NULL)`,
  )) ?? 0;
  const qualifiedMatches = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_matches matches
     JOIN homes_listings listings ON listings.id = matches.listing_id AND listings.tenant_id = matches.tenant_id
     WHERE matches.tenant_id = $1 ${inWindow("matches.created_at")}
       AND (listings.area_label = $4 OR $4::text IS NULL)`,
  )) ?? 0;
  const deliveredAlerts = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_match_alerts alerts JOIN homes_matches matches ON matches.id = alerts.match_id AND matches.tenant_id = alerts.tenant_id JOIN homes_listings listings ON listings.id = matches.listing_id AND listings.tenant_id = matches.tenant_id WHERE (listings.area_label = $4 OR $4::text IS NULL) AND alerts.tenant_id = $1 AND alerts.status = 'delivered' ${inWindow("alerts.delivered_at")}`,
  )) ?? 0;
  const interestsExpressed = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_interests interests JOIN homes_listings listings ON listings.id = interests.listing_id AND listings.tenant_id = interests.tenant_id WHERE (listings.area_label = $4 OR $4::text IS NULL) AND interests.tenant_id = $1 AND interests.expressed_at IS NOT NULL ${inWindow("interests.expressed_at")}`,
  )) ?? 0;
  const introductionsCompleted = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_introductions introductions JOIN homes_listings listings ON listings.id = introductions.listing_id AND listings.tenant_id = introductions.tenant_id WHERE (listings.area_label = $4 OR $4::text IS NULL) AND introductions.tenant_id = $1 ${inWindow("introductions.introduced_at")}`,
  )) ?? 0;
  const abuseReportsTotal = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_listing_reports reports JOIN homes_listings listings ON listings.id = reports.listing_id AND listings.tenant_id = reports.tenant_id WHERE (listings.area_label = $4 OR $4::text IS NULL) AND reports.tenant_id = $1 ${inWindow("reports.created_at")}`,
  )) ?? 0;
  const abuseReportsOpen = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_listing_reports reports JOIN homes_listings listings ON listings.id = reports.listing_id AND listings.tenant_id = reports.tenant_id WHERE (listings.area_label = $4 OR $4::text IS NULL) AND reports.tenant_id = $1 AND reports.status IN ('open','reviewing')`,
  )) ?? 0;
  const abuseReportsResolved = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_listing_reports reports JOIN homes_listings listings ON listings.id = reports.listing_id AND listings.tenant_id = reports.tenant_id WHERE (listings.area_label = $4 OR $4::text IS NULL) AND reports.tenant_id = $1 AND reports.status = 'resolved' ${inWindow("reports.reviewed_at")}`,
  )) ?? 0;
  const notificationOptOuts = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_search_events events JOIN homes_search_subscriptions searches ON searches.id = events.subscription_id AND searches.tenant_id = events.tenant_id WHERE (searches.area_label = $4 OR $4::text IS NULL) AND events.tenant_id = $1
       AND events.event_type IN ('search_paused','search_deleted','search_expired') ${inWindow("events.created_at")}`,
  )) ?? 0;
  const searchActivations = (await scalar(
    `SELECT COUNT(*) AS value FROM homes_search_events events JOIN homes_search_subscriptions searches ON searches.id = events.subscription_id AND searches.tenant_id = events.tenant_id WHERE (searches.area_label = $4 OR $4::text IS NULL) AND events.tenant_id = $1 AND events.event_type = 'search_activated' ${inWindow("events.created_at")}`,
  )) ?? 0;
  const activeAccessGrants = window.area ? null : (await scalar(
    `SELECT COUNT(*) AS value FROM homes_access_grants grants WHERE grants.tenant_id = $1 AND grants.status = 'active'
       AND (grants.expires_at IS NULL OR grants.expires_at::timestamptz > CURRENT_TIMESTAMP)`,
  )) ?? 0;
  const listingCompletionSecondsAverage = await scalar(
    `SELECT AVG(EXTRACT(EPOCH FROM (listings.published_at::timestamptz - listings.created_at::timestamptz))) AS value
     FROM homes_listings listings WHERE listings.tenant_id = $1 AND listings.published_at IS NOT NULL ${inWindow("listings.published_at")}
       AND (listings.area_label = $4 OR $4::text IS NULL)`,
  );
  const publicationToFirstInterestSecondsAverage = await scalar(
    `SELECT AVG(EXTRACT(EPOCH FROM (first_interest.expressed_at::timestamptz - listings.published_at::timestamptz))) AS value
     FROM homes_listings listings JOIN LATERAL (
       SELECT MIN(interests.expressed_at) AS expressed_at FROM homes_interests interests
       WHERE interests.tenant_id = listings.tenant_id AND interests.listing_id = listings.id AND interests.expressed_at IS NOT NULL
     ) first_interest ON first_interest.expressed_at IS NOT NULL
     WHERE listings.tenant_id = $1 AND listings.published_at IS NOT NULL ${inWindow("listings.published_at")}
       AND (listings.area_label = $4 OR $4::text IS NULL)`,
  );
  const distinctSearchesMatched = (await scalar(
    `SELECT COUNT(DISTINCT matches.subscription_id) AS value FROM homes_matches matches
     JOIN homes_listings listings ON listings.id = matches.listing_id AND listings.tenant_id = matches.tenant_id
     WHERE matches.tenant_id = $1 ${inWindow("matches.created_at")} AND (listings.area_label = $4 OR $4::text IS NULL)`,
  )) ?? 0;

  const metrics = {
    listingsCreated,
    listingsPublished,
    listingsRejected,
    listingsWithCanonicalCoordinates,
    listingsWithExteriorMedia,
    activeSearches,
    qualifiedMatches,
    deliveredAlerts,
    interestsExpressed,
    introductionsCompleted,
    abuseReportsTotal,
    abuseReportsOpen,
    abuseReportsResolved,
    notificationOptOuts,
    activeAccessGrants,
    listingCompletionSecondsAverage,
    publicationToFirstInterestSecondsAverage,
    qualifiedMatchRate: distinctSearchesMatched === 0 ? 0 : qualifiedMatches / distinctSearchesMatched,
    alertToInterestRate: deliveredAlerts === 0 ? 0 : interestsExpressed / deliveredAlerts,
    introductionRate: interestsExpressed === 0 ? 0 : introductionsCompleted / interestsExpressed,
    duplicateOrAbuseRate: listingsCreated === 0 ? 0 : abuseReportsTotal / listingsCreated,
    notificationOptOutRate: searchActivations === 0 ? 0 : notificationOptOuts / searchActivations,
  };

  const definitions: StaffPerformanceMetricDefinition[] = [
    { key: "listingsCreated", label: "Listings created", value: metrics.listingsCreated, unit: "count", formula: "count(homes_listings) created in the window", sourceTable: "homes_listings" },
    { key: "listingsPublished", label: "Listings published", value: metrics.listingsPublished, unit: "count", formula: "count(homes_listing_events where event_type = 'listing_published')", sourceTable: "homes_listing_events" },
    { key: "listingsRejected", label: "Listings rejected", value: metrics.listingsRejected, unit: "count", formula: "count(homes_listing_events where event_type = 'listing_rejected')", sourceTable: "homes_listing_events" },
    { key: "listingsWithCanonicalCoordinates", label: "Listings with a private pinned location", value: metrics.listingsWithCanonicalCoordinates, unit: "count", formula: "count(homes_listings where latitude is not null and longitude is not null)", sourceTable: "homes_listings" },
    { key: "listingsWithExteriorMedia", label: "Listings with approved exterior media", value: metrics.listingsWithExteriorMedia, unit: "count", formula: "count(distinct homes_listings.id joined to approved exterior or surroundings media)", sourceTable: "homes_listing_media" },
    { key: "activeSearches", label: "Active searches now", value: metrics.activeSearches, unit: "count", formula: "count(homes_search_subscriptions where status = 'active') at generation time", sourceTable: "homes_search_subscriptions" },
    { key: "qualifiedMatches", label: "Qualified matches", value: metrics.qualifiedMatches, unit: "count", formula: "count(homes_matches) created in the window", sourceTable: "homes_matches" },
    { key: "deliveredAlerts", label: "Delivered match alerts", value: metrics.deliveredAlerts, unit: "count", formula: "count(delivered alerts by delivered_at in the window)", sourceTable: "homes_match_alerts" },
    { key: "interestsExpressed", label: "Interests expressed", value: metrics.interestsExpressed, unit: "count", formula: "count(homes_interests where expressed_at is not null) in the window", sourceTable: "homes_interests" },
    { key: "introductionsCompleted", label: "Introductions completed", value: metrics.introductionsCompleted, unit: "count", formula: "count(homes_introductions) introduced in the window", sourceTable: "homes_introductions" },
    { key: "abuseReportsTotal", label: "Abuse reports received", value: metrics.abuseReportsTotal, unit: "count", formula: "count(homes_listing_reports) created in the window", sourceTable: "homes_listing_reports" },
    { key: "abuseReportsOpen", label: "Abuse reports open now", value: metrics.abuseReportsOpen, unit: "count", formula: "count(homes_listing_reports where status in ('open','reviewing')) at generation time", sourceTable: "homes_listing_reports" },
    { key: "abuseReportsResolved", label: "Abuse reports resolved", value: metrics.abuseReportsResolved, unit: "count", formula: "count(homes_listing_reports where status = 'resolved') reviewed in the window", sourceTable: "homes_listing_reports" },
    { key: "notificationOptOuts", label: "Notification opt-outs", value: metrics.notificationOptOuts, unit: "count", formula: "count(homes_search_events where event_type in ('search_paused','search_deleted','search_expired'))", sourceTable: "homes_search_events" },
    { key: "activeAccessGrants", label: "Active urgency passes now", value: metrics.activeAccessGrants, unit: "count", formula: "count(active unexpired grants) now; unavailable with an area filter because grants have no area", sourceTable: "homes_access_grants" },
    { key: "listingCompletionSecondsAverage", label: "Average listing completion", value: metrics.listingCompletionSecondsAverage, unit: "seconds", formula: "avg(published_at - created_at) over listings published in the window", sourceTable: "homes_listings" },
    { key: "publicationToFirstInterestSecondsAverage", label: "Average time to first interest", value: metrics.publicationToFirstInterestSecondsAverage, unit: "seconds", formula: "avg(first interest expressed_at - published_at) over listings published in the window", sourceTable: "homes_listings, homes_interests" },
    { key: "qualifiedMatchRate", label: "Matches per matched search", value: metrics.qualifiedMatchRate, unit: "ratio", formula: "qualifiedMatches / distinct matched searches", sourceTable: "homes_matches" },
    { key: "alertToInterestRate", label: "Interest per delivered alert", value: metrics.alertToInterestRate, unit: "ratio", formula: "interestsExpressed / deliveredAlerts", sourceTable: "homes_match_alerts, homes_interests" },
    { key: "introductionRate", label: "Introductions per expressed interest", value: metrics.introductionRate, unit: "ratio", formula: "introductionsCompleted / interestsExpressed", sourceTable: "homes_introductions, homes_interests" },
    { key: "duplicateOrAbuseRate", label: "Reports per created listing", value: metrics.duplicateOrAbuseRate, unit: "ratio", formula: "abuseReportsTotal / listingsCreated", sourceTable: "homes_listing_reports, homes_listings" },
    { key: "notificationOptOutRate", label: "Opt-outs per activated search", value: metrics.notificationOptOutRate, unit: "ratio", formula: "notificationOptOuts / search activations", sourceTable: "homes_search_events" },
  ];

  return {
    tenantId: actor.tenantId,
    filter: { fromTimestamp: window.from, toTimestamp: window.to, areaLabel: window.area },
    generatedAt: new Date().toISOString(),
    metrics,
    definitions,
  };
}
