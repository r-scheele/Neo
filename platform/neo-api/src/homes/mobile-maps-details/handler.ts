import type { IncomingMessage, ServerResponse } from "node:http";

import type { AppDatabase } from "../../shared/db";
import { homesPropertyDetail } from "../homes-renter-journey";
import { homesApartmentCoreProjection, homesApartmentDetailProjection, homesPrepareApartmentMedia } from "./apartment-detail";
import { homesListingDisclosure } from "./disclosure";
import { homesNearbyAmenities } from "./amenities";
import { homesAreaCatalog } from "./area-catalog";
import { homesFindPublicPlaces } from "./places";
import { homesClientDistanceContext, homesDistanceComparison, homesRouteEstimate, homesRefreshTravelEvidence, type HomesMatchLocationContext } from "./distance";
import {
  homesListingLocationOwnerProjection,
  homesSearchLocationProjection,
  homesSetListingPropertyLocation,
  homesSetSearchDistanceFilter,
  homesSetSearchLocation,
} from "./location";
import { homesMapTile, homesTileAttribution } from "./tiles";
import { homesMapsProviders, type HomesMapsProviderSet } from "./providers/instance";

/**
 * The session the shared foundation issues. The shape is the one published in
 * the shared contract; only the fields this lane needs are named here.
 */
export type HomesMapsDetailsSession = {
  sessionId?: string;
  tenantId: string;
  routeId?: string;
  participantId: string;
  canonicalPhone: string;
  conversationIdentity: string;
  isStaff?: boolean;
};

/**
 * The route context the shared foundation passes to a feature handler. It
 * matches the published `HomesMobileRouteContext`, so this handler can be
 * registered directly as a `HomesMobileFeatureHandler`.
 */
export type HomesMapsDetailsRouteContext = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  pathname: string;
  db: AppDatabase;
  env?: import("../../shared/env").RuntimeEnv;
  requireSession: () => Promise<HomesMapsDetailsSession>;
  readJsonBody: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (status: number, payload: unknown) => void;
};

export type { HomesMapsProviderSet };

/**
 * The HTTP surface of the maps and details lane.
 *
 * Everything under `/api/homes/maps-details`, `/api/homes/routes` and
 * `/api/homes/amenities` belongs to this lane. It returns `true` when it has
 * answered the request and `false` when the path is not one of its own.
 */
export async function homesMobileMapsDetailsHandler(ctx: HomesMapsDetailsRouteContext, providers = homesMapsProviders()): Promise<boolean> {
  try { return await handleMapsDetails(ctx, providers); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    if (/not available|unavailable for this Homes search/i.test(error.message)) return respond(ctx, 404, { error: "Record unavailable." });
    if (/changed|current version/i.test(error.message)) return respond(ctx, 409, { error: "This record changed. Refresh it before saving." });
    if (/^Homes (pin|location|area|public area|reference pin|property pin|property location|maximum distance|travel time|travel mode|distance filter)|cannot be edited/i.test(error.message)) return respond(ctx, 400, { error: error.message });
    throw error;
  }
}

