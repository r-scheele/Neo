import { createHmac } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { applicationUrl, readEnv, type RuntimeEnv } from "../../shared/env";
import { publicHomesAreaLabel } from "../homes-listings";
import { homesCostDescription } from "../homes-costs";
import { createUploadStorageFromEnv, type UploadStorage } from "../../shared/uploads";
import { preparedPhoto, preparedChapters } from "../homes-media-variants";
import { homesPropertyDetail, homesStaffOwnsConversation } from "../homes-renter-journey";
import { homesListingDisclosure } from "./disclosure";
import { homesNearbyAmenities } from "./amenities";
import { homesClientDistanceContext, homesDistanceComparison, type HomesMatchLocationContext } from "./distance";
import { homesSafeViewportFor } from "./location";
import type {
  HomesAmenitiesProviderAdapter,
  HomesApartmentCoreProjection,
  HomesApartmentDetailProjection,
  HomesApprovedMediaProjection,
  HomesDistanceComparisonSummary,
  HomesNearbyAmenitiesResult,
  HomesRoutingProviderAdapter,
} from "./types";

export type HomesApartmentDetailScope = { tenantId: string; participantId: string };

type LocationRow = {
  match_status: string;
  subscription_id: string;
  listing_latitude: string | number | null;
  listing_longitude: string | number | null;
  listing_area_label: string | null;
  listing_route_id: string;
  search_latitude: string | number | null;
  search_longitude: string | number | null;
  max_distance_km: string | number | null;
  desired_travel_minutes: string | number | null;
  travel_mode: "driving" | "walking" | "transit" | null;
};

type MediaRow = {
  id: string;
  media_type: "photo" | "video";
  classification: string;
  room_label: string | null;
  capture_date: string | null;
  provider: string;
  tenant_id: string;
  storage_key: string;
  content_type: string;
  byte_size: number;
  content_sha256: string;
};

/**
 * The apartment detail a seeker may see.
 *
 * It carries the type, area, rent, fees, availability and the approved media
 * the lister has permitted, plus the public area, the distance comparison and
 * the nearby places. The property's own coordinates are never part of it.
 */
export async function homesApartmentDetailProjection(
  db: AppDatabase,
  scope: HomesApartmentDetailScope,
  matchId: string,
  providers: { routing?: HomesRoutingProviderAdapter; amenities?: HomesAmenitiesProviderAdapter },
  options: { env?: RuntimeEnv; now?: string; routeFreshnessSeconds?: number; amenityFreshnessSeconds?: number; amenityRadiusMeters?: number; amenityLimit?: number } = {},
): Promise<HomesApartmentDetailProjection> {
  return apartmentProjection(db, scope, matchId, options.env, async (clientContext, areaLabel) => {
    const comparison: HomesDistanceComparisonSummary = await homesDistanceComparison(clientContext, providers.routing, {
      ...(options.now ? { now: options.now } : {}),
      ...(options.routeFreshnessSeconds ? { freshnessSeconds: options.routeFreshnessSeconds } : {}),
    });
    const nearbyAmenities: HomesNearbyAmenitiesResult = await homesNearbyAmenities(
      {
        tenantId: scope.tenantId,
        matchId,
        listingId: clientContext.listingId,
        areaLabel,
        distanceBasis: clientContext.distanceBasis,
        ...(clientContext.listingLatitude !== undefined ? { listingLatitude: clientContext.listingLatitude } : {}),
        ...(clientContext.listingLongitude !== undefined ? { listingLongitude: clientContext.listingLongitude } : {}),
      },
      providers.amenities,
      {
        ...(options.now ? { now: options.now } : {}),
        ...(options.amenityRadiusMeters ? { radiusMeters: options.amenityRadiusMeters } : {}),
        ...(options.amenityLimit ? { limit: options.amenityLimit } : {}),
        ...(options.amenityFreshnessSeconds ? { freshnessSeconds: options.amenityFreshnessSeconds } : {}),
      },
    );
    return { distanceComparison: { ...comparison, matchId, subscriptionId: comparison.subscriptionId }, nearbyAmenities };
  });
}

