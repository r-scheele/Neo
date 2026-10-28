import type { AppDatabase } from "../../shared/db";
import {
  getHomesListingOwned,
  publicHomesAreaLabel,
  setHomesListingLocation,
  updateHomesListingDetails,
  type HomesListing,
  type HomesListingScope,
} from "../homes-listings";
import {
  getHomesSearchOwned,
  setHomesSearchReferenceLocation,
  updateHomesSearch,
  type HomesSearchScope,
  type HomesSearchSubscription,
} from "../homes-searches";

import {
  homesCoordinateIsValid,
  homesLooksLikeExactStreetAddress,
  homesSafeAreaViewport,
} from "./geo";
import type {
  HomesAreaCatalogEntry,
  HomesListingLocationOwnerProjection,
  HomesSafeAreaViewport,
  HomesSearchLocationProjection,
  HomesTravelMode,
} from "./types";

/** Public map cells are fixed independently of the exact property point. */
export function homesPublicAreaFor(
  coordinate: { latitude: number; longitude: number } | undefined,
  areaLabel?: string | null,
): HomesAreaCatalogEntry {
  const publicLabel = publicHomesAreaLabel(areaLabel);
  return {
    id: publicLabel || "unlabelled",
    label: publicLabel ?? "Area not provided",
    approximateCenter: coordinate ? {
      latitude: Math.round(coordinate.latitude * 10) / 10,
      longitude: Math.round(coordinate.longitude * 10) / 10,
    } : { latitude: 9.0829, longitude: 8.6753 },
    privacyRadiusMeters: coordinate ? 8000 : 500000,
  };
}

export function homesSafeViewportFor(
  coordinate: { latitude: number; longitude: number } | undefined,
  areaLabel?: string | null,
): HomesSafeAreaViewport {
  return homesSafeAreaViewport(homesPublicAreaFor(coordinate, areaLabel));
}

/* ------------------------------------------------------------------ *
 * Feature 5: location preferences for a search.
 * ------------------------------------------------------------------ */

export async function homesSetSearchLocation(
  db: AppDatabase,
  input: HomesSearchScope & {
    expectedVersion: number;
    sourceEventId: string;
    traceId: string;
    areaLabel?: string;
    referencePin?: { latitude: number; longitude: number; source: "whatsapp_shared_location" | "whatsapp_pinned_location" };
    now?: string;
  },
): Promise<{ search: HomesSearchSubscription; projection: HomesSearchLocationProjection; searchPaused: boolean }> {
  if (input.areaLabel === undefined && input.referencePin === undefined) {
    throw new Error("Homes location needs an area or a private reference pin.");
  }
  if (input.areaLabel !== undefined) {
    const label = input.areaLabel.trim();
    if (!label) throw new Error("Homes area label cannot be empty.");
    if (label.length > 160) throw new Error("Homes area label must be 160 characters or fewer.");
    if (homesLooksLikeExactStreetAddress(label)) {
      throw new Error("Homes public area must be a neighbourhood or district, not an exact street address.");
    }
  }
  if (input.referencePin && !homesCoordinateIsValid(input.referencePin)) {
    throw new Error("Homes reference pin must be a valid coordinate.");
  }
  const scope: HomesSearchScope = {
    tenantId: input.tenantId,
    actorId: input.actorId,
    participantId: input.participantId,
    subscriptionId: input.subscriptionId,
    conversationIdentity: input.conversationIdentity,
  };
  const before = await getHomesSearchOwned(db, scope);
  if (before.version !== input.expectedVersion) throw new Error("Homes search changed. Review the current version.");
  const search = await db.transaction(async (transaction) => {
    let current = before;
    if (input.areaLabel !== undefined) {
      current = await updateHomesSearch(transaction, {
        ...scope,
        expectedVersion: current.version,
        sourceEventId: `${input.sourceEventId}:area`,
        traceId: input.traceId,
        areaLabel: input.areaLabel.trim(),
        ...(input.now ? { now: input.now } : {}),
      });
    }
    if (input.referencePin) {
      current = await setHomesSearchReferenceLocation(transaction, {
        ...scope,
        expectedVersion: current.version,
        latitude: input.referencePin.latitude,
        longitude: input.referencePin.longitude,
        source: input.referencePin.source,
        sourceEventId: `${input.sourceEventId}:pin`,
        traceId: input.traceId,
        ...(input.now ? { now: input.now } : {}),
      });
    }
    return current;
  });
  return {
    search,
    projection: homesSearchLocationProjectionFrom(search),
    searchPaused: before.status === "active" && search.status === "paused",
  };
}

