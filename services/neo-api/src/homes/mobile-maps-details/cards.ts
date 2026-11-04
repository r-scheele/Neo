import type {
  HomesApartmentDetailProjection,
  HomesDistanceComparisonSummary,
  HomesNearbyAmenitiesResult,
  HomesSearchLocationProjection,
} from "./types";

/**
 * The card types this lane publishes to the shared generative renderer.
 *
 * The renderer is owned by the search lane. These payloads are typed so the
 * renderer can draw a map pin, a distance comparison and an apartment detail
 * without knowing anything about the Homes domain.
 */
export type HomesMapsDetailsCardType =
  | "map_pin_distance_card"
  | "apartment_detail_preview_card"
  | "route_distance_amenities_card";

export type HomesMapsDetailsAction = {
  actionType: string;
  subjectId?: string;
  version?: number;
  confirmationId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
};

export type HomesMapsDetailsCard<TType extends HomesMapsDetailsCardType = HomesMapsDetailsCardType, TData = Record<string, unknown>> = {
  id: string;
  type: TType;
  title: string;
  subtitle?: string;
  version?: number;
  requiresExplicitConfirmation?: boolean;
  data: TData;
  actions?: Array<{
    id: string;
    label: string;
    tone?: "primary" | "secondary" | "danger";
    action: HomesMapsDetailsAction;
  }>;
};

export type HomesMapPinDistanceCardData = {
  subscriptionId: string;
  areaLabel: string | null;
  hasPrivateReferencePin: boolean;
  safeViewport: HomesSearchLocationProjection["safeViewport"];
  maxDistanceKm: number | null;
  desiredTravelMinutes: number | null;
  travelMode: HomesSearchLocationProjection["travelMode"];
  mobilityPreferenceConfirmed: boolean;
};

export function homesMapPinDistanceCard(projection: HomesSearchLocationProjection): HomesMapsDetailsCard<"map_pin_distance_card", HomesMapPinDistanceCardData> {
  return {
    id: `map-pin-distance:${projection.subscriptionId}`,
    type: "map_pin_distance_card",
    title: projection.areaLabel ? `Reference around ${projection.areaLabel}` : "Your reference point",
    subtitle: projection.maxDistanceKm === null
      ? "No maximum distance is set."
      : `Up to ${projection.maxDistanceKm} km from your reference.`,
    version: projection.version,
    data: {
      subscriptionId: projection.subscriptionId,
      areaLabel: projection.areaLabel,
      hasPrivateReferencePin: projection.hasPrivateReferencePin,
      safeViewport: projection.safeViewport,
      maxDistanceKm: projection.maxDistanceKm,
      desiredTravelMinutes: projection.desiredTravelMinutes,
      travelMode: projection.travelMode,
      mobilityPreferenceConfirmed: projection.mobilityPreferenceConfirmed,
    },
    actions: [
      {
        id: "set-reference-pin",
        label: "Place a private reference pin",
        tone: "primary",
        action: {
          actionType: "homes.maps_details.set_search_reference_pin",
          subjectId: projection.subscriptionId,
          version: projection.version,
          idempotencyKey: `homes.maps-details:reference:${projection.subscriptionId}:v${projection.version}`,
          payload: { subscriptionId: projection.subscriptionId },
        },
      },
      {
        id: "set-distance-limit",
        label: "Set a distance limit",
        tone: "secondary",
        action: {
          actionType: "homes.maps_details.set_distance_filter",
          subjectId: projection.subscriptionId,
          version: projection.version,
          idempotencyKey: `homes.maps-details:distance:${projection.subscriptionId}:v${projection.version}`,
          payload: { subscriptionId: projection.subscriptionId },
        },
      },
    ],
  };
}

export type HomesApartmentDetailPreviewCardData = {
  matchId: string;
  listingId: string;
  apartmentType: string;
  areaLabel: string;
  availableFrom: string | null;
  costNarrative: string;
  publicLocationViewport: HomesApartmentDetailProjection["publicLocationViewport"];
  approvedMediaCount: number;
  matchStatus: string;
  saved: boolean;
};

export function homesApartmentDetailPreviewCard(
  detail: HomesApartmentDetailProjection,
): HomesMapsDetailsCard<"apartment_detail_preview_card", HomesApartmentDetailPreviewCardData> {
  return {
    id: `apartment-detail:${detail.matchId}`,
    type: "apartment_detail_preview_card",
    title: `${detail.apartmentType} in ${detail.areaLabel}`,
    subtitle: detail.availableFrom ? `Available from ${detail.availableFrom}` : "Availability not confirmed",
    data: {
      matchId: detail.matchId,
      listingId: detail.listingId,
      apartmentType: detail.apartmentType,
      areaLabel: detail.areaLabel,
      availableFrom: detail.availableFrom,
      costNarrative: detail.costNarrative,
      publicLocationViewport: detail.publicLocationViewport,
      approvedMediaCount: detail.approvedMedia.length,
      matchStatus: detail.matchStatus,
      saved: detail.saved,
    },
    actions: [
      {
        id: "open-apartment-detail",
        label: "Open the apartment",
        tone: "primary",
        action: {
          actionType: "homes.maps_details.open_apartment_detail",
          subjectId: detail.matchId,
          idempotencyKey: `homes.maps-details:apartment:${detail.matchId}`,
          payload: { matchId: detail.matchId },
        },
      },
    ],
  };
}

export type HomesRouteDistanceAmenitiesCardData = {
  matchId: string;
  listingId: string;
  straightLine: HomesDistanceComparisonSummary["straightLine"];
  routesByMode: HomesDistanceComparisonSummary["routesByMode"];
  activeTravelMode: HomesDistanceComparisonSummary["activeTravelMode"];
  amenitiesStatus: HomesNearbyAmenitiesResult["status"];
  amenitiesDistanceBasis: HomesNearbyAmenitiesResult["distanceBasis"];
  amenities: HomesNearbyAmenitiesResult["items"];
  amenitiesProvider: string;
  amenitiesAttribution: string;
  amenitiesObservedAt: string;
};

export function homesRouteDistanceAmenitiesCard(
  comparison: HomesDistanceComparisonSummary,
  amenities: HomesNearbyAmenitiesResult,
): HomesMapsDetailsCard<"route_distance_amenities_card", HomesRouteDistanceAmenitiesCardData> {
  const active = comparison.routesByMode[comparison.activeTravelMode];
  const subtitle = active.status === "ok" && active.routeDistanceKm !== null
    ? `${active.routeDistanceKm} km by ${comparison.activeTravelMode} (${active.provider})`
    : `The ${comparison.activeTravelMode} route is unavailable.`;
  return {
    id: `route-distance-amenities:${comparison.matchId}`,
    type: "route_distance_amenities_card",
    title: "Distance and what is nearby",
    subtitle,
    data: {
      matchId: comparison.matchId,
      listingId: comparison.listingId,
      straightLine: comparison.straightLine,
      routesByMode: comparison.routesByMode,
      activeTravelMode: comparison.activeTravelMode,
      amenitiesStatus: amenities.status,
      amenitiesDistanceBasis: amenities.distanceBasis,
      amenities: amenities.items,
      amenitiesProvider: amenities.provider,
      amenitiesAttribution: amenities.attribution,
      amenitiesObservedAt: amenities.observedAt,
    },
  };
}