/**
 * The same apartment, answered without waiting for an outside map service. The
 * travel parts are left out, not marked unavailable: `/api/homes/routes/estimate`
 * and `/api/homes/amenities/nearby` answer them.
 */
export async function homesApartmentCoreProjection(
  db: AppDatabase, scope: HomesApartmentDetailScope, matchId: string, options: { env?: RuntimeEnv } = {},
): Promise<HomesApartmentCoreProjection> {
  return apartmentProjection(db, scope, matchId, options.env, async () => ({}));
}

async function apartmentProjection<TTravel extends object>(
  db: AppDatabase, scope: HomesApartmentDetailScope, matchId: string, env: RuntimeEnv | undefined,
  readTravel: (clientContext: HomesMatchLocationContext, areaLabel: string) => Promise<TTravel>,
): Promise<HomesApartmentCoreProjection & TTravel> {
  const detail = await homesPropertyDetail(db, scope, matchId);
  const row = await db.queryOne<LocationRow>(
    `SELECT m.status AS match_status, m.subscription_id, l.latitude AS listing_latitude, l.longitude AS listing_longitude, l.area_label AS listing_area_label,
      l.source_route_id AS listing_route_id, s.reference_latitude AS search_latitude, s.reference_longitude AS search_longitude,
      s.max_distance_km, s.desired_travel_minutes, s.travel_mode
     FROM homes_matches m
     JOIN homes_listings l ON l.id = m.listing_id AND l.tenant_id = m.tenant_id
     JOIN homes_search_subscriptions s ON s.id = m.subscription_id AND s.tenant_id = m.tenant_id
     WHERE m.id = $1 AND m.tenant_id = $2 AND m.seeker_participant_id = $3`,
    [matchId, scope.tenantId, scope.participantId],
  );
  if (!row) throw new Error("Property unavailable for this Homes search.");

  const listingLatitude = row.listing_latitude === null ? undefined : Number(row.listing_latitude);
  const listingLongitude = row.listing_longitude === null ? undefined : Number(row.listing_longitude);
  const searchLatitude = row.search_latitude === null ? undefined : Number(row.search_latitude);
  const searchLongitude = row.search_longitude === null ? undefined : Number(row.search_longitude);
  const areaLabel = publicHomesAreaLabel(row.listing_area_label ?? detail.area) ?? "Area unknown";

  const context: HomesMatchLocationContext = {
    tenantId: scope.tenantId,
    listingId: detail.listingId,
    subscriptionId: row.subscription_id,
    ...(listingLatitude !== undefined ? { listingLatitude } : {}),
    ...(listingLongitude !== undefined ? { listingLongitude } : {}),
    ...(searchLatitude !== undefined ? { searchLatitude } : {}),
    ...(searchLongitude !== undefined ? { searchLongitude } : {}),
    listingAreaLabel: areaLabel,
    ...(row.max_distance_km !== null ? { maxDistanceKm: Number(row.max_distance_km) } : {}),
    ...(row.desired_travel_minutes !== null ? { desiredTravelMinutes: Number(row.desired_travel_minutes) } : {}),
    ...(row.travel_mode ? { travelMode: row.travel_mode } : {}),
  };
  const disclosure = await homesListingDisclosure(db, scope, detail.listingId, matchId);
  const disclosedListerPhone = disclosure.contact.canonicalPhone ?? undefined;
  const clientContext = homesClientDistanceContext(context, detail.current && disclosure.exactLocationVisible);
  const travel = await readTravel(clientContext, areaLabel);

  const mediaPreferenceMode = await homesMediaPreferenceMode(db, scope);
  const media = await homesApprovedMedia(db, scope, detail.listingId);
  const approvedMedia = await homesApprovedMediaProjection(db, scope, matchId, detail.listingId, row.listing_route_id, media, mediaPreferenceMode, env);


  return {
    matchId,
    listingId: detail.listingId,
    subscriptionId: row.subscription_id,
    matchStatus: (row.match_status as HomesApartmentDetailProjection["matchStatus"]),
    current: detail.current,
    apartmentType: detail.apartmentType,
    areaLabel: areaLabel,
    publicLocationViewport: homesSafeViewportFor(
      listingLatitude !== undefined && listingLongitude !== undefined ? { latitude: listingLatitude, longitude: listingLongitude } : undefined,
      areaLabel,
    ),
    availableFrom: detail.availableFrom,
    observedAt: detail.observedAt,
    sourceLabel: detail.source,
    reasons: detail.reasons,
    saved: detail.saved,
    note: detail.note,
    costs: detail.costs,
    costNarrative: homesCostDescription(detail.costs),
    propertyNarrative: `${detail.apartmentType} in ${areaLabel}.`,
    mediaPreferenceMode,
    matchedPhotoPermission: media.photosAllowed,
    matchedVideoPermission: media.videosAllowed,
    approvedMedia,
    ...travel,
    privacyBoundary: {
      exactCoordinatesWithheld: true,
      contact: disclosure.contact,
      contactDetailsWithheldUntilMutualConsent: !disclosedListerPhone,
      ...(disclosedListerPhone ? { disclosedListerPhone } : {}),
      notice: "The exact address and the lister's contact details stay private until both people agree to share them.",
    },
  };
}

