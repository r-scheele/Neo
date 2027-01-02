import type {
  HomesRawRouteProviderResult,
  HomesRoutingProviderAdapter,
  HomesTravelMode,
} from "../types";
import { homesCoordinateIsValid, homesGreatCircleDistanceMeters } from "../geo";
import { homesProviderFailure, homesProviderFetchJson, type HomesProviderHttpOptions } from "./http";

const OSRM_ATTRIBUTION = "Routing by OSRM, map data © OpenStreetMap contributors";
const OSRM_UNAVAILABLE = "No route was available from the routing provider for this pair of points.";

export type HomesOsrmRoutingOptions = HomesProviderHttpOptions & {
  /** Base URL per travel mode, e.g. driving at /routed-car and walking at /routed-foot. */
  baseUrlByMode: Partial<Record<HomesTravelMode, string>>;
  /** OSRM profile name per travel mode, e.g. driving or walking. */
  profileByMode?: Partial<Record<HomesTravelMode, string>>;
  providerName?: string;
  freshnessSeconds?: number;
  /** Modes whose server is our own, where one `table` request may ask about many homes. */
  tableModes?: readonly HomesTravelMode[];
};

/**
 * OSRM (OpenStreetMap) routing.
 *
 * The public OSRM services publish real road networks for driving, walking and
 * cycling. They are asked for `overview=false`, so the response carries no
 * geometry and no polyline can end at a private property.
 */
