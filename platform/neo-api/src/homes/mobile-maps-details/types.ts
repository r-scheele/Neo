import type { HomesCostFee, homesCostBreakdown } from "../homes-costs";
import type { HomesListingMediaClassification, HomesListingStatus } from "../homes-listings";
import type { HomesSearchStatus } from "../homes-searches";

/**
 * Travel modes a Homes route can be measured in. `transit` needs a provider that
 * actually publishes schedules; when none is configured the estimate stays
 * `unavailable` instead of being estimated.
 */
export type HomesTravelMode = "driving" | "walking" | "transit";

export type HomesLocationSource = "whatsapp_shared_location" | "whatsapp_pinned_location";

export type HomesAreaCatalogEntry = {
  id: string;
  label: string;
  approximateCenter: { latitude: number; longitude: number };
  privacyRadiusMeters: number;
};

export type HomesSafeAreaViewport = {
  areaLabel: string;
  approximateCenter: { latitude: number; longitude: number };
  privacyRadiusMeters: number;
  exactCoordinatesDisclosed: false;
  privacyNotice: string;
};

export type HomesSearchLocationPreferenceInput = {
  tenantId: string;
  actorId: string;
  participantId: string;
  subscriptionId: string;
  conversationIdentity: string;
  expectedVersion: number;
  sourceEventId: string;
  traceId: string;
  areaLabel?: string;
  referencePin?: {
    latitude: number;
    longitude: number;
    source: HomesLocationSource;
  };
  now?: string;
};

export type HomesSearchDistanceFilterInput = {
  tenantId: string;
  actorId: string;
  participantId: string;
  subscriptionId: string;
  conversationIdentity: string;
  expectedVersion: number;
  sourceEventId: string;
  traceId: string;
  maxDistanceKm?: number;
  desiredTravelMinutes?: number;
  travelMode?: HomesTravelMode;
  mobilityPreferenceConfirmed?: boolean;
  now?: string;
};

export type HomesSearchLocationProjection = {
  subscriptionId: string;
  status: HomesSearchStatus;
  version: number;
  areaLabel: string | null;
  hasPrivateReferencePin: boolean;
  referenceLocationSource: HomesLocationSource | null;
  ownerDraftPinPreview?: { latitude: number; longitude: number };
  safeViewport: HomesSafeAreaViewport;
  maxDistanceKm: number | null;
  desiredTravelMinutes: number | null;
  travelMode: HomesTravelMode | null;
  mobilityPreferenceConfirmed: boolean;
  updatedAt: string;
};

export type HomesListingLocationInput = {
  tenantId: string;
  actorId: string;
  ownerParticipantId: string;
  listingId: string;
  conversationIdentity: string;
  expectedVersion: number;
  sourceEventId: string;
  traceId: string;
  areaLabel?: string;
  canonicalPin?: {
    latitude: number;
    longitude: number;
    source: HomesLocationSource;
  };
  now?: string;
};

export type HomesListingLocationOwnerProjection = {
  listingId: string;
  status: HomesListingStatus;
  version: number;
  areaLabel: string | null;
  hasPrivateCanonicalPin: boolean;
  locationSource: HomesLocationSource | null;
  ownerDraftPinPreview?: { latitude: number; longitude: number };
  publicSafeViewport: HomesSafeAreaViewport;
  updatedAt: string;
};

/**
 * Straight-line distance between two private points. It is computed on the
 * sphere and is never presented as a road, walking or transit route.
 */
export type HomesStraightLineDistanceSummary = {
  distanceBasis: "public_area" | "property";
  distanceKm: number | null;
  evidenceType: "great_circle" | null;
  withinSearchLimit: boolean | null;
  maxDistanceKm: number | null;
  explanation: string;
};

export type HomesRouteEstimateStatus =
  | "ok"
  | "unavailable"
  | "missing_coordinates"
  | "provider_error";

export type HomesRouteDistanceEstimate = {
  distanceBasis: "public_area" | "property";
  status: HomesRouteEstimateStatus;
  travelMode: HomesTravelMode;
  provider: string;
  attribution: string;
  routeDistanceMeters: number | null;
  routeDistanceKm: number | null;
  durationMinutes: number | null;
  observedAt: string | null;
  freshUntil: string | null;
  evidenceId: string | null;
  withinDesiredTravelMinutes: boolean | null;
  desiredTravelMinutes: number | null;
  reason?: string;
  privacyRedacted: true;
};

export type HomesDistanceComparisonSummary = {
  matchId: string;
  listingId: string;
  subscriptionId: string;
  straightLine: HomesStraightLineDistanceSummary;
  routesByMode: Record<HomesTravelMode, HomesRouteDistanceEstimate>;
  activeTravelMode: HomesTravelMode;
};

export type HomesAmenityCategory =
  | "healthcare"
  | "groceries"
  | "education"
  | "finance"
  | "dining"
  | "transit_fuel"
  | "civic_worship"
  | "green_space";

export type HomesNearbyAmenityItem = {
  id: string;
  name: string;
  category: HomesAmenityCategory;
  subcategory: string;
  observedDistanceMeters: number;
  observedDistanceKm: number;
  provider: string;
  attribution: string;
  observedAt: string;
};

export type HomesNearbyAmenitiesStatus =
  | "ok"
  | "empty"
  | "missing_coordinates"
  | "unavailable"
  | "provider_error";