export function homesSearchLocationProjectionFrom(search: HomesSearchSubscription): HomesSearchLocationProjection {
  const hasPin = search.referenceLatitude !== undefined && search.referenceLongitude !== undefined;
  const coordinate = hasPin ? { latitude: search.referenceLatitude!, longitude: search.referenceLongitude! } : undefined;
  return {
    subscriptionId: search.id,
    status: search.status,
    version: search.version,
    areaLabel: search.areaLabel ?? null,
    hasPrivateReferencePin: hasPin,
    referenceLocationSource: search.referenceLocationSource ?? null,
    ...(coordinate ? { ownerDraftPinPreview: coordinate } : {}),
    safeViewport: homesSafeViewportFor(coordinate, search.areaLabel),
    maxDistanceKm: search.maxDistanceKm ?? null,
    desiredTravelMinutes: search.desiredTravelMinutes ?? null,
    travelMode: search.travelMode ?? null,
    mobilityPreferenceConfirmed: search.mobilityPreferenceConfirmed,
    updatedAt: search.updatedAt,
  };
}

export async function homesSearchLocationProjection(
  db: AppDatabase,
  scope: HomesSearchScope,
): Promise<HomesSearchLocationProjection> {
  return homesSearchLocationProjectionFrom(await getHomesSearchOwned(db, scope));
}

/* ------------------------------------------------------------------ *
 * Feature 6: the distance filter for a search.
 * ------------------------------------------------------------------ */