async function handleMapsDetails(ctx: HomesMapsDetailsRouteContext, providers: HomesMapsProviderSet): Promise<boolean> {
  const path = ctx.pathname;
  const method = ctx.method.toUpperCase();

  if (path === "/api/homes/maps-details/places" && method === "GET") {
    await ctx.requireSession();
    ctx.sendJson(200, { places: await homesFindPublicPlaces(ctx.url.searchParams.get("q") ?? "") });
    return true;
  }

  const tileMatch = /^\/api\/homes\/maps-details\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/.exec(path);
  if (tileMatch) {
    if (method !== "GET") return false;
    await homesMapTile(ctx.res, Number(tileMatch[1]), Number(tileMatch[2]), Number(tileMatch[3]));
    return true;
  }

  if (path === "/api/homes/maps-details/areas") {
    if (method !== "GET") return false;
    const session = await ctx.requireSession();
    ctx.sendJson(200, {
      areas: await homesAreaCatalog(ctx.db, session),
      notice: "These are public areas. A pin inside one is shown as the area, never as an address.",
    });
    return true;
  }

  if (path === "/api/homes/maps-details/config") {
    if (method !== "GET") return false;
    await ctx.requireSession();
    ctx.sendJson(200, {
      tileAttribution: homesTileAttribution(),
      travelModes: ["driving", "walking", "transit"],
      routingProvider: providers.routing?.provider ?? null,
      routingAttribution: providers.routing?.attribution ?? null,
      supportedTravelModes: providers.routing?.supportedTravelModes ?? [],
      amenitiesProvider: providers.amenities?.provider ?? null,
      amenitiesAttribution: providers.amenities?.attribution ?? null,
      amenitySearchRadiusMeters: providers.amenitySearchRadiusMeters,
      notice: "Straight-line distance and route distance are different measurements and are never shown as the same number.",
    });
    return true;
  }

  if (path === "/api/homes/maps-details/search-location") {
    if (method === "GET") {
      const session = await ctx.requireSession();
      const subscriptionId = ctx.url.searchParams.get("subscriptionId")?.trim();
      if (!subscriptionId) return respond(ctx, 400, { error: "subscriptionId is required." });
      const projection = await homesSearchLocationProjection(ctx.db, {
        tenantId: session.tenantId,
        actorId: session.canonicalPhone,
        participantId: session.participantId,
        subscriptionId,
        conversationIdentity: await homesRecordConversation(ctx.db, session, "search", subscriptionId),
      });
      ctx.sendJson(200, { location: projection });
      return true;
    }
    if (method === "POST") {
      const session = await ctx.requireSession();
      const body = await ctx.readJsonBody<{
        subscriptionId?: string;
        expectedVersion?: number;
        areaLabel?: string;
        referencePin?: { latitude?: number; longitude?: number; source?: string };
        sourceEventId?: string;
      }>();
      if (typeof body.subscriptionId !== "string" || !body.subscriptionId || typeof body.expectedVersion !== "number" || !Number.isInteger(body.expectedVersion)) {
        return respond(ctx, 400, { error: "subscriptionId and expectedVersion are required." });
      }
      if (body.areaLabel !== undefined && typeof body.areaLabel !== "string") return respond(ctx, 400, { error: "Public area must be text." });
      const result = await homesSetSearchLocation(ctx.db, {
        tenantId: session.tenantId,
        actorId: session.canonicalPhone,
        participantId: session.participantId,
        subscriptionId: body.subscriptionId,
        conversationIdentity: await homesRecordConversation(ctx.db, session, "search", body.subscriptionId),
        expectedVersion: body.expectedVersion,
        sourceEventId: body.sourceEventId ?? `mobile:search-location:${body.subscriptionId}:${body.expectedVersion}`,
        traceId: `mobile:search-location:${body.subscriptionId}`,
        ...(body.areaLabel !== undefined ? { areaLabel: body.areaLabel } : {}),
        ...(body.referencePin ? {
          referencePin: {
            latitude: pinNumber(body.referencePin.latitude),
            longitude: pinNumber(body.referencePin.longitude),
            source: body.referencePin.source === "whatsapp_shared_location" ? "whatsapp_shared_location" as const : "whatsapp_pinned_location" as const,
          },
        } : {}),
      });
      ctx.sendJson(200, { location: result.projection, searchPaused: result.searchPaused });
      return true;
    }
    return false;
  }

  if (path === "/api/homes/maps-details/distance-filter") {
    if (method !== "POST") return false;
    const session = await ctx.requireSession();
    const body = await ctx.readJsonBody<{
      subscriptionId?: string;
      expectedVersion?: number;
      maxDistanceKm?: number;
      desiredTravelMinutes?: number;
      travelMode?: string;
      mobilityPreferenceConfirmed?: boolean;
      sourceEventId?: string;
    }>();
    if (typeof body.subscriptionId !== "string" || !body.subscriptionId || typeof body.expectedVersion !== "number" || !Number.isInteger(body.expectedVersion)) {
      return respond(ctx, 400, { error: "subscriptionId and expectedVersion are required." });
    }
    const result = await homesSetSearchDistanceFilter(ctx.db, {
      tenantId: session.tenantId,
      actorId: session.canonicalPhone,
      participantId: session.participantId,
      subscriptionId: body.subscriptionId,
      conversationIdentity: await homesRecordConversation(ctx.db, session, "search", body.subscriptionId),
      expectedVersion: body.expectedVersion,
      sourceEventId: body.sourceEventId ?? `mobile:distance-filter:${body.subscriptionId}:${body.expectedVersion}`,
      traceId: `mobile:distance-filter:${body.subscriptionId}`,
      ...(body.maxDistanceKm !== undefined ? { maxDistanceKm: Number(body.maxDistanceKm) } : {}),
      ...(body.desiredTravelMinutes !== undefined ? { desiredTravelMinutes: Number(body.desiredTravelMinutes) } : {}),
      ...(body.travelMode !== undefined ? { travelMode: body.travelMode as "driving" | "walking" | "transit" } : {}),
      ...(body.mobilityPreferenceConfirmed !== undefined ? { mobilityPreferenceConfirmed: body.mobilityPreferenceConfirmed } : {}),
    });
    ctx.sendJson(200, { location: result.projection, searchPaused: result.searchPaused });
    return true;
  }

  if (path === "/api/homes/maps-details/listing-location") {
    if (method === "GET") {
      const session = await ctx.requireSession();
      const listingId = ctx.url.searchParams.get("listingId")?.trim();
      if (!listingId) return respond(ctx, 400, { error: "listingId is required." });
      const projection = await homesListingLocationOwnerProjection(ctx.db, {
        tenantId: session.tenantId,
        actorId: session.canonicalPhone,
        ownerParticipantId: session.participantId,
        listingId,
        conversationIdentity: await homesRecordConversation(ctx.db, session, "listing", listingId),
      });
      ctx.sendJson(200, { location: projection });
      return true;
    }
    if (method === "POST") {
      const session = await ctx.requireSession();
      const body = await ctx.readJsonBody<{
        listingId?: string;
        expectedVersion?: number;
        areaLabel?: string;
        canonicalPin?: { latitude?: number; longitude?: number; source?: string };
        sourceEventId?: string;
      }>();
      if (typeof body.listingId !== "string" || !body.listingId || typeof body.expectedVersion !== "number" || !Number.isInteger(body.expectedVersion)) {
        return respond(ctx, 400, { error: "listingId and expectedVersion are required." });
      }
      if (body.areaLabel !== undefined && typeof body.areaLabel !== "string") return respond(ctx, 400, { error: "Public area must be text." });
      const result = await homesSetListingPropertyLocation(ctx.db, {
        tenantId: session.tenantId,
        actorId: session.canonicalPhone,
        ownerParticipantId: session.participantId,
        listingId: body.listingId,
        conversationIdentity: await homesRecordConversation(ctx.db, session, "listing", body.listingId),
        expectedVersion: body.expectedVersion,
        sourceEventId: body.sourceEventId ?? `mobile:listing-location:${body.listingId}:${body.expectedVersion}`,
        traceId: `mobile:listing-location:${body.listingId}`,
        ...(body.areaLabel !== undefined ? { areaLabel: body.areaLabel } : {}),
        ...(body.canonicalPin ? {
          canonicalPin: {
            latitude: pinNumber(body.canonicalPin.latitude),
            longitude: pinNumber(body.canonicalPin.longitude),
            source: body.canonicalPin.source === "whatsapp_shared_location" ? "whatsapp_shared_location" as const : "whatsapp_pinned_location" as const,
          },
        } : {}),
      });
      ctx.sendJson(200, { location: result.projection });
      return true;
    }
    return false;
  }

  if (path === "/api/homes/maps-details/apartment") {
    if (method !== "GET") return false;
    const session = await ctx.requireSession();
    const matchId = ctx.url.searchParams.get("matchId")?.trim();
    if (!matchId) return respond(ctx, 400, { error: "matchId is required." });
    const scope = { tenantId: session.tenantId, participantId: session.participantId };
    // Only a client that loads travel into its own cards asks for this. Every other client gets the full answer.
    const detail = ctx.url.searchParams.get("travel") === "separate"
      ? await homesApartmentCoreProjection(ctx.db, scope, matchId, { env: ctx.env })
      : await homesApartmentDetailProjection(ctx.db, scope, matchId, providers, { env: ctx.env });
    ctx.sendJson(200, { apartment: detail });
    return true;
  }

  if (path === "/api/homes/maps-details/media") {
    if (method !== "POST") return false;
    const session = await ctx.requireSession();
    const body = await ctx.readJsonBody<{ matchId?: string; mediaId?: string }>();
    if (typeof body.matchId !== "string" || typeof body.mediaId !== "string" || !ctx.env) return respond(ctx, 400, { error: "matchId and mediaId are required." });
    const media = await homesPrepareApartmentMedia(ctx.db, session, body.matchId, body.mediaId, ctx.env);
    return respond(ctx, 200, { media });
  }

  if (path === "/api/homes/routes/estimate") {
    if (method !== "GET") return false;
    const session = await ctx.requireSession();
    const matchId = ctx.url.searchParams.get("matchId")?.trim();
    if (!matchId) return respond(ctx, 400, { error: "matchId is required." });
    const context = await homesMatchLocationContext(ctx.db, session, matchId);
    const travelMode = ctx.url.searchParams.get("travelMode") as "driving" | "walking" | "transit" | null;
    const mode = travelMode && ["driving", "walking", "transit"].includes(travelMode) ? travelMode : (context.travelMode ?? "driving");
    const clientContext = await homesClientContextForMatch(ctx.db, session, matchId, context);
    const comparison = await homesDistanceComparison(clientContext, providers.routing);
    ctx.sendJson(200, { estimate: comparison.routesByMode[mode], straightLine: comparison.straightLine, activeTravelMode: mode, routesByMode: comparison.routesByMode });
    return true;
  }

  if (path === "/api/homes/routes/refresh-evidence") {
    if (method !== "POST") return false;
    const session = await ctx.requireSession();
    const body = await ctx.readJsonBody<{ matchId?: string }>();
    if (!body.matchId) return respond(ctx, 400, { error: "matchId is required." });
    const context = await homesMatchLocationContext(ctx.db, session, body.matchId);
    const result = await homesRefreshTravelEvidence(ctx.db, context, providers.routing);
    const clientContext = await homesClientContextForMatch(ctx.db, session, body.matchId, context);
    const estimate = await homesRouteEstimate(clientContext, clientContext.travelMode ?? "driving", providers.routing);
    ctx.sendJson(200, { estimate, evidenceId: result.evidenceId });
    return true;
  }

  if (path === "/api/homes/amenities/nearby") {
    if (method !== "GET") return false;
    const session = await ctx.requireSession();
    const matchId = ctx.url.searchParams.get("matchId")?.trim();
    if (!matchId) return respond(ctx, 400, { error: "matchId is required." });
    const context = await homesMatchLocationContext(ctx.db, session, matchId);
    const clientContext = await homesClientContextForMatch(ctx.db, session, matchId, context);
    const radiusMeters = Number(ctx.url.searchParams.get("radiusMeters") ?? providers.amenitySearchRadiusMeters);
    const result = await homesNearbyAmenities({
      tenantId: session.tenantId,
      matchId,
      listingId: context.listingId,
      areaLabel: context.listingAreaLabel ?? "Area unknown",
      distanceBasis: clientContext.distanceBasis,
      ...(clientContext.listingLatitude !== undefined ? { listingLatitude: clientContext.listingLatitude } : {}),
      ...(clientContext.listingLongitude !== undefined ? { listingLongitude: clientContext.listingLongitude } : {}),
    }, providers.amenities, {
      radiusMeters: Number.isFinite(radiusMeters) ? radiusMeters : providers.amenitySearchRadiusMeters,
      limit: providers.amenityResultLimit,
      freshnessSeconds: providers.amenityFreshnessSeconds,
    });
    ctx.sendJson(200, { amenities: result });
    return true;
  }

  return false;
}

function pinNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Homes pin needs numeric latitude and longitude.");
  return value;
}

function respond(ctx: HomesMapsDetailsRouteContext, status: number, payload: unknown): true {
  ctx.sendJson(status, payload);
  return true;
}

async function homesMatchLocationContext(
  db: AppDatabase,
  session: HomesMapsDetailsSession,
  matchId: string,
): Promise<HomesMatchLocationContext> {
  await homesPropertyDetail(db, session, matchId);
  const row = await db.queryOne<{
    subscription_id: string;
    listing_id: string;
    listing_latitude: string | number | null;
    listing_longitude: string | number | null;
    listing_area_label: string | null;
    search_latitude: string | number | null;
    search_longitude: string | number | null;
    max_distance_km: string | number | null;
    desired_travel_minutes: string | number | null;
    travel_mode: "driving" | "walking" | "transit" | null;
  }>(
    `SELECT m.subscription_id, m.listing_id, l.latitude AS listing_latitude, l.longitude AS listing_longitude, l.area_label AS listing_area_label,
      s.reference_latitude AS search_latitude, s.reference_longitude AS search_longitude, s.max_distance_km, s.desired_travel_minutes, s.travel_mode
     FROM homes_matches m
     JOIN homes_listings l ON l.id = m.listing_id AND l.tenant_id = m.tenant_id
     JOIN homes_search_subscriptions s ON s.id = m.subscription_id AND s.tenant_id = m.tenant_id
     WHERE m.id = $1 AND m.tenant_id = $2 AND m.seeker_participant_id = $3`,
    [matchId, session.tenantId, session.participantId],
  );
  if (!row) throw new Error("Property unavailable for this Homes search.");
  return {
    tenantId: session.tenantId,
    listingId: row.listing_id,
    subscriptionId: row.subscription_id,
    ...(row.listing_latitude !== null ? { listingLatitude: Number(row.listing_latitude) } : {}),
    ...(row.listing_longitude !== null ? { listingLongitude: Number(row.listing_longitude) } : {}),
    ...(row.search_latitude !== null ? { searchLatitude: Number(row.search_latitude) } : {}),
    ...(row.search_longitude !== null ? { searchLongitude: Number(row.search_longitude) } : {}),
    ...(row.listing_area_label ? { listingAreaLabel: row.listing_area_label } : {}),
    ...(row.max_distance_km !== null ? { maxDistanceKm: Number(row.max_distance_km) } : {}),
    ...(row.desired_travel_minutes !== null ? { desiredTravelMinutes: Number(row.desired_travel_minutes) } : {}),
    ...(row.travel_mode ? { travelMode: row.travel_mode } : {}),
  };
}

async function homesRecordConversation(db: AppDatabase, session: HomesMapsDetailsSession, kind: "search" | "listing", id: string): Promise<string> {
  const row = kind === "search"
    ? await db.queryOne<{ conversation_identity: string }>("SELECT conversation_identity FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2 AND participant_id = $3", [id, session.tenantId, session.participantId])
    : await db.queryOne<{ conversation_identity: string }>("SELECT conversation_identity FROM homes_listings WHERE id = $1 AND tenant_id = $2 AND owner_participant_id = $3", [id, session.tenantId, session.participantId]);
  if (!row) throw new Error("Homes record not available.");
  return row.conversation_identity;
}

async function homesClientContextForMatch(db: AppDatabase, session: HomesMapsDetailsSession, matchId: string, context: HomesMatchLocationContext): Promise<HomesMatchLocationContext> {
  const detail = await homesPropertyDetail(db, session, matchId);
  const disclosure = await homesListingDisclosure(db, session, detail.listingId, matchId);
  return homesClientDistanceContext(context, detail.current && disclosure.exactLocationVisible);
}
