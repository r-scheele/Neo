import type { AppDatabase } from "../../shared/db";
import { homesAwaitingTravelEvidence, homesMeasuredWithoutAlert, homesRepairCutOffAlerts, recordHomesTravelEvidence } from "../homes-matching";
import { homesSafeViewportFor } from "./location";
import { homesGreatCircleDistanceKm } from "./geo";
import { homesCachedRoute, homesCoordinateKey, homesStoreRoute } from "./providers/cache";
import type {
  HomesDistanceComparisonSummary,
  HomesRequestPriority,
  HomesRouteDistanceEstimate,
  HomesRoutingProviderAdapter,
  HomesStraightLineDistanceSummary,
  HomesTravelMode,
} from "./types";

export const HOMES_TRAVEL_MODES: readonly HomesTravelMode[] = ["driving", "walking", "transit"];

export type HomesMatchLocationContext = {
  distanceBasis?: "public_area" | "property";
  tenantId: string;
  listingId: string;
  subscriptionId: string;
  listingLatitude?: number;
  listingLongitude?: number;
  searchLatitude?: number;
  searchLongitude?: number;
  listingAreaLabel?: string;
  maxDistanceKm?: number;
  desiredTravelMinutes?: number;
  travelMode?: HomesTravelMode;
};

/** All pre-consent observations use one fixed public point, never the hidden property. */
export function homesClientDistanceContext(context: HomesMatchLocationContext, precisionAuthorized = false): HomesMatchLocationContext {
  if (precisionAuthorized) return { ...context, distanceBasis: "property" };
  if (context.listingLatitude === undefined || context.listingLongitude === undefined) return { ...context, distanceBasis: "public_area" };
  const viewport = homesSafeViewportFor({ latitude: context.listingLatitude, longitude: context.listingLongitude }, context.listingAreaLabel);
  return { ...context, listingLatitude: viewport.approximateCenter.latitude, listingLongitude: viewport.approximateCenter.longitude, distanceBasis: "public_area" };
}

/**
 * Straight-line distance between the seeker's private reference and the
 * property. It is a great-circle measurement on a sphere, so it is reported
 * with `evidenceType: "great_circle"` and is never presented as a road,
 * walking or transit distance.
 */
export function homesStraightLineSummary(context: HomesMatchLocationContext): HomesStraightLineDistanceSummary {
  const maxDistanceKm = context.maxDistanceKm ?? null;
  if (context.searchLatitude === undefined || context.searchLongitude === undefined
    || context.listingLatitude === undefined || context.listingLongitude === undefined) {
    return {
      distanceBasis: context.distanceBasis ?? "property",
      distanceKm: null,
      evidenceType: null,
      withinSearchLimit: null,
      maxDistanceKm,
      explanation: "Straight-line distance needs both a reference point and a property point. One of them is missing.",
    };
  }
  const distanceKm = homesGreatCircleDistanceKm(
    { latitude: context.searchLatitude, longitude: context.searchLongitude },
    { latitude: context.listingLatitude, longitude: context.listingLongitude },
  );
  return {
    distanceBasis: context.distanceBasis ?? "property",
    distanceKm,
    evidenceType: "great_circle",
    withinSearchLimit: maxDistanceKm === null || context.distanceBasis === "public_area" ? null : distanceKm <= maxDistanceKm,
    maxDistanceKm,
    explanation: context.distanceBasis === "public_area" ? "Approximate distance to the public area centre, not the private property pin. The exact measurement stays private for matching." : "Straight-line distance is measured as the crow flies. It is not a driving, walking or transit route.",
  };
}

function unavailableEstimate(
  travelMode: HomesTravelMode,
  provider: string,
  attribution: string,
  reason: string,
  desiredTravelMinutes: number | null,
): HomesRouteDistanceEstimate {
  return {
    distanceBasis: "property",
    status: "unavailable",
    travelMode,
    provider,
    attribution,
    routeDistanceMeters: null,
    routeDistanceKm: null,
    durationMinutes: null,
    observedAt: null,
    freshUntil: null,
    evidenceId: null,
    withinDesiredTravelMinutes: null,
    desiredTravelMinutes,
    reason,
    privacyRedacted: true,
  };
}

