import type { HomesRawAmenitiesProviderResult, HomesRawRouteProviderResult } from "../types";

type CacheEntry<T> = { expiresAt: number; value: T };

type ProviderCache = {
  routes: Map<string, CacheEntry<HomesRawRouteProviderResult>>;
  amenities: Map<string, CacheEntry<HomesRawAmenitiesProviderResult>>;
  pending: Map<string, Promise<unknown>>;
};

const CACHE_KEY = Symbol.for("neo.homes.maps.provider-cache");

function cache(): ProviderCache {
  const store = globalThis as unknown as Record<symbol, ProviderCache | undefined>;
  if (!store[CACHE_KEY]) {
    store[CACHE_KEY] = { routes: new Map(), amenities: new Map(), pending: new Map() };
  }
  return store[CACHE_KEY]!;
}

/**
 * Provider answers are cached for a short window so a shared public service is
 * not asked the same question twice, and so a screen that is reopened shows the
 * same observed timestamp.
 */
export function homesCachedRoute(key: string): HomesRawRouteProviderResult | undefined {
  const entry = cache().routes.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache().routes.delete(key);
    return undefined;
  }
  if (Date.parse(entry.value.freshUntil) <= Date.now()) return undefined;
  return entry.value;
}

export function homesStoreRoute(key: string, value: HomesRawRouteProviderResult, ttlMs: number): void {
  if (cache().routes.size >= 1000) cache().routes.delete(cache().routes.keys().next().value!);
  cache().routes.set(key, { expiresAt: Date.now() + ttlMs, value });
}

export function homesCachedAmenities(key: string): HomesRawAmenitiesProviderResult | undefined {
  const entry = cache().amenities.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache().amenities.delete(key);
    return undefined;
  }
  return entry.value;
}

export function homesStoreAmenities(key: string, value: HomesRawAmenitiesProviderResult, ttlMs: number): void {
  if (cache().amenities.size >= 1000) cache().amenities.delete(cache().amenities.keys().next().value!);
  cache().amenities.set(key, { expiresAt: Date.now() + ttlMs, value });
}

/** The same question asked again while its answer is on the way waits for that one request. Nothing is kept once it settles. */
export function homesSharedProviderRequest<T>(key: string, request: () => Promise<T>): Promise<T> {
  const { pending } = cache();
  const running = pending.get(key) as Promise<T> | undefined;
  if (running) return running;
  const started = request().finally(() => { pending.delete(key); });
  pending.set(key, started);
  return started;
}

/** Coordinates are rounded to roughly a metre before they key a cache entry. */
export function homesCoordinateKey(latitude: number, longitude: number): string {
  return `${latitude.toFixed(5)},${longitude.toFixed(5)}`;
}