async function homesMediaPreferenceMode(
  db: AppDatabase,
  scope: HomesApartmentDetailScope,
): Promise<HomesApartmentDetailProjection["mediaPreferenceMode"]> {
  const row = await db.queryOne<{ mode: HomesApartmentDetailProjection["mediaPreferenceMode"] }>(
    "SELECT mode FROM homes_media_preference WHERE tenant_id = $1 AND participant_id = $2",
    [scope.tenantId, scope.participantId],
  );
  return row?.mode ?? "standard";
}

async function homesApprovedMedia(
  db: AppDatabase,
  scope: HomesApartmentDetailScope,
  listingId: string,
): Promise<{ photosAllowed: boolean; videosAllowed: boolean; items: MediaRow[] }> {
  const listing = await db.queryOne<{ matched_media_permission: boolean; matched_video_permission: boolean }>(
    "SELECT matched_media_permission, matched_video_permission FROM homes_listings WHERE id = $1 AND tenant_id = $2",
    [listingId, scope.tenantId],
  );
  const photosAllowed = listing?.matched_media_permission ?? false;
  const videosAllowed = listing?.matched_video_permission ?? false;
  if (!photosAllowed && !videosAllowed) return { photosAllowed, videosAllowed, items: [] };
  const rows = await db.query<MediaRow>(
    `SELECT m.id, m.media_type, m.classification, m.room_label, m.capture_date, m.provider, m.tenant_id, m.storage_key, m.content_type, m.byte_size, m.content_sha256
     FROM homes_listing_media m
     JOIN homes_listings l ON l.id = m.listing_id AND l.tenant_id = m.tenant_id
     WHERE m.tenant_id = $1 AND m.listing_id = $2 AND m.status = 'approved'
       AND ((m.media_type = 'photo' AND l.matched_media_permission = TRUE) OR (m.media_type = 'video' AND l.matched_video_permission = TRUE))
     ORDER BY CASE m.classification WHEN 'interior' THEN 0 WHEN 'exterior' THEN 1 WHEN 'surroundings' THEN 2 ELSE 3 END, m.created_at, m.id`,
    [scope.tenantId, listingId],
  );
  return { photosAllowed, videosAllowed, items: rows };
}

