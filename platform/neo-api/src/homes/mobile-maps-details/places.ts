import { homesCoordinateIsValid, homesLooksLikeExactStreetAddress } from "./geo";
import { homesProviderFetchJson } from "./providers/http";
import { DEFAULT_HOMES_MAPS_USER_AGENT } from "./providers/registry";

export type HomesPublicPlace = {
  label: string;
  coordinate: { latitude: number; longitude: number };
};

const cache = new Map<string, { expiresAt: number; places: HomesPublicPlace[] }>();

/** A user-triggered public area lookup, never a private apartment address. */
export async function homesFindPublicPlaces(query: string, fetchImpl: typeof fetch = fetch): Promise<HomesPublicPlace[]> {
  const term = query.trim();
  if (term.length < 2 || term.length > 160 || homesLooksLikeExactStreetAddress(term.replace(/\bclose\s+to\b/gi, "near"))) {
    throw new Error("Homes public area search needs a neighbourhood, city or public landmark, not a private address.");
  }
  const key = term.toLowerCase();
  const saved = cache.get(key);
  if (saved && saved.expiresAt > Date.now()) return saved.places;

  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.search = new URLSearchParams({ q: term, format: "geojson", countrycodes: "ng", limit: "5" }).toString();
  const result = await homesProviderFetchJson(url.toString(), undefined, { userAgent: DEFAULT_HOMES_MAPS_USER_AGENT, fetchImpl });
  if (!result.ok) throw new Error("Homes location search is unavailable. Check your connection and try again.");
  const features = (result.body as { features?: unknown }).features;
  if (!Array.isArray(features)) throw new Error("Homes location search returned an unreadable result. Try again.");
  const places: HomesPublicPlace[] = [];
  for (const feature of features.slice(0, 5)) {
    const label = feature?.properties?.display_name;
    const coordinates = feature?.geometry?.coordinates;
    if (feature?.geometry?.type !== "Point" || typeof label !== "string" || !Array.isArray(coordinates)) continue;
    const coordinate = { latitude: coordinates[1], longitude: coordinates[0] };
    if (!homesCoordinateIsValid(coordinate)) continue;
    places.push({ label: label.slice(0, 240), coordinate });
  }
  if (!places.length) {
    const area = term.split(/\b(?:near|close\s+to)\b/i)[0].trim();
    if (area && area !== term) places.push(...await homesFindPublicPlaces(area, fetchImpl));
  }
  if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
  cache.set(key, { expiresAt: Date.now() + 60 * 60 * 1000, places });
  return places;
}
