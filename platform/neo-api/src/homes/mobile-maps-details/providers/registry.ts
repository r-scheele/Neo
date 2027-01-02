import type { HomesMapTileSource } from "../types";
import { createGooglePlacesAmenitiesAdapter, createOverpassAmenitiesAdapter } from "./amenities";
import { homesProviderHost } from "./http";
import { createGoogleRoutingAdapter, createOpenRouteServiceRoutingAdapter, createOsrmRoutingAdapter } from "./routing";

export type HomesMapsProviderEnv = Record<string, string | undefined>;

export const DEFAULT_HOMES_MAPS_USER_AGENT = "NeoHomesMobile/1.0";
const SHARED_OSRM_HOSTS = ["routing.openstreetmap.de", "router.project-osrm.org", "map.project-osrm.org"];

/**
 * Builds the provider set from configuration.
 *
 * The default path needs no key and no paid account: OSRM's public service
 * publishes real driving and walking road networks, and the Overpass API
 * publishes real OpenStreetMap places. A Google Maps Platform key upgrades
 * the set (it is the only adapter that can answer a transit question) and
 * stays on the server.
 */
export function homesMapsProvidersFromEnv(env: HomesMapsProviderEnv = process.env): {
  routing?: import("../types").HomesRoutingProviderAdapter;
  amenities?: import("../types").HomesAmenitiesProviderAdapter;
  tiles?: HomesMapTileSource;
  routeFreshnessSeconds: number;
  amenityFreshnessSeconds: number;
  amenitySearchRadiusMeters: number;
  amenityResultLimit: number;
} {
  const userAgent = env.HOMES_MAPS_USER_AGENT?.trim() || DEFAULT_HOMES_MAPS_USER_AGENT;
  const routeFreshnessSeconds = positiveNumber(env.HOMES_MAPS_ROUTE_FRESHNESS_SECONDS, 900);
  const amenityFreshnessSeconds = positiveNumber(env.HOMES_MAPS_AMENITY_FRESHNESS_SECONDS, 3600);
  const amenitySearchRadiusMeters = positiveNumber(env.HOMES_MAPS_AMENITY_RADIUS_METERS, 1500);
  const amenityResultLimit = positiveNumber(env.HOMES_MAPS_AMENITY_LIMIT, 30);

  const googleKey = env.HOMES_MAPS_GOOGLE_API_KEY?.trim();
  const openRouteServiceKey = env.HOMES_MAPS_OPENROUTESERVICE_API_KEY?.trim();
  const routingChoice = env.HOMES_MAPS_ROUTING_PROVIDER?.trim().toLowerCase();

  let routing: import("../types").HomesRoutingProviderAdapter | undefined;
  if (routingChoice === "google" || (!routingChoice && googleKey)) {
    if (googleKey) routing = createGoogleRoutingAdapter({ apiKey: googleKey, userAgent });
  } else if (routingChoice === "openrouteservice") {
    if (openRouteServiceKey) routing = createOpenRouteServiceRoutingAdapter({ apiKey: openRouteServiceKey, userAgent });
  } else {
    const drivingUrl = env.HOMES_MAPS_OSRM_DRIVING_URL?.trim() || "https://routing.openstreetmap.de/routed-car";
    const walkingUrl = env.HOMES_MAPS_OSRM_WALKING_URL?.trim() || "https://routing.openstreetmap.de/routed-foot";
    const baseUrlByMode: Partial<Record<import("../types").HomesTravelMode, string>> = { driving: drivingUrl, walking: walkingUrl };
    // `table` is for a server Neo runs itself. The shared public servers do not say it is allowed, so the switch never applies to them.
    const tableModes = env.HOMES_MAPS_OSRM_TABLE_ENABLED?.trim() === "true"
      ? (["driving", "walking"] as const).filter((mode) => URL.canParse(baseUrlByMode[mode]!) && !SHARED_OSRM_HOSTS.includes(homesProviderHost(baseUrlByMode[mode]!))) : [];
    routing = createOsrmRoutingAdapter({ baseUrlByMode, userAgent, freshnessSeconds: routeFreshnessSeconds, tableModes });
  }

  const amenitiesChoice = env.HOMES_MAPS_AMENITIES_PROVIDER?.trim().toLowerCase();
  let amenities: import("../types").HomesAmenitiesProviderAdapter | undefined;
  if (amenitiesChoice === "google" || (!amenitiesChoice && googleKey)) {
    if (googleKey) amenities = createGooglePlacesAmenitiesAdapter({ apiKey: googleKey, userAgent });
  } else {
    amenities = createOverpassAmenitiesAdapter({
      endpoint: env.HOMES_MAPS_OVERPASS_URL?.trim() || undefined,
      userAgent,
    });
  }

  const tileTemplate = env.HOMES_MAPS_TILE_URL_TEMPLATE?.trim() || "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
  const tiles: HomesMapTileSource = {
    tileUrlTemplate: tileTemplate,
    attribution: env.HOMES_MAPS_TILE_ATTRIBUTION?.trim() || "© OpenStreetMap contributors",
    userAgent,
    maxZoom: positiveNumber(env.HOMES_MAPS_TILE_MAX_ZOOM, 19),
  };

  return {
    ...(routing ? { routing } : {}),
    ...(amenities ? { amenities } : {}),
    tiles,
    routeFreshnessSeconds,
    amenityFreshnessSeconds,
    amenitySearchRadiusMeters,
    amenityResultLimit,
  };
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
