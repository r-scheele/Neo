import type {
  HomesAmenityCategory,
  HomesAmenitiesProviderAdapter,
  HomesRawAmenityCandidate,
  HomesRawAmenitiesProviderResult,
} from "../types";
import { homesProviderFetchJson, type HomesProviderHttpOptions } from "./http";

const OVERPASS_ATTRIBUTION = "Place data © OpenStreetMap contributors";
const GOOGLE_PLACES_ATTRIBUTION = "Place data by Google Maps Platform";

/**
 * OSM tag to Homes amenity category. Every category Homes shows on a listing
 * page has to come from a real map tag, never from a hard-coded sample point.
 */
export const HOMES_AMENITY_TAG_CATEGORIES: Readonly<Record<string, HomesAmenityCategory>> = {
  hospital: "healthcare",
  clinic: "healthcare",
  doctors: "healthcare",
  pharmacy: "healthcare",
  supermarket: "groceries",
  convenience: "groceries",
  marketplace: "groceries",
  grocery: "groceries",
  greengrocer: "groceries",
  bakery: "groceries",
  mall: "groceries",
  kindergarten: "education",
  school: "education",
  college: "education",
  university: "education",
  library: "education",
  bank: "finance",
  atm: "finance",
  bureau_de_change: "finance",
  restaurant: "dining",
  cafe: "dining",
  fast_food: "dining",
  food_court: "dining",
  bar: "dining",
  pub: "dining",
  bus_station: "transit_fuel",
  fuel: "transit_fuel",
  charging_station: "transit_fuel",
  parking: "transit_fuel",
  taxi: "transit_fuel",
  place_of_worship: "civic_worship",
  police: "civic_worship",
  townhall: "civic_worship",
  community_centre: "civic_worship",
  park: "green_space",
  garden: "green_space",
  playground: "green_space",
};

const OVERPASS_AMENITY_TAGS = [
  "hospital", "clinic", "doctors", "pharmacy",
  "supermarket", "convenience", "marketplace", "grocery", "greengrocer", "bakery", "mall",
  "kindergarten", "school", "college", "university", "library",
  "bank", "atm", "bureau_de_change",
  "restaurant", "cafe", "fast_food", "food_court", "bar", "pub",
  "bus_station", "fuel", "charging_station", "parking", "taxi",
  "place_of_worship", "police", "townhall", "community_centre",
].join("|");

export type HomesOverpassAmenitiesOptions = HomesProviderHttpOptions & {
  endpoint?: string;
  providerName?: string;
  /** Overpass `around` radius is capped by the service, so keep it modest. */
  maxRadiusMeters?: number;
  timeoutSeconds?: number;
};

/**
 * OpenStreetMap Overpass API.
 *
 * The public instances are free and need no key. Their guidance is roughly
 * 10,000 requests a day and under 1 GB a day per user, so answers are cached
 * and requests are kept small. A production deployment should point
 * `HOMES_MAPS_OVERPASS_URL` at its own instance or a keyed provider.
 */
export function createOverpassAmenitiesAdapter(options: HomesOverpassAmenitiesOptions): HomesAmenitiesProviderAdapter {
  const provider = options.providerName ?? "overpass";
  const endpoint = options.endpoint ?? "https://overpass-api.de/api/interpreter";
  const maxRadiusMeters = options.maxRadiusMeters ?? 2000;
  return {
    provider,
    attribution: OVERPASS_ATTRIBUTION,
    async searchNearby(input): Promise<HomesRawAmenitiesProviderResult> {
      const observedAt = input.now ?? new Date().toISOString();
      const radiusMeters = Math.min(maxRadiusMeters, Math.max(50, Math.round(input.radiusMeters)));
      const limit = Math.min(120, Math.max(1, input.limit ?? 40));
      const query = [
        `[out:json][timeout:${options.timeoutSeconds ?? 20}];`,
        `(`,
        `  node["amenity"~"^(${OVERPASS_AMENITY_TAGS})$"](around:${radiusMeters},${input.latitude},${input.longitude});`,
        `  way["amenity"~"^(${OVERPASS_AMENITY_TAGS})$"](around:${radiusMeters},${input.latitude},${input.longitude});`,
        `  node["shop"~"^(supermarket|convenience|bakery|mall|grocery|greengrocer)$"](around:${radiusMeters},${input.latitude},${input.longitude});`,
        `  way["shop"~"^(supermarket|convenience|bakery|mall|grocery|greengrocer)$"](around:${radiusMeters},${input.latitude},${input.longitude});`,
        `  way["leisure"~"^(park|garden)$"](around:${radiusMeters},${input.latitude},${input.longitude});`,
        `);`,
        `out center ${limit};`,
      ].join("\n");
      const outcome = await homesProviderFetchJson(endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ data: query }).toString(),
      }, options);
      if (!outcome.ok) {
        return {
          status: outcome.kind === "http" ? "provider_error" : "unavailable",
          provider,
          attribution: OVERPASS_ATTRIBUTION,
          observedAt,
          candidates: [],
          reason: outcome.kind === "http"
            ? `The place provider responded with ${outcome.status ?? "an error"}.`
            : outcome.message,
        };
      }
      const body = outcome.body as { elements?: Array<{ type?: string; id?: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }> };
      if (!Array.isArray(body.elements) || body.elements.some((item) => !item || typeof item !== "object") || "remark" in body || "error" in body) {
        return { status: "provider_error", provider, attribution: OVERPASS_ATTRIBUTION, observedAt, candidates: [], reason: "The place provider returned invalid or incomplete data." };
      }
      const candidates: HomesRawAmenityCandidate[] = [];
      for (const element of body.elements ?? []) {
        const latitude = element.lat ?? element.center?.lat;
        const longitude = element.lon ?? element.center?.lon;
        if (latitude === undefined || longitude === undefined) continue;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) continue;
        const tags = element.tags ?? {};
        const subcategory = tags.amenity ?? tags.shop ?? tags.leisure ?? "";
        const category = HOMES_AMENITY_TAG_CATEGORIES[subcategory];
        if (!category) continue;
        const rawName = tags.name ?? tags["name:en"];
        const name = typeof rawName === "string" ? rawName.trim() : "";
        if (!name) continue;
        candidates.push({
          externalId: `osm:${element.type ?? "node"}:${element.id ?? candidates.length}`,
          name,
          category,
          subcategory,
          latitude,
          longitude,
        });
        if (candidates.length >= limit) break;
      }
      return {
        status: "ok",
        provider,
        attribution: OVERPASS_ATTRIBUTION,
        observedAt,
        candidates,
      };
    },
  };
}