export type HomesNearbyAmenitiesResult = {
  distanceBasis: "public_area" | "property";
  status: HomesNearbyAmenitiesStatus;
  matchId: string;
  listingId: string;
  areaLabel: string;
  searchRadiusMeters: number;
  provider: string;
  attribution: string;
  observedAt: string;
  items: HomesNearbyAmenityItem[];
  reason?: string;
  privacyRedacted: true;
};

export type HomesApprovedMediaProjection = {
  chapterLabel?: string;
  id: string;
  mediaType: "photo" | "video";
  classification: HomesListingMediaClassification;
  roomLabel: string | null;
  captureDate: string | null;
  sourceAttribution: string;
  signedUrl: string | null;
};

export type HomesApartmentDetailProjection = {
  matchId: string;
  listingId: string;
  subscriptionId: string;
  matchStatus: "eligible" | "interested" | "declined" | "introduced" | "stale" | "expired";
  current: boolean;
  apartmentType: string;
  areaLabel: string;
  publicLocationViewport: HomesSafeAreaViewport;
  availableFrom: string | null;
  observedAt: string;
  sourceLabel: string;
  reasons: string[];
  saved: boolean;
  note: string;
  costs: ReturnType<typeof homesCostBreakdown>;
  costNarrative: string;
  propertyNarrative: string;
  mediaPreferenceMode: "standard" | "data_light" | "photos_only" | "text_only";
  matchedPhotoPermission: boolean;
  matchedVideoPermission: boolean;
  approvedMedia: HomesApprovedMediaProjection[];
  distanceComparison: HomesDistanceComparisonSummary;
  nearbyAmenities: HomesNearbyAmenitiesResult;
  privacyBoundary: {
    contact: { visible: boolean; canonicalPhone: string | null; basis: "owner" | "staff" | "introduction" | "not_authorized" };
    exactCoordinatesWithheld: true;
    contactDetailsWithheldUntilMutualConsent: boolean;
    disclosedListerPhone?: string;
    notice: string;
  };
};

/**
 * The provider's own answer, before anything is projected for a guest. It holds
 * no geometry: providers are asked for distances and durations only, so a
 * polyline terminating at a hidden property is never produced, let alone stored.
 */
export type HomesRawRouteProviderResult = {
  status: "ok" | "unavailable" | "provider_error";
  provider: string;
  attribution: string;
  travelMode: HomesTravelMode;
  distanceMeters?: number;
  durationSeconds?: number;
  observedAt: string;
  freshUntil: string;
  providerReference: string;
  reason?: string;
  /** Set when the service itself failed, so a caller with more homes to ask about can stop. */
  failure?: "busy" | "down";
};

export type HomesRawAmenityCandidate = {
  externalId: string;
  name: string;
  category: HomesAmenityCategory;
  subcategory: string;
  latitude: number;
  longitude: number;
};

export type HomesRawAmenitiesProviderResult = {
  status: "ok" | "unavailable" | "provider_error";
  provider: string;
  attribution: string;
  observedAt: string;
  candidates: HomesRawAmenityCandidate[];
  reason?: string;
};

/** A page goes before a search refresh somebody waits for, and that goes before measuring after the answer. */
export type HomesRequestPriority = "page" | "refresh" | "background";

export interface HomesRoutingProviderAdapter {
  readonly provider: string;
  readonly attribution: string;
  readonly supportedTravelModes: readonly HomesTravelMode[];
  computeRoute(input: {
    originLatitude: number;
    originLongitude: number;
    destinationLatitude: number;
    destinationLongitude: number;
    travelMode: HomesTravelMode;
    now?: string;
    /** Place in the line for a shared public server. */
    priority?: HomesRequestPriority;
  }): Promise<HomesRawRouteProviderResult>;
  /** Modes that `computeRoutes` may be used for. Empty or absent: ask about one home at a time. */
  readonly batchTravelModes?: readonly HomesTravelMode[];
  /** One request for one origin and several destinations. Returns one answer per destination, in the order asked. */
  computeRoutes?(input: {
    originLatitude: number;
    originLongitude: number;
    destinations: readonly { latitude: number; longitude: number }[];
    travelMode: HomesTravelMode;
    now?: string;
  }): Promise<HomesRawRouteProviderResult[]>;
}

export interface HomesAmenitiesProviderAdapter {
  readonly provider: string;
  readonly attribution: string;
  searchNearby(input: {
    latitude: number;
    longitude: number;
    radiusMeters: number;
    limit?: number;
    now?: string;
  }): Promise<HomesRawAmenitiesProviderResult>;
}

export type HomesMapsDetailsCostFeeInput = HomesCostFee;

/** Map tiles are proxied server-side so provider keys never reach the app. */
export type HomesMapTileSource = {
  tileUrlTemplate: string;
  attribution: string;
  userAgent: string;
  maxZoom: number;
};

export type HomesMapsProviderConfig = {
  routing?: HomesRoutingProviderAdapter;
  amenities?: HomesAmenitiesProviderAdapter;
  tiles?: HomesMapTileSource;
  /** Longest a provider answer stays usable before it is fetched again. */
  routeFreshnessSeconds: number;
  amenityFreshnessSeconds: number;
  amenitySearchRadiusMeters: number;
  amenityResultLimit: number;
};

export type HomesMapsProviderRegistry = {
  routing?: HomesRoutingProviderAdapter;
  amenities?: HomesAmenitiesProviderAdapter;
  tiles?: HomesMapTileSource;
  routeFreshnessSeconds: number;
  amenityFreshnessSeconds: number;
  amenitySearchRadiusMeters: number;
  amenityResultLimit: number;
};