/**
 * A real route distance and time from a routing provider.
 *
 * The provider is asked for distance and duration only. No geometry is
 * requested, the provider's own payload is never returned, and the result
 * carries no coordinate, so a route can never leak where a hidden property is.
 */
export async function homesRouteEstimate(context: HomesMatchLocationContext, travelMode: HomesTravelMode, provider: HomesRoutingProviderAdapter | undefined, options: { now?: string; freshnessSeconds?: number } = {}): Promise<HomesRouteDistanceEstimate> {
  return { ...await privateRouteEstimate(context, travelMode, provider, options), distanceBasis: context.distanceBasis ?? "property" };
}

async function privateRouteEstimate(
  context: HomesMatchLocationContext,
  travelMode: HomesTravelMode,
  provider: HomesRoutingProviderAdapter | undefined,
  options: { now?: string; freshnessSeconds?: number } = {},
): Promise<HomesRouteDistanceEstimate> {
  const desiredTravelMinutes = context.desiredTravelMinutes ?? null;
  const attribution = provider?.attribution ?? "No routing provider is configured";
  if (!provider) {
    return unavailableEstimate(travelMode, "none", attribution, "No routing provider is configured for this deployment.", desiredTravelMinutes);
  }
  if (context.searchLatitude === undefined || context.searchLongitude === undefined
    || context.listingLatitude === undefined || context.listingLongitude === undefined) {
    return {
      ...unavailableEstimate(travelMode, provider.provider, attribution, "A route needs both a reference point and a property point. One of them is missing.", desiredTravelMinutes),
      status: "missing_coordinates",
    };
  }
  const cacheKey = `${context.tenantId}:${provider.provider}:${travelMode}:${homesCoordinateKey(context.searchLatitude, context.searchLongitude)}:${homesCoordinateKey(context.listingLatitude, context.listingLongitude)}`;
  const cachedCandidate = homesCachedRoute(cacheKey);
  const cached = cachedCandidate && Date.parse(cachedCandidate.observedAt) <= Date.parse(options.now ?? new Date().toISOString()) ? cachedCandidate : undefined;
  const result = cached ?? await provider.computeRoute({
    originLatitude: context.searchLatitude,
    originLongitude: context.searchLongitude,
    destinationLatitude: context.listingLatitude,
    destinationLongitude: context.listingLongitude,
    travelMode,
    ...(options.now ? { now: options.now } : {}),
  });
  if (!cached && result.status === "ok") {
    homesStoreRoute(cacheKey, result, (options.freshnessSeconds ?? 900) * 1000);
  }
  if (result.status !== "ok") {
    return {
      distanceBasis: context.distanceBasis ?? "property",
      status: result.status === "provider_error" ? "provider_error" : "unavailable",
      travelMode,
      provider: result.provider,
      attribution: result.attribution,
      routeDistanceMeters: null,
      routeDistanceKm: null,
      durationMinutes: null,
      observedAt: result.observedAt,
      freshUntil: result.freshUntil,
      evidenceId: null,
      withinDesiredTravelMinutes: null,
      desiredTravelMinutes,
      ...(result.reason ? { reason: result.reason } : {}),
      privacyRedacted: true,
    };
  }
  if (!Number.isFinite(result.distanceMeters) || !Number.isFinite(result.durationSeconds)
    || (result.distanceMeters ?? -1) < 0 || (result.durationSeconds ?? -1) < 0
    || !Number.isFinite(Date.parse(result.observedAt)) || !Number.isFinite(Date.parse(result.freshUntil))
    || Date.parse(result.observedAt) > Date.parse(options.now ?? new Date().toISOString())
    || Date.parse(result.freshUntil) <= Date.parse(options.now ?? new Date().toISOString())) {
    return unavailableEstimate(travelMode, result.provider, result.attribution, "The routing provider has no fresh, valid route estimate.", desiredTravelMinutes);
  }
  const durationMinutes = result.durationSeconds === undefined ? null : Math.max(1, Math.ceil(result.durationSeconds / 60));
  return {
    distanceBasis: context.distanceBasis ?? "property",
    status: "ok",
    travelMode,
    provider: result.provider,
    attribution: result.attribution,
    routeDistanceMeters: Math.round(result.distanceMeters ?? 0),
    routeDistanceKm: Math.round((result.distanceMeters ?? 0) / 10) / 100,
    durationMinutes,
    observedAt: result.observedAt,
    freshUntil: result.freshUntil,
    evidenceId: null,
    withinDesiredTravelMinutes: context.distanceBasis !== "public_area" && durationMinutes !== null && desiredTravelMinutes !== null ? durationMinutes <= desiredTravelMinutes : null,
    desiredTravelMinutes,
    privacyRedacted: true,
  };
}