async function homesApprovedMediaProjection(
  db: AppDatabase, scope: HomesApartmentDetailScope, matchId: string, listingId: string, routeId: string,
  media: { photosAllowed: boolean; videosAllowed: boolean; items: MediaRow[] },
  mode: HomesApartmentDetailProjection["mediaPreferenceMode"], env?: RuntimeEnv, storage?: UploadStorage,
): Promise<HomesApprovedMediaProjection[]> {
  if (mode === "text_only") return [];
  const signing = homesMediaSigning(env);
  const projection: HomesApprovedMediaProjection[] = [];
  for (const item of media.items) {
    if (item.media_type === "video" && mode !== "standard") continue;
    const base: HomesApprovedMediaProjection = {
      id: item.id, mediaType: item.media_type,
      classification: item.classification as HomesApprovedMediaProjection["classification"], roomLabel: item.room_label,
      captureDate: item.capture_date, sourceAttribution: "The supplier shared this. Neo has not verified the date or the home's condition.", signedUrl: null,
    };
    if (!storage || !signing) { projection.push(base); continue; }
    const chapters = item.media_type === "video" ? await preparedChapters(db, storage, item) : undefined;
    if (!chapters) await preparedPhoto(db, storage, item);
    for (const chapter of chapters ?? [undefined]) projection.push({
      ...base, id: chapter ? `${item.id}:${chapter.chapter_index}` : item.id,
      ...(chapter ? { chapterLabel: `Part ${chapter.chapter_index + 1} of ${chapters!.length}` } : {}),
      signedUrl: homesMediaSignedUrl(signing, { ...scope, matchId, listingId, mediaId: item.id, ...(chapter ? { chapterId: chapter.id } : {}), routeId, expiry: Date.now() + 5 * 60_000 }),
    });
  }
  return projection;
}

/** Prepare only the approved media requested by a current matched renter. */
export async function homesPrepareApartmentMedia(db: AppDatabase, scope: HomesApartmentDetailScope, matchId: string, mediaId: string, env: RuntimeEnv, storage?: UploadStorage): Promise<HomesApprovedMediaProjection[]> {
  const detail = await homesPropertyDetail(db, scope, matchId, true);
  if (await homesStaffOwnsConversation(db, scope)) throw new Error("Homes media is not available while support manages this conversation.");
  const media = await homesApprovedMedia(db, scope, detail.listingId);
  media.items = media.items.filter((item) => item.id === mediaId);
  if (!media.items.length) throw new Error("Homes media is not available.");
  const mode = await homesMediaPreferenceMode(db, scope);
  const route = await db.queryOne<{ source_route_id: string }>("SELECT source_route_id FROM homes_listings WHERE id = $1 AND tenant_id = $2", [detail.listingId, scope.tenantId]);
  if (!route || !homesMediaSigning(env)) throw new Error("Homes media is not available.");
  const prepared = await homesApprovedMediaProjection(db, scope, matchId, detail.listingId, route.source_route_id, media, mode, env, storage ?? createUploadStorageFromEnv(env));
  await homesPropertyDetail(db, scope, matchId, true);
  const stillAllowed = await homesApprovedMedia(db, scope, detail.listingId);
  if (!stillAllowed.items.some((item) => item.id === mediaId) || await homesMediaPreferenceMode(db, scope) !== mode) throw new Error("Homes media permission changed. Refresh this apartment.");
  return prepared;
}

type HomesMediaSigning = { baseUrl: string; secret: string };

function homesMediaSigning(runtimeEnv?: RuntimeEnv): HomesMediaSigning | undefined {
  try {
    const env = runtimeEnv ?? readEnv();
    if (!env.AUTH_SESSION_SECRET) return undefined;
    return { baseUrl: applicationUrl(env), secret: env.AUTH_SESSION_SECRET };
  } catch {
    return undefined;
  }
}

/**
 * The same short-lived proof the WhatsApp media links use. A photo link is
 * valid for five minutes and only opens while the lister's permission stands.
 */
function homesMediaSignedUrl(
  signing: HomesMediaSigning,
  proof: {
    tenantId: string;
    participantId: string;
    matchId: string;
    listingId: string;
    mediaId: string;
    chapterId?: string;
    routeId: string;
    expiry: number;
  },
): string {
  const payload = Buffer.from(JSON.stringify(proof)).toString("base64url");
  const origin = new URL(signing.baseUrl).origin;
  const signature = createHmac("sha256", signing.secret).update(`homes-native-media:${origin}:${payload}`).digest("base64url");
  const kind = proof.chapterId ? "videos" : "photos";
  return new URL(`/homes/${kind}/${proof.mediaId}?proof=${payload}.${signature}`, signing.baseUrl).toString();
}

