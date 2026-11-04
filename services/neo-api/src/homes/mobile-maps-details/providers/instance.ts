import { homesMapsProvidersFromEnv } from "./registry";
import type { HomesAmenitiesProviderAdapter, HomesMapTileSource, HomesRoutingProviderAdapter } from "../types";

export type HomesMapsProviderSet = {
  routing?: HomesRoutingProviderAdapter;
  amenities?: HomesAmenitiesProviderAdapter;
  tiles?: HomesMapTileSource;
  routeFreshnessSeconds: number;
  amenityFreshnessSeconds: number;
  amenitySearchRadiusMeters: number;
  amenityResultLimit: number;
};

const PROVIDERS_KEY = Symbol.for("neo.homes.maps.providers");

/**
 * The provider set is built once per process, so a provider key is read once
 * and every request sees the same adapters.
 */
export function homesMapsProviders(): HomesMapsProviderSet {
  const store = globalThis as unknown as Record<symbol, HomesMapsProviderSet | undefined>;
  if (!store[PROVIDERS_KEY]) store[PROVIDERS_KEY] = homesMapsProvidersFromEnv();
  return store[PROVIDERS_KEY]!;
}