/**
 * The straight-line measurement and the provider route for every travel mode,
 * side by side. The two are never merged: a route distance is not a
 * straight-line distance and is not labelled as one.
 */
export async function homesDistanceComparison(
  context: HomesMatchLocationContext,
  provider: HomesRoutingProviderAdapter | undefined,
  options: { now?: string; freshnessSeconds?: number } = {},
): Promise<HomesDistanceComparisonSummary> {
  const routesByMode = {} as Record<HomesTravelMode, HomesRouteDistanceEstimate>;
  for (const mode of HOMES_TRAVEL_MODES) {
    routesByMode[mode] = await homesRouteEstimate(context, mode, provider, options);
  }
  return {
    matchId: "",
    listingId: context.listingId,
    subscriptionId: context.subscriptionId,
    straightLine: homesStraightLineSummary(context),
    routesByMode,
    activeTravelMode: context.travelMode ?? "driving",
  };
}

/**
 * Records fresh provider travel evidence for a listing and search.
 *
 * This is the write side of travel-time matching: the Homes matcher reads
 * `homes_travel_evidence` when a search asks for a maximum travel time, and
 * until a provider answer is recorded there is no evidence to match on.
 */
export async function homesRefreshTravelEvidence(
  db: AppDatabase,
  context: HomesMatchLocationContext,
  provider: HomesRoutingProviderAdapter | undefined,
  options: { now?: string; freshnessSeconds?: number } = {},
): Promise<{ estimate: HomesRouteDistanceEstimate; evidenceId: string | null }> {
  const travelMode = context.travelMode ?? "driving";
  const estimate = await homesRouteEstimate({ ...context, travelMode }, travelMode, provider, options);
  if (estimate.status !== "ok" || estimate.durationMinutes === null || !estimate.observedAt || !estimate.freshUntil) {
    return { estimate, evidenceId: null };
  }
  const evidenceId = await recordHomesTravelEvidence(db, {
    tenantId: context.tenantId,
    listingId: context.listingId,
    subscriptionId: context.subscriptionId,
    provider: estimate.provider,
    travelMode,
    durationMinutes: estimate.durationMinutes,
    observedAt: estimate.observedAt,
    freshUntil: estimate.freshUntil,
    providerReference: `${estimate.provider}:${travelMode}:${estimate.routeDistanceMeters ?? 0}:${estimate.durationMinutes}`,
    ...(options.now ? { now: options.now } : {}),
  });
  return { estimate: { ...estimate, evidenceId }, evidenceId };
}

/** The most homes put in one `computeRoutes` request, which keeps the address of the request short. */
const HOMES_PER_BATCH = 100;

/** The part of a travel time's life after which a run asks nothing more. */
const RUN_SHARE_OF_FRESHNESS = 2 / 3;
/** The limit of a run until it has a travel time to go by: the same share of the default 15 minutes. */
const LONGEST_RUN_MS = 900_000 * RUN_SHARE_OF_FRESHNESS;