export function createOsrmRoutingAdapter(options: HomesOsrmRoutingOptions): HomesRoutingProviderAdapter {
  const provider = options.providerName ?? "osrm";
  const profileByMode: Record<string, string> = { driving: "driving", walking: "walking", ...(options.profileByMode ?? {}) };
  const supportedTravelModes = (Object.keys(options.baseUrlByMode) as HomesTravelMode[]).filter((mode) => options.baseUrlByMode[mode]);
  return {
    provider,
    attribution: OSRM_ATTRIBUTION,
    supportedTravelModes,
    batchTravelModes: supportedTravelModes.filter((mode) => options.tableModes?.includes(mode)),
    async computeRoutes(input): Promise<HomesRawRouteProviderResult[]> {
      const { travelMode, destinations } = input;
      const profile = profileByMode[travelMode] ?? travelMode;
      const points = [`${input.originLongitude},${input.originLatitude}`, ...destinations.map((home) => `${home.longitude},${home.latitude}`)].join(";");
      const url = `${(options.baseUrlByMode[travelMode] ?? "").replace(/\/$/, "")}/table/v1/${profile}/${points}?sources=0&destinations=${destinations.map((_, index) => index + 1).join(";")}&annotations=duration,distance`;
      const outcome = await homesProviderFetchJson(url, undefined, options);
      const observedAt = input.now ?? new Date().toISOString();
      const unanswered = (status: "unavailable" | "provider_error", kind: string, reason: string): HomesRawRouteProviderResult => ({
        status, provider, attribution: OSRM_ATTRIBUTION, travelMode, observedAt, freshUntil: observedAt,
        providerReference: `${provider}:${kind}:${travelMode}`, reason,
      });
      if (!outcome.ok) {
        const failed = { ...unanswered(outcome.kind === "http" ? "provider_error" : "unavailable", "error", outcome.message), failure: homesProviderFailure(outcome).failure ?? "down" as const };
        return destinations.map(() => failed);
      }
      const body = outcome.body as { code?: string; durations?: unknown[][]; distances?: unknown[][]; destinations?: Array<{ location?: unknown; distance?: unknown } | null>; fallback_speed_cells?: unknown };
      const durations = body.durations?.[0];
      const distances = body.distances?.[0];
      // A table that is short, long or partly estimated cannot be tied to the homes, so none of it is used.
      if (body.code !== "Ok" || body.fallback_speed_cells !== undefined
        || ![durations, distances, body.destinations].every((row) => Array.isArray(row) && row.length === destinations.length)) {
        return destinations.map(() => ({ ...unanswered("provider_error", "error", "The routing provider could not return a route."), failure: "down" as const }));
      }
      return destinations.map((home, index) => {
        const durationSeconds = durations![index];
        const distanceMeters = distances![index];
        if (!osrmAnsweredFor(home, body.destinations![index])) return unanswered("provider_error", "invalid", "The routing provider answered for a different place.");
        if (durationSeconds === null || distanceMeters === null) return unanswered("unavailable", "error", OSRM_UNAVAILABLE);
        if (typeof distanceMeters !== "number" || typeof durationSeconds !== "number" || !Number.isFinite(distanceMeters) || distanceMeters < 0 || !Number.isFinite(durationSeconds) || durationSeconds < 0) {
          return unanswered("provider_error", "invalid", "The routing provider returned a distance or duration that could not be read.");
        }
        return {
          status: "ok", provider, attribution: OSRM_ATTRIBUTION, travelMode, distanceMeters, durationSeconds, observedAt,
          freshUntil: new Date(Date.parse(observedAt) + (options.freshnessSeconds ?? 900) * 1000).toISOString(),
          providerReference: `${provider}:${travelMode}:${Math.round(distanceMeters)}:${Math.round(durationSeconds)}`,
        };
      });
    },
    async computeRoute(input): Promise<HomesRawRouteProviderResult> {
      const baseUrl = options.baseUrlByMode[input.travelMode];
      if (!baseUrl) {
        return {
          status: "unavailable",
          provider,
          attribution: OSRM_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt: input.now ?? new Date().toISOString(),
          freshUntil: input.now ?? new Date().toISOString(),
          providerReference: `${provider}:unsupported:${input.travelMode}`,
          reason: `The configured routing provider does not publish ${input.travelMode} routes.`,
        };
      }
      const profile = profileByMode[input.travelMode] ?? input.travelMode;
      const coordinates = `${input.originLongitude},${input.originLatitude};${input.destinationLongitude},${input.destinationLatitude}`;
      const url = `${baseUrl.replace(/\/$/, "")}/route/v1/${profile}/${coordinates}?overview=false&alternatives=false&steps=false`;
      const outcome = await homesProviderFetchJson(url, undefined, { ...options, ...(input.priority ? { priority: input.priority } : {}) });
      const observedAt = input.now ?? new Date().toISOString();
      if (!outcome.ok) {
        return {
          status: outcome.kind === "http" ? "provider_error" : "unavailable",
          provider,
          attribution: OSRM_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:error:${input.travelMode}`,
          reason: outcome.message,
          ...homesProviderFailure(outcome),
        };
      }
      const body = outcome.body as { code?: string; routes?: Array<{ distance?: number; duration?: number }> };
      if (body.code !== "Ok" || !Array.isArray(body.routes) || !body.routes.length || !body.routes[0] || typeof body.routes[0] !== "object") {
        return {
          status: body.code === "NoRoute" ? "unavailable" : "provider_error",
          provider,
          attribution: OSRM_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:error:${input.travelMode}`,
          reason: body.code === "NoRoute" ? OSRM_UNAVAILABLE : "The routing provider could not return a route.",
          ...(["Ok", "NoRoute", "NoSegment"].includes(body.code ?? "") ? {} : { failure: "down" as const }),
        };
      }
      const route = body.routes[0]!;
      const distanceMeters = route.distance;
      const durationSeconds = route.duration;
      if (typeof distanceMeters !== "number" || typeof durationSeconds !== "number" || !Number.isFinite(distanceMeters) || distanceMeters < 0 || !Number.isFinite(durationSeconds) || durationSeconds < 0) {
        return {
          status: "provider_error",
          provider,
          attribution: OSRM_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:invalid:${input.travelMode}`,
          reason: "The routing provider returned a distance or duration that could not be read.",
        };
      }
      const freshnessSeconds = options.freshnessSeconds ?? 900;
      return {
        status: "ok",
        provider,
        attribution: OSRM_ATTRIBUTION,
        travelMode: input.travelMode,
        distanceMeters,
        durationSeconds,
        observedAt,
        freshUntil: new Date(Date.parse(observedAt) + freshnessSeconds * 1000).toISOString(),
        providerReference: `${provider}:${input.travelMode}:${Math.round(distanceMeters)}:${Math.round(durationSeconds)}`,
      };
    },
  };
}

/**
 * OSRM says which road point it used for each destination and how far that is
 * from the point it was given. If that does not fit the home, the rows are out
 * of order and the time belongs to another home.
 */
function osrmAnsweredFor(home: { latitude: number; longitude: number }, waypoint: { location?: unknown; distance?: unknown } | null | undefined): boolean {
  const [longitude, latitude] = Array.isArray(waypoint?.location) ? waypoint.location as unknown[] : [];
  if (typeof longitude !== "number" || typeof latitude !== "number" || typeof waypoint?.distance !== "number" || !homesCoordinateIsValid({ latitude, longitude })) return false;
  return Math.abs(homesGreatCircleDistanceMeters(home, { latitude, longitude }) - waypoint.distance) <= 10 + waypoint.distance * 0.01;
}

const GOOGLE_ATTRIBUTION = "Route data by Google Maps Platform";
const GOOGLE_TRAVEL_MODE: Record<HomesTravelMode, string> = { driving: "DRIVE", walking: "WALK", transit: "TRANSIT" };

export type HomesGoogleRoutingOptions = HomesProviderHttpOptions & {
  /** Server-side only. A Google Maps Platform key is required and must never reach the app bundle. */
  apiKey: string;
  endpoint?: string;
  providerName?: string;
  freshnessSeconds?: number;
};

/**
 * Google Maps Platform Routes API (`computeRoutes`).
 *
 * The legacy Directions API can no longer be enabled for new Google Cloud
 * projects, so the Routes API is used. It is the only adapter that can answer
 * a transit question, and it needs a billed Google Cloud project, so it stays
 * off unless a key is configured.
 */
export function createGoogleRoutingAdapter(options: HomesGoogleRoutingOptions): HomesRoutingProviderAdapter {
  const provider = options.providerName ?? "google_routes";
  const endpoint = options.endpoint ?? "https://routes.googleapis.com/directions/v2:computeRoutes";
  return {
    provider,
    attribution: GOOGLE_ATTRIBUTION,
    supportedTravelModes: ["driving", "walking", "transit"],
    async computeRoute(input): Promise<HomesRawRouteProviderResult> {
      const observedAt = input.now ?? new Date().toISOString();
      const travelMode = GOOGLE_TRAVEL_MODE[input.travelMode];
      const body: Record<string, unknown> = {
        origin: { location: { latLng: { latitude: input.originLatitude, longitude: input.originLongitude } } },
        destination: { location: { latLng: { latitude: input.destinationLatitude, longitude: input.destinationLongitude } } },
        travelMode,
      };
      if (input.travelMode === "driving") {
        body.routingPreference = "TRAFFIC_AWARE";
        body.departureTime = observedAt;
      }
      if (input.travelMode === "transit") {
        body.departureTime = observedAt;
      }
      const outcome = await homesProviderFetchJson(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": options.apiKey,
          "x-goog-fieldmask": "routes.distanceMeters,routes.duration",
        },
        body: JSON.stringify(body),
      }, options);
      if (!outcome.ok) {
        return {
          status: outcome.kind === "http" ? "provider_error" : "unavailable",
          provider,
          attribution: GOOGLE_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:error:${input.travelMode}`,
          reason: outcome.message,
          ...homesProviderFailure(outcome),
        };
      }
      const payload = outcome.body as { routes?: Array<{ distanceMeters?: string | number; duration?: string; durationInTraffic?: string }>; error?: { message?: string } };
      if (payload.error) {
        return {
          status: "provider_error",
          provider,
          attribution: GOOGLE_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:error:${input.travelMode}`,
          reason: "The routing provider could not answer this request.",
          failure: "down",
        };
      }
      const route = payload.routes?.[0];
      if (!route) {
        return {
          status: "unavailable",
          provider,
          attribution: GOOGLE_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:no-route:${input.travelMode}`,
          reason: "The routing provider did not return a route for this pair of points.",
        };
      }
      const distanceMeters = route.distanceMeters;
      const durationText = route.duration ?? "";
      const durationSeconds = /^\d+(?:\.\d+)?s$/.test(durationText) ? Number(durationText.slice(0, -1)) : NaN;
      if (typeof distanceMeters !== "number" || typeof durationSeconds !== "number" || !Number.isFinite(distanceMeters) || distanceMeters < 0 || !Number.isFinite(durationSeconds) || durationSeconds < 0) {
        return {
          status: "provider_error",
          provider,
          attribution: GOOGLE_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:invalid:${input.travelMode}`,
          reason: "The routing provider returned a distance or duration that could not be read.",
        };
      }
      const freshnessSeconds = options.freshnessSeconds ?? 900;
      return {
        status: "ok",
        provider,
        attribution: GOOGLE_ATTRIBUTION,
        travelMode: input.travelMode,
        distanceMeters,
        durationSeconds,
        observedAt,
        freshUntil: new Date(Date.parse(observedAt) + freshnessSeconds * 1000).toISOString(),
        providerReference: `${provider}:${input.travelMode}:${Math.round(distanceMeters)}:${Math.round(durationSeconds)}`,
      };
    },
  };
}

const ORS_ATTRIBUTION = "Routing by openrouteservice, map data © OpenStreetMap contributors";

export type HomesOpenRouteServiceOptions = HomesProviderHttpOptions & {
  apiKey: string;
  endpoint?: string;
  providerName?: string;
  freshnessSeconds?: number;
};

const ORS_PROFILE: Record<HomesTravelMode, string> = { driving: "driving-car", walking: "foot-walking", transit: "driving-car" };

/**
 * openrouteservice. It publishes driving and walking road networks and needs a
 * free-tier key, so it is used when one is configured.
 */
export function createOpenRouteServiceRoutingAdapter(options: HomesOpenRouteServiceOptions): HomesRoutingProviderAdapter {
  const provider = options.providerName ?? "openrouteservice";
  const endpoint = options.endpoint ?? "https://api.openrouteservice.org/v2/directions";
  return {
    provider,
    attribution: ORS_ATTRIBUTION,
    supportedTravelModes: ["driving", "walking"],
    async computeRoute(input): Promise<HomesRawRouteProviderResult> {
      const observedAt = input.now ?? new Date().toISOString();
      if (input.travelMode === "transit") {
        return {
          status: "unavailable",
          provider,
          attribution: ORS_ATTRIBUTION,
          travelMode: "transit",
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:unsupported:transit`,
          reason: "This routing provider does not publish transit routes.",
        };
      }
      const url = `${endpoint}/${ORS_PROFILE[input.travelMode]}?start=${input.originLongitude},${input.originLatitude}&end=${input.destinationLongitude},${input.destinationLatitude}`;
      const outcome = await homesProviderFetchJson(url, {
        headers: { authorization: options.apiKey },
      }, options);
      if (!outcome.ok) {
        return {
          status: outcome.kind === "http" ? "provider_error" : "unavailable",
          provider,
          attribution: ORS_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:error:${input.travelMode}`,
          reason: outcome.message,
          ...homesProviderFailure(outcome, true),
        };
      }
      const payload = outcome.body as { features?: Array<{ properties?: { summary?: { distance?: number; duration?: number } } }> };
      const feature = payload.features?.[0];
      const distanceMeters = feature?.properties?.summary?.distance;
      const durationSeconds = feature?.properties?.summary?.duration;
      if (typeof distanceMeters !== "number" || typeof durationSeconds !== "number" || !Number.isFinite(distanceMeters) || distanceMeters < 0 || !Number.isFinite(durationSeconds) || durationSeconds < 0) {
        return {
          status: feature ? "provider_error" : "unavailable",
          provider,
          attribution: ORS_ATTRIBUTION,
          travelMode: input.travelMode,
          observedAt,
          freshUntil: observedAt,
          providerReference: `${provider}:${feature ? "invalid" : "no-route"}:${input.travelMode}`,
          reason: feature
            ? "The routing provider returned a distance or duration that could not be read."
            : "The routing provider did not return a route for this pair of points.",
        };
      }
      const freshnessSeconds = options.freshnessSeconds ?? 900;
      return {
        status: "ok",
        provider,
        attribution: ORS_ATTRIBUTION,
        travelMode: input.travelMode,
        distanceMeters,
        durationSeconds,
        observedAt,
        freshUntil: new Date(Date.parse(observedAt) + freshnessSeconds * 1000).toISOString(),
        providerReference: `${provider}:${input.travelMode}:${Math.round(distanceMeters)}:${Math.round(durationSeconds)}`,
      };
    },
  };
}
