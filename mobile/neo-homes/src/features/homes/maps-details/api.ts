import { apiJson, apiUrl, LocalApiError } from "@/lib/local-api";

import type {
  HomesApartmentCoreProjection,
  HomesApprovedMediaProjection,
  HomesAreaCatalogEntry,
  HomesListingLocationOwnerProjection,
  HomesMapsConfig,
  HomesNearbyAmenitiesResult,
  HomesRouteDistanceEstimate,
  HomesSearchLocationProjection,
  HomesStraightLineDistanceSummary,
  HomesTravelMode,
} from "./types";


export { LocalApiError as HomesMapsApiError };

export function homesFindPublicPlaces(query: string): Promise<{ places: { label: string; coordinate: { latitude: number; longitude: number } }[] }> {
  return apiJson(`/api/homes/maps-details/places?q=${encodeURIComponent(query)}`);
}

export function homesMapsConfig(): Promise<HomesMapsConfig> {
  return apiJson<HomesMapsConfig>("/api/homes/maps-details/config");
}

export function homesAreaCatalog(): Promise<{ areas: HomesAreaCatalogEntry[]; notice: string }> {
  return apiJson<{ areas: HomesAreaCatalogEntry[]; notice: string }>("/api/homes/maps-details/areas");
}

export function homesSearchLocation(subscriptionId: string): Promise<{ location: HomesSearchLocationProjection }> {
  return apiJson<{ location: HomesSearchLocationProjection }>(
    `/api/homes/maps-details/search-location?subscriptionId=${encodeURIComponent(subscriptionId)}`,
  );
}

export function homesSaveSearchLocation(input: {
  subscriptionId: string;
  expectedVersion: number;
  areaLabel?: string;
  referencePin?: { latitude: number; longitude: number; source: "whatsapp_shared_location" | "whatsapp_pinned_location" };
}): Promise<{ location: HomesSearchLocationProjection; searchPaused: boolean }> {
  return apiJson<{ location: HomesSearchLocationProjection; searchPaused: boolean }>(
    "/api/homes/maps-details/search-location",
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function homesSaveDistanceFilter(input: {
  subscriptionId: string;
  expectedVersion: number;
  maxDistanceKm?: number;
  desiredTravelMinutes?: number;
  travelMode?: HomesTravelMode;
  mobilityPreferenceConfirmed?: boolean;
}): Promise<{ location: HomesSearchLocationProjection; searchPaused: boolean }> {
  return apiJson<{ location: HomesSearchLocationProjection; searchPaused: boolean }>(
    "/api/homes/maps-details/distance-filter",
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function homesListingLocation(listingId: string): Promise<{ location: HomesListingLocationOwnerProjection }> {
  return apiJson<{ location: HomesListingLocationOwnerProjection }>(
    `/api/homes/maps-details/listing-location?listingId=${encodeURIComponent(listingId)}`,
  );
}

export function homesSaveListingLocation(input: {
  listingId: string;
  expectedVersion: number;
  areaLabel?: string;
  canonicalPin?: { latitude: number; longitude: number; source: "whatsapp_shared_location" | "whatsapp_pinned_location" };
}): Promise<{ location: HomesListingLocationOwnerProjection }> {
  return apiJson<{ location: HomesListingLocationOwnerProjection }>(
    "/api/homes/maps-details/listing-location",
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function homesApartmentDetail(matchId: string): Promise<{ apartment: HomesApartmentCoreProjection }> {
  return apiJson<{ apartment: HomesApartmentCoreProjection }>(
    `/api/homes/maps-details/apartment?matchId=${encodeURIComponent(matchId)}&travel=separate`,
  );
}

export function homesPrepareMedia(matchId: string, mediaId: string): Promise<{ media: HomesApprovedMediaProjection[] }> {
  return apiJson("/api/homes/maps-details/media", { method: "POST", body: JSON.stringify({ matchId, mediaId }) });
}

export function homesRouteEstimate(matchId: string, travelMode?: HomesTravelMode, signal?: AbortSignal): Promise<{
  estimate: HomesRouteDistanceEstimate;
  straightLine: HomesStraightLineDistanceSummary;
  activeTravelMode: HomesTravelMode;
  routesByMode?: Record<HomesTravelMode, HomesRouteDistanceEstimate>;
}> {
  const query = travelMode ? `&travelMode=${encodeURIComponent(travelMode)}` : "";
  return apiJson(`/api/homes/routes/estimate?matchId=${encodeURIComponent(matchId)}${query}`, { signal });
}

export function homesRefreshTravelEvidence(matchId: string): Promise<{ estimate: HomesRouteDistanceEstimate; evidenceId: string | null }> {
  return apiJson("/api/homes/routes/refresh-evidence", { method: "POST", body: JSON.stringify({ matchId }) });
}

export function homesNearbyAmenities(matchId: string, radiusMeters?: number, signal?: AbortSignal): Promise<{ amenities: HomesNearbyAmenitiesResult }> {
  const query = radiusMeters ? `&radiusMeters=${encodeURIComponent(String(radiusMeters))}` : "";
  return apiJson<{ amenities: HomesNearbyAmenitiesResult }>(`/api/homes/amenities/nearby?matchId=${encodeURIComponent(matchId)}${query}`, { signal });
}

/**
 * The map tile URL. Tiles are proxied by the Homes backend so a tile provider
 * key never reaches the app and the request carries an identifying agent.
 */
export function homesTileUrl(zoom: number, x: number, y: number): string {
  return apiUrl(`/api/homes/maps-details/tiles/${zoom}/${x}/${y}.png`);
}