/**
 * When a home last got no travel time, by search and home. Such a home goes behind the ones not tried yet;
 * otherwise two that always fail would end every run before the rest. Kept in this process only: after a
 * restart they are tried first once more, and the refresh after that goes past them. `alone` marks a home that
 * failed when it was asked about by itself: it may be what breaks a batch, so it stays out of the next ones.
 */
const failedAt = new Map<string, { at: string; alone: boolean }>();
const FAILURES_KEPT = 10_000;
const FAILURE_KEPT_MS = 7 * 24 * 60 * 60_000;

function rememberFailure(key: string, now: string, alone: boolean): void {
  failedAt.delete(key);
  failedAt.set(key, { at: now, alone });
  // The oldest come first in a Map.
  for (const [oldest, { at }] of failedAt) {
    if (failedAt.size <= FAILURES_KEPT && Date.parse(now) - Date.parse(at) <= FAILURE_KEPT_MS) break;
    failedAt.delete(oldest);
  }
}

export type HomesSearchMeasuring = {
  now?: string;
  /** Matches one home. Called as soon as its travel time is stored, so a run that stops loses nothing it measured. */
  matchHome?: (listingId: string) => Promise<unknown>;
  /** `open` homes have no answer yet, or no match yet. A matched home whose alert waits is not one of them. Called when the work is known and after each home. */
  onProgress?: (progress: { open: number; unavailable: number }) => void;
  /** Place in the line for a shared public server, asked again for each home. */
  priority?: () => HomesRequestPriority;
};

/**
 * Prepare real travel evidence before the first time-limited match exists.
 *
 * Asks only about homes that already pass every other rule, and about all of
 * them. Each home is read again just before it is asked about, so a changed or
 * withdrawn home is never measured on old facts. Homes that were never tried
 * come first, then the ones tried longest ago; homes that only have an alert
 * waiting come last. One bad home can break a whole batch, so the homes of a
 * failed batch are asked about one by one. When the service is busy or refuses,
 * or fails twice in a row, the remaining homes stay unknown. A run also stops well before its first
 * travel times expire. The next refresh goes on from there.
 */
