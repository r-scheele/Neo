import type { AppDatabase } from "../shared/db";
import { homesAreaCatalog } from "./mobile-maps-details/area-catalog";
import { homesCoordinateIsValid } from "./mobile-maps-details/geo";
import { homesProviderFetchJson } from "./mobile-maps-details/providers/http";
import { DEFAULT_HOMES_MAPS_USER_AGENT } from "./mobile-maps-details/providers/registry";
import type { HomesDestinationPlace } from "./homes-distance-reward-api";
import type { HomesWorkplaceScope } from "./homes-workplaces";

/** Only an operator-approved private geocoder may receive destination queries. */
export function createHomesWorkplacePlaceSearch(options: { endpoint?: string; attribution?: string; fetchImpl?: typeof fetch } = {}) {
  const endpoint = options.endpoint ? new URL(options.endpoint) : null;
  if (endpoint && ((endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1"].includes(endpoint.hostname)))
    || /(^|\.)(openstreetmap\.org|osm\.org|photon\.komoot\.io)$/.test(endpoint.hostname) || endpoint.username || endpoint.password)) {
    throw new Error("Workplace lookup requires a private geocoder. Public place services cannot receive private destinations.");
  }
  if (endpoint && !options.attribution?.trim()) throw new Error("The private geocoder attribution is required.");
  return async (db: AppDatabase, scope: HomesWorkplaceScope, query: string): Promise<HomesDestinationPlace[]> => {
    const term = query.trim();
    if (term.length < 2 || term.length > 160) throw new Error("Enter a place, area or landmark between 2 and 160 characters.");
    if (!endpoint) {
      const areas = await homesAreaCatalog(db, scope);
      return areas.filter((area) => area.label.toLocaleLowerCase().includes(term.toLocaleLowerCase()))
        .slice(0, 20).map((area) => ({ id: area.label, label: area.label.slice(0, 120), point: area.approximateCenter, attribution: "Published public area, approximate" }));
    }
    const url = new URL(endpoint);
    url.search = new URLSearchParams({ q: term, format: "geojson", countrycodes: "ng", limit: "5" }).toString();
    const result = await homesProviderFetchJson(url.toString(), { redirect: "error" }, { userAgent: DEFAULT_HOMES_MAPS_USER_AGENT, fetchImpl: options.fetchImpl });
    if (!result.ok) throw new Error("Private place search is unavailable. Try again or choose a map pin manually.");
    const features = (result.body as { features?: unknown }).features;
    if (!Array.isArray(features)) throw new Error("Private place search could not be read. Choose a map pin manually.");
    const places: HomesDestinationPlace[] = [];
    for (const feature of features.slice(0, 5)) {
      const label = feature?.properties?.display_name;
      const coordinates = feature?.geometry?.coordinates;
      if (feature?.geometry?.type !== "Point" || typeof label !== "string" || !label.trim() || !Array.isArray(coordinates)) continue;
      const point = { latitude: coordinates[1], longitude: coordinates[0] };
      if (!homesCoordinateIsValid(point)) continue;
      places.push({ id: String(feature.properties.place_id ?? `${point.latitude}:${point.longitude}`), label: label.slice(0, 120), point, attribution: options.attribution! });
    }
    return places;
  };
}