export async function homesSetSearchDistanceFilter(
  db: AppDatabase,
  input: HomesSearchScope & {
    expectedVersion: number;
    sourceEventId: string;
    traceId: string;
    maxDistanceKm?: number;
    desiredTravelMinutes?: number;
    travelMode?: HomesTravelMode;
    mobilityPreferenceConfirmed?: boolean;
    now?: string;
  },
): Promise<{ search: HomesSearchSubscription; projection: HomesSearchLocationProjection; searchPaused: boolean }> {
  if (input.maxDistanceKm === undefined && input.desiredTravelMinutes === undefined && input.travelMode === undefined) {
    throw new Error("Homes distance filter needs a maximum distance, a travel time, or a travel mode.");
  }
  if (input.maxDistanceKm !== undefined && (!Number.isFinite(input.maxDistanceKm) || input.maxDistanceKm <= 0 || input.maxDistanceKm > 500)) {
    throw new Error("Homes maximum distance must be between 0 and 500 km.");
  }
  if (input.desiredTravelMinutes !== undefined && (!Number.isInteger(input.desiredTravelMinutes) || input.desiredTravelMinutes <= 0 || input.desiredTravelMinutes > 600)) {
    throw new Error("Homes travel time must be between 1 and 600 minutes.");
  }
  if (input.desiredTravelMinutes !== undefined && !input.travelMode) {
    throw new Error("Homes travel time needs a travel mode.");
  }
  if (input.travelMode !== undefined && !["driving", "walking", "transit"].includes(input.travelMode)) {
    throw new Error("Homes travel mode must be driving, walking or transit.");
  }
  const scope: HomesSearchScope = {
    tenantId: input.tenantId,
    actorId: input.actorId,
    participantId: input.participantId,
    subscriptionId: input.subscriptionId,
    conversationIdentity: input.conversationIdentity,
  };
  const before = await getHomesSearchOwned(db, scope);
  if (before.version !== input.expectedVersion) throw new Error("Homes search changed. Review the current version.");
  const search = await updateHomesSearch(db, {
    ...scope,
    expectedVersion: input.expectedVersion,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    ...(input.maxDistanceKm !== undefined ? { maxDistanceKm: input.maxDistanceKm } : {}),
    ...(input.desiredTravelMinutes !== undefined ? { desiredTravelMinutes: input.desiredTravelMinutes } : {}),
    ...(input.travelMode !== undefined ? { travelMode: input.travelMode } : {}),
    ...(input.mobilityPreferenceConfirmed !== undefined ? { mobilityPreferenceConfirmed: input.mobilityPreferenceConfirmed } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  return {
    search,
    projection: homesSearchLocationProjectionFrom(search),
    searchPaused: before.status === "active" && search.status === "paused",
  };
}

/* ------------------------------------------------------------------ *
 * Feature 20: the property location of a listing.
 * ------------------------------------------------------------------ */

export async function homesSetListingPropertyLocation(
  db: AppDatabase,
  input: HomesListingScope & {
    expectedVersion: number;
    sourceEventId: string;
    traceId: string;
    areaLabel?: string;
    canonicalPin?: { latitude: number; longitude: number; source: "whatsapp_shared_location" | "whatsapp_pinned_location" };
    now?: string;
  },
): Promise<{ listing: HomesListing; projection: HomesListingLocationOwnerProjection }> {
  if (input.areaLabel === undefined && input.canonicalPin === undefined) {
    throw new Error("Homes property location needs a public area or a private pin.");
  }
  if (input.areaLabel !== undefined) {
    const label = input.areaLabel.trim();
    if (!label) throw new Error("Homes public area cannot be empty.");
    if (label.length > 160) throw new Error("Homes public area must be 160 characters or fewer.");
    if (homesLooksLikeExactStreetAddress(label)) {
      throw new Error("Homes public area must be a neighbourhood or district, not an exact street address.");
    }
  }
  if (input.canonicalPin && !homesCoordinateIsValid(input.canonicalPin)) {
    throw new Error("Homes property pin must be a valid coordinate.");
  }
  const scope: HomesListingScope = {
    tenantId: input.tenantId,
    actorId: input.actorId,
    ownerParticipantId: input.ownerParticipantId,
    listingId: input.listingId,
    conversationIdentity: input.conversationIdentity,
  };
  const before = await getHomesListingOwned(db, scope);
  if (before.version !== input.expectedVersion) throw new Error("Homes listing changed. Review the current version.");
  const listing = await db.transaction(async (transaction) => {
    let current = before;
    if (input.areaLabel !== undefined) {
      current = await updateHomesListingDetails(transaction, {
        ...scope,
        expectedVersion: current.version,
        sourceEventId: `${input.sourceEventId}:area`,
        traceId: input.traceId,
        areaLabel: input.areaLabel.trim(),
        ...(input.now ? { now: input.now } : {}),
      });
    }
    if (input.canonicalPin) {
      current = await setHomesListingLocation(transaction, {
        ...scope,
        expectedVersion: current.version,
        latitude: input.canonicalPin.latitude,
        longitude: input.canonicalPin.longitude,
        source: input.canonicalPin.source,
        sourceEventId: `${input.sourceEventId}:pin`,
        traceId: input.traceId,
        ...(input.now ? { now: input.now } : {}),
      });
    }
    return current;
  });
  return { listing, projection: homesListingLocationOwnerProjectionFrom(listing) };
}

export function homesListingLocationOwnerProjectionFrom(listing: HomesListing): HomesListingLocationOwnerProjection {
  const hasPin = listing.latitude !== undefined && listing.longitude !== undefined;
  const coordinate = hasPin ? { latitude: listing.latitude!, longitude: listing.longitude! } : undefined;
  return {
    listingId: listing.id,
    status: listing.status,
    version: listing.version,
    areaLabel: listing.areaLabel ?? null,
    hasPrivateCanonicalPin: hasPin,
    locationSource: listing.locationSource ?? null,
    ...(coordinate ? { ownerDraftPinPreview: coordinate } : {}),
    publicSafeViewport: homesSafeViewportFor(coordinate, listing.areaLabel),
    updatedAt: listing.updatedAt,
  };
}

export async function homesListingLocationOwnerProjection(
  db: AppDatabase,
  scope: HomesListingScope,
): Promise<HomesListingLocationOwnerProjection> {
  return homesListingLocationOwnerProjectionFrom(await getHomesListingOwned(db, scope));
}