export async function homesRefreshSearchTravelEvidence(
  db: AppDatabase,
  scope: { tenantId: string; participantId: string; subscriptionId: string },
  providers: { routing?: HomesRoutingProviderAdapter },
  options: HomesSearchMeasuring = {},
): Promise<{ recorded: number; unavailable: number }> {
  const clock = () => options.now ?? new Date().toISOString();
  const search = await db.queryOne<{
    reference_latitude: string | number | null; reference_longitude: string | number | null;
    desired_travel_minutes: number | null; travel_mode: HomesTravelMode | null; max_distance_km: string | number | null;
    status: string; version: number;
  }>(`SELECT reference_latitude, reference_longitude, desired_travel_minutes, travel_mode, max_distance_km, status, version
      FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2 AND id = $3 AND status <> 'deleted'`,
    [scope.tenantId, scope.participantId, scope.subscriptionId]);
  if (!search) throw new Error("Homes search unavailable.");
  if (search.status !== "active" || search.desired_travel_minutes === null || !search.travel_mode) return { recorded: 0, unavailable: 0 };
  if (search.reference_latitude === null || search.reference_longitude === null) return { recorded: 0, unavailable: 1 };
  const travelMode = search.travel_mode;
  const origin = { searchLatitude: Number(search.reference_latitude), searchLongitude: Number(search.reference_longitude) };
  const startedAt = performance.now();
  if (options.matchHome) await homesRepairCutOffAlerts(db, { ...scope, now: clock() });
  const failureKey = (listingId: string) => JSON.stringify([scope.tenantId, scope.subscriptionId, listingId]);
  const homes = ((await homesAwaitingTravelEvidence(db, { ...scope, now: clock() }))?.homes ?? []).map((home) => {
    const { at: failed, alone } = failedAt.get(failureKey(home.listingId)) ?? { at: "", alone: false };
    return { ...home, alone, order: `${home.matched ? 1 : 0}${failed > home.measuredAt ? failed : home.measuredAt}` };
  }).sort((left, right) => left.order < right.order ? -1 : left.order > right.order ? 1 : 0);
  const waiting = homes.map((home) => home.listingId);
  const unmatched = homes.filter((home) => !home.matched).length;
  /** The homes without a match from this place in the order on. */
  const unmatchedFrom = (place: number) => Math.max(0, unmatched - place);
  const leftOver = options.matchHome ? await homesMeasuredWithoutAlert(db, { ...scope, now: clock() }) : [];
  let recorded = 0;
  let unavailable = 0;
  let open = unmatched + leftOver.filter((home) => !home.matched).length;
  const report = () => options.onProgress?.({ open, unavailable });
  report();
  for (const home of leftOver) {
    await options.matchHome!(home.listingId);
    if (!home.matched) { open -= 1; report(); }
  }
  const routing = providers.routing;
  if (!routing?.supportedTravelModes.includes(travelMode)) return { recorded: 0, unavailable: unmatched };

  const batch = routing.computeRoutes && routing.batchTravelModes?.includes(travelMode) ? HOMES_PER_BATCH : 1;
  let stopAt = startedAt + LONGEST_RUN_MS;
  let failuresInARow = 0;
  /** The homes before this place are asked about one by one, because their batch failed. */
  let oneByOneUntil = 0;
  for (let at = 0, size = 0; at < waiting.length; at += size) {
    if (failuresInARow >= 2 || performance.now() >= stopAt) { unavailable += unmatchedFrom(at); break; }
    // Taken before the homes are read: a home that changes while the service works then has older evidence, which never matches.
    const now = clock();
    size = 1;
    if (at >= oneByOneUntil && !homes[at]!.alone) while (size < batch && at + size < homes.length && !homes[at + size]!.alone) size += 1;
    const current = await homesAwaitingTravelEvidence(db, { ...scope, now, listingIds: waiting.slice(at, at + size) });
    if (current?.searchVersion !== search.version) throw new Error("Homes search changed. Refresh matches again.");
    const answers = current.homes.length > 1
      ? await routing.computeRoutes!({ originLatitude: origin.searchLatitude, originLongitude: origin.searchLongitude, destinations: current.homes, travelMode, now }) : undefined;
    if (answers?.every((answer) => answer.failure)) {
      failuresInARow = answers.some((answer) => answer.failure === "busy") ? 2 : failuresInARow + 1;
      oneByOneUntil = at + size;
      size = 0;
      continue;
    }
    let failure: "busy" | "down" | undefined;
    for (const [index, home] of current.homes.entries()) {
      const answering: HomesRoutingProviderAdapter = { ...routing, computeRoute: async (input) => {
        const answer = answers ? answers[index]! : await routing.computeRoute({ ...input, ...(options.priority ? { priority: options.priority() } : {}) });
        failure = answer.failure;
        return answer;
      } };
      const { estimate, evidenceId } = await homesRefreshTravelEvidence(db, {
        ...scope, ...origin, listingId: home.listingId, listingLatitude: home.latitude, listingLongitude: home.longitude,
        desiredTravelMinutes: search.desired_travel_minutes, travelMode,
        ...(search.max_distance_km !== null ? { maxDistanceKm: Number(search.max_distance_km) } : {}),
      }, answering, { now });
      if (evidenceId) {
        recorded += 1;
        stopAt = Math.min(stopAt, startedAt + (Date.parse(estimate.freshUntil!) - Date.parse(estimate.observedAt!)) * RUN_SHARE_OF_FRESHNESS);
        failedAt.delete(failureKey(home.listingId));
        await options.matchHome?.(home.listingId);
      } else {
        rememberFailure(failureKey(home.listingId), now, !answers);
        if (!home.matched) unavailable += 1;
      }
      open = unmatchedFrom(at + index + 1);
      report();
    }
    open = unmatchedFrom(at + size);
    report();
    failuresInARow = failure === "busy" ? 2 : failure ? failuresInARow + 1 : 0;
  }
  return { recorded, unavailable };
}