const GOOGLE_PLACE_TYPE_CATEGORIES: Readonly<Record<string, HomesAmenityCategory>> = {
  hospital: "healthcare",
  doctor: "healthcare",
  pharmacy: "healthcare",
  grocery_store: "groceries",
  supermarket: "groceries",
  convenience_store: "groceries",
  shopping_mall: "groceries",
  bakery: "groceries",
  school: "education",
  university: "education",
  library: "education",
  bank: "finance",
  atm: "finance",
  restaurant: "dining",
  cafe: "dining",
  bar: "dining",
  bus_station: "transit_fuel",
  gas_station: "transit_fuel",
  electric_vehicle_charging_station: "transit_fuel",
  parking: "transit_fuel",
  taxi_stand: "transit_fuel",
  church: "civic_worship",
  mosque: "civic_worship",
  hindu_temple: "civic_worship",
  synagogue: "civic_worship",
  police: "civic_worship",
  city_hall: "civic_worship",
  park: "green_space",
};

export type HomesGooglePlacesOptions = HomesProviderHttpOptions & {
  apiKey: string;
  endpoint?: string;
  providerName?: string;
};

/**
 * Google Maps Platform Places API (Nearby Search).
 *
 * It needs a billed Google Cloud project, so it only runs when a server-side
 * key is configured.
 */
export function createGooglePlacesAmenitiesAdapter(options: HomesGooglePlacesOptions): HomesAmenitiesProviderAdapter {
  const provider = options.providerName ?? "google_places";
  const endpoint = options.endpoint ?? "https://places.googleapis.com/v1/places:searchNearby";
  return {
    provider,
    attribution: GOOGLE_PLACES_ATTRIBUTION,
    async searchNearby(input): Promise<HomesRawAmenitiesProviderResult> {
      const observedAt = input.now ?? new Date().toISOString();
      const limit = Math.min(20, Math.max(1, input.limit ?? 20));
      const outcome = await homesProviderFetchJson(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": options.apiKey,
          "x-goog-fieldmask": "places.id,places.displayName,places.location,places.types",
        },
        body: JSON.stringify({
          maxResultCount: limit,
          locationRestriction: {
            circle: {
              center: { latitude: input.latitude, longitude: input.longitude },
              radius: Math.min(4000, Math.max(50, Math.round(input.radiusMeters))),
            },
          },
          includedTypes: Object.keys(GOOGLE_PLACE_TYPE_CATEGORIES),
        }),
      }, options);
      if (!outcome.ok) {
        return {
          status: outcome.kind === "http" ? "provider_error" : "unavailable",
          provider,
          attribution: GOOGLE_PLACES_ATTRIBUTION,
          observedAt,
          candidates: [],
          reason: outcome.kind === "http"
            ? `The place provider responded with ${outcome.status ?? "an error"}.`
            : outcome.message,
        };
      }
      const body = outcome.body as { places?: Array<{ id?: string; displayName?: { text?: string }; location?: { latitude?: number; longitude?: number }; types?: string[] }> };
      if ("error" in body || (body.places !== undefined && (!Array.isArray(body.places) || body.places.some((item) => !item || typeof item !== "object")))) {
        return { status: "provider_error", provider, attribution: GOOGLE_PLACES_ATTRIBUTION, observedAt, candidates: [], reason: "The place provider returned invalid or incomplete data." };
      }
      const candidates: HomesRawAmenityCandidate[] = [];
      for (const place of body.places ?? []) {
        const latitude = place.location?.latitude;
        const longitude = place.location?.longitude;
        const rawName = place.displayName?.text;
        const name = typeof rawName === "string" ? rawName.trim() : "";
        if (latitude === undefined || longitude === undefined || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || !name || !place.id) continue;
        const type = (Array.isArray(place.types) ? place.types : []).find((candidate) => GOOGLE_PLACE_TYPE_CATEGORIES[candidate]);
        if (!type) continue;
        candidates.push({
          externalId: `google:${place.id}`,
          name,
          category: GOOGLE_PLACE_TYPE_CATEGORIES[type]!,
          subcategory: type,
          latitude,
          longitude,
        });
        if (candidates.length >= limit) break;
      }
      return {
        status: "ok",
        provider,
        attribution: GOOGLE_PLACES_ATTRIBUTION,
        observedAt,
        candidates,
      };
    },
  };
}
