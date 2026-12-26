import { publicHomesAreaLabel } from "../homes-listings";
import { homesGreatCircleDistanceMeters } from "./geo";
import { homesCachedAmenities, homesCoordinateKey, homesSharedProviderRequest, homesStoreAmenities } from "./providers/cache";
import type {
  HomesAmenitiesProviderAdapter,
  HomesNearbyAmenitiesResult,
  HomesRawAmenityCandidate,
} from "./types";

export type HomesAmenitiesContext = {
  distanceBasis?: "public_area" | "property";
  tenantId?: string;
  matchId: string;
  listingId: string;
  areaLabel: string;
  listingLatitude?: number;
  listingLongitude?: number;
};

/**
 * Real nearby places around a property.
 *
 * The places come from a map provider, so each one carries the provider's
 * attribution and the moment it was observed. The distance is measured from
 * the property's private point to the place, which is why the property's
 * coordinates never appear in the result.
 */
export async function homesNearbyAmenities(
  context: HomesAmenitiesContext,
  provider: HomesAmenitiesProviderAdapter | undefined,
  options: { now?: string; radiusMeters?: number; limit?: number; freshnessSeconds?: number } = {},
): Promise<HomesNearbyAmenitiesResult> {
  const radiusMeters = Math.min(2000, Math.max(50, options.radiusMeters ?? 1500));
  const limit = Math.min(40, Math.max(1, options.limit ?? 30));
  const observedAt = options.now ?? new Date().toISOString();
  const providerName = provider?.provider ?? "none";
  const attribution = provider?.attribution ?? "No place provider is configured";
  if (!provider) {
    return {
      distanceBasis: context.distanceBasis ?? "property",
      status: "unavailable",
      matchId: context.matchId,
      listingId: context.listingId,
      areaLabel: publicHomesAreaLabel(context.areaLabel) ?? "Area unknown",
      searchRadiusMeters: radiusMeters,
      provider: providerName,
      attribution,
      observedAt,
      items: [],
      reason: "No place provider is configured for this deployment.",
      privacyRedacted: true,
    };
  }
  if (context.listingLatitude === undefined || context.listingLongitude === undefined) {
    return {
      distanceBasis: context.distanceBasis ?? "property",
      status: "missing_coordinates",
      matchId: context.matchId,
      listingId: context.listingId,
      areaLabel: publicHomesAreaLabel(context.areaLabel) ?? "Area unknown",
      searchRadiusMeters: radiusMeters,
      provider: providerName,
      attribution,
      observedAt,
      items: [],
      reason: "Nearby places need the property's own point, and it has not been recorded.",
      privacyRedacted: true,
    };
  }
  const cacheKey = `${context.tenantId ?? ""}:${provider.provider}:${homesCoordinateKey(context.listingLatitude, context.listingLongitude)}:${radiusMeters}:${limit}`;
  const cached = homesCachedAmenities(cacheKey);
  const search = { latitude: context.listingLatitude, longitude: context.listingLongitude, radiusMeters, limit, now: observedAt };
  const result = cached ?? await homesSharedProviderRequest(`amenities:${cacheKey}:${options.now ?? ""}`, () => provider.searchNearby(search));
  if (!cached && result.status === "ok") {
    homesStoreAmenities(cacheKey, result, (options.freshnessSeconds ?? 3600) * 1000);
  }
  if (result.status !== "ok") {
    return {
      distanceBasis: context.distanceBasis ?? "property",
      status: result.status === "provider_error" ? "provider_error" : "unavailable",
      matchId: context.matchId,
      listingId: context.listingId,
      areaLabel: publicHomesAreaLabel(context.areaLabel) ?? "Area unknown",
      searchRadiusMeters: radiusMeters,
      provider: result.provider,
      attribution: result.attribution,
      observedAt: result.observedAt,
      items: [],
      ...(result.reason ? { reason: result.reason } : {}),
      privacyRedacted: true,
    };
  }
  const origin = { latitude: context.listingLatitude, longitude: context.listingLongitude };
  const items = result.candidates
    .map((candidate: HomesRawAmenityCandidate) => {
      const observedDistanceMeters = Math.round(homesGreatCircleDistanceMeters(origin, { latitude: candidate.latitude, longitude: candidate.longitude }));
      return {
        id: candidate.externalId,
        name: candidate.name,
        category: candidate.category,
        subcategory: candidate.subcategory,
        observedDistanceMeters,
        observedDistanceKm: Math.round(observedDistanceMeters / 10) / 100,
        provider: result.provider,
        attribution: result.attribution,
        observedAt: result.observedAt,
      };
    })
    .filter((item) => item.observedDistanceMeters <= radiusMeters)
    .sort((left, right) => left.observedDistanceMeters - right.observedDistanceMeters)
    .slice(0, limit);
  return {
    distanceBasis: context.distanceBasis ?? "property",
    status: items.length === 0 ? "empty" : "ok",
    matchId: context.matchId,
    listingId: context.listingId,
    areaLabel: publicHomesAreaLabel(context.areaLabel) ?? "Area unknown",
    searchRadiusMeters: radiusMeters,
    provider: result.provider,
    attribution: result.attribution,
    observedAt: result.observedAt,
    items,
    privacyRedacted: true,
  };
}
