import type { RentalCostBreakdown, MoverThankYouDisplay } from "../rental-costs/types";
/**
 * The shapes the maps and details lane reads from the Homes backend.
 *
 * They mirror the backend projections in
 * `src/verticals/homes/mobile-maps-details/types.ts`. Nothing here holds an
 * exact property or reference coordinate: a public projection only carries a
 * coarse area and its approximate centre.
 */

export type HomesTravelMode = "driving" | "walking" | "transit";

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

export type HomesSearchLocationProjection = {
  subscriptionId: string;
  status: string;
  version: number;
  areaLabel: string | null;
  hasPrivateReferencePin: boolean;
  referenceLocationSource: "whatsapp_shared_location" | "whatsapp_pinned_location" | null;
  ownerDraftPinPreview?: { latitude: number; longitude: number };
  safeViewport: HomesSafeAreaViewport;
  maxDistanceKm: number | null;
  desiredTravelMinutes: number | null;
  travelMode: HomesTravelMode | null;
  mobilityPreferenceConfirmed: boolean;
  updatedAt: string;
};

export type HomesListingLocationOwnerProjection = {
  listingId: string;
  status: string;
  version: number;
  areaLabel: string | null;
  hasPrivateCanonicalPin: boolean;
  locationSource: "whatsapp_shared_location" | "whatsapp_pinned_location" | null;
  ownerDraftPinPreview?: { latitude: number; longitude: number };
  publicSafeViewport: HomesSafeAreaViewport;
  updatedAt: string;
};

export type HomesStraightLineDistanceSummary = {
  distanceBasis: "public_area" | "property";
  distanceKm: number | null;
  evidenceType: "great_circle" | null;
  withinSearchLimit: boolean | null;
  maxDistanceKm: number | null;
  explanation: string;
};

export type HomesRouteEstimateStatus = "ok" | "unavailable" | "missing_coordinates" | "provider_error";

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

export type HomesNearbyAmenitiesStatus = "ok" | "empty" | "missing_coordinates" | "unavailable" | "provider_error";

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
  classification: "interior" | "walkthrough" | "exterior" | "surroundings";
  roomLabel: string | null;
  captureDate: string | null;
  sourceAttribution: string;
  signedUrl: string | null;
};

export type HomesApartmentDetailProjection = {
  moverThankYou?: MoverThankYouDisplay;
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
  costs: {
    rentalCosts?: RentalCostBreakdown;
    knownUpfrontMinorUnits: number;
    complete: boolean;
    lines: string[];
    unknowns: string[];
    fees: { label: string; amountMinorUnits: number; cadence: string; dueTiming: string; refundable?: boolean }[];
    rentUpfront?: { amountMinorUnits: number; periods: number; period: "monthly" | "annual" };
    annualRentPlusFeesMinorUnits?: number;
  };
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

/** What the apartment screen asks for first. A server that does not know the short answer still sends both travel parts. */
export type HomesApartmentCoreProjection = Omit<HomesApartmentDetailProjection, "distanceComparison" | "nearbyAmenities">
  & Partial<Pick<HomesApartmentDetailProjection, "distanceComparison" | "nearbyAmenities">>;

export type HomesMapsConfig = {
  tileAttribution: string;
  travelModes: HomesTravelMode[];
  routingProvider: string | null;
  routingAttribution: string | null;
  supportedTravelModes: HomesTravelMode[];
  amenitiesProvider: string | null;
  amenitiesAttribution: string | null;
  amenitySearchRadiusMeters: number;
  notice: string;
};
