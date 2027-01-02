import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { UploadStorage } from "../src/shared/uploads";
import {
  addHomesListingMedia,
  createOrResumeHomesListingDraft,
  publishHomesListing,
  rejectHomesListing,
  setHomesListingLocation,
  stageHomesListingPublication,
  updateHomesListingDetails,
  withdrawHomesListing,
} from "../src/homes/homes-listings";
import {
  createOrResumeHomesSearchDraft,
  setHomesSearchReferenceLocation,
  stageHomesSearchAction,
  confirmHomesSearchAction,
  updateHomesSearch,
} from "../src/homes/homes-searches";
import { evaluateHomesListingMatches } from "../src/homes/homes-matching";
import { readEnv } from "../src/shared/env";
import { homesNativeMediaAllowed } from "../src/homes/homes-native-media";
import { homesApartmentDetailProjection, homesPrepareApartmentMedia } from "../src/homes/mobile-maps-details/apartment-detail";
import { homesListingDisclosure } from "../src/homes/mobile-maps-details/disclosure";
import { homesNearbyAmenities } from "../src/homes/mobile-maps-details/amenities";
import { homesClientDistanceContext, homesDistanceComparison, homesStraightLineSummary, homesRefreshSearchTravelEvidence, homesRefreshTravelEvidence } from "../src/homes/mobile-maps-details/distance";
import {
  homesListingLocationOwnerProjection,
  homesSearchLocationProjection,
  homesSetListingPropertyLocation,
  homesSetSearchDistanceFilter,
  homesSetSearchLocation,
} from "../src/homes/mobile-maps-details/location";
import { homesMobileMapsDetailsHandler } from "../src/homes/mobile-maps-details/handler";
import { homesMapPinDistanceCard, homesRouteDistanceAmenitiesCard } from "../src/homes/mobile-maps-details/cards";
import type { HomesAmenitiesProviderAdapter, HomesRoutingProviderAdapter } from "../src/homes/mobile-maps-details/types";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homesNativeMediaResponse } from "../src/homes/homes-native-media";
import { drainHomesMediaCleanup, preparedPhoto, safePhoto } from "../src/homes/homes-media-variants";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { homesErasureAuthority } from "./homes-erasure-fixture";

const TENANT = "neo-homes";
const LISTING_PHONE = "+2348000000901";
const SEEKER_PHONE = "+2348000000902";
const LISTING_LATITUDE = 9.0765;
const LISTING_LONGITUDE = 7.3986;
const SEARCH_LATITUDE = 9.1234;
const SEARCH_LONGITUDE = 7.4567;

const jpeg = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));
const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };

const stubRouting: HomesRoutingProviderAdapter = {
  provider: "stub_osrm",
  attribution: "Routing by OSRM, map data © OpenStreetMap contributors",
  supportedTravelModes: ["driving", "walking"],
  async computeRoute(input) {
    const observedAt = input.now ?? new Date().toISOString();
    if (!this.supportedTravelModes.includes(input.travelMode)) {
      return {
        status: "unavailable" as const,
        provider: "stub_osrm",
        attribution: "Routing by OSRM, map data © OpenStreetMap contributors",
        travelMode: input.travelMode,
        observedAt,
        freshUntil: observedAt,
        providerReference: "stub_osrm:unsupported",
        reason: "The configured routing provider does not publish transit routes.",
      };
    }
    return {
      status: "ok" as const,
      provider: "stub_osrm",
      attribution: "Routing by OSRM, map data © OpenStreetMap contributors",
      travelMode: input.travelMode,
      distanceMeters: 4213.7,
      durationSeconds: 512.4,
      observedAt,
      freshUntil: new Date(Date.parse(observedAt) + 900_000).toISOString(),
      providerReference: "stub_osrm:driving:4214:9",
    };
  },
};

const stubAmenities: HomesAmenitiesProviderAdapter = {
  provider: "stub_overpass",
  attribution: "Place data © OpenStreetMap contributors",
  async searchNearby(input) {
    return {
      status: "ok",
      provider: "stub_overpass",
      attribution: "Place data © OpenStreetMap contributors",
      observedAt: input.now ?? "2026-10-21T10:00:00.000Z",
      candidates: [
        { externalId: "osm:node:1", name: "Gwarinpa General Hospital", category: "healthcare", subcategory: "hospital", latitude: input.latitude + 0.001, longitude: input.longitude + 0.001 },
        { externalId: "osm:way:2", name: "Shoprite Gwarinpa", category: "groceries", subcategory: "supermarket", latitude: input.latitude + 0.004, longitude: input.longitude + 0.002 },
      ],
    };
  },
};

test("MD-05 a seeker chooses an area and places a private reference pin, and the public projection keeps it private", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const search = await seedSearch(db, SEEKER_PHONE);
    const scope = {
      tenantId: TENANT,
      actorId: SEEKER_PHONE,
      participantId: search.participantId,
      subscriptionId: search.id,
      conversationIdentity: `homes-primary:${SEEKER_PHONE}`,
    };
    const result = await homesSetSearchLocation(db, {
      ...scope,
      expectedVersion: search.version,
      sourceEventId: "mobile:reference-pin",
      traceId: "trace:reference-pin",
      areaLabel: "Gwarinpa",
      referencePin: { latitude: SEARCH_LATITUDE, longitude: SEARCH_LONGITUDE, source: "whatsapp_pinned_location" },
      now: "2026-10-21T10:00:00.000Z",
    });
    assert.equal(result.projection.hasPrivateReferencePin, true);
    assert.equal(result.projection.referenceLocationSource, "whatsapp_pinned_location");
    assert.equal(result.projection.areaLabel, "Gwarinpa");
    assert.equal(result.projection.safeViewport.areaLabel, "Gwarinpa");
    assert.equal(result.projection.safeViewport.exactCoordinatesDisclosed, false);
    assert.ok(result.projection.safeViewport.privacyRadiusMeters >= 1000);
    const row = await db.queryOne<{ reference_latitude: string; reference_longitude: string; area_label: string }>(
      "SELECT reference_latitude, reference_longitude, area_label FROM homes_search_subscriptions WHERE id = $1",
      [search.id],
    );
    assert.equal(Number(row?.reference_latitude), SEARCH_LATITUDE);
    assert.equal(Number(row?.reference_longitude), SEARCH_LONGITUDE);
    assert.equal(row?.area_label, "Gwarinpa");
    const reread = await homesSearchLocationProjection(db, scope);
    assert.equal(reread.hasPrivateReferencePin, true);
  } finally { await db.close(); }
});

test("MD-05 a public area label may not be an exact street address", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const search = await seedSearch(db, SEEKER_PHONE);
    await assert.rejects(() => homesSetSearchLocation(db, {
      tenantId: TENANT,
      actorId: SEEKER_PHONE,
      participantId: search.participantId,
      subscriptionId: search.id,
      conversationIdentity: `homes-primary:${SEEKER_PHONE}`,
      expectedVersion: search.version,
      sourceEventId: "mobile:bad-area",
      traceId: "trace:bad-area",
      areaLabel: "12 Ozumba Mbadiwe Avenue",
    }), /neighbourhood or district/i);
  } finally { await db.close(); }
});

test("MD-06 a distance limit and travel mode are stored and pause an active search for review", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const search = await seedSearch(db, SEEKER_PHONE);
    assert.equal(search.status, "active");
    const result = await homesSetSearchDistanceFilter(db, {
      tenantId: TENANT,
      actorId: SEEKER_PHONE,
      participantId: search.participantId,
      subscriptionId: search.id,
      conversationIdentity: `homes-primary:${SEEKER_PHONE}`,
      expectedVersion: search.version,
      sourceEventId: "mobile:distance-filter",
      traceId: "trace:distance-filter",
      maxDistanceKm: 12,
      desiredTravelMinutes: 30,
      travelMode: "driving",
      mobilityPreferenceConfirmed: true,
      now: "2026-10-21T10:00:00.000Z",
    });
    assert.equal(result.projection.maxDistanceKm, 12);
    assert.equal(result.projection.desiredTravelMinutes, 30);
    assert.equal(result.projection.travelMode, "driving");
    assert.equal(result.searchPaused, true);
    assert.equal(result.search.status, "paused");
    const row = await db.queryOne<{ max_distance_km: string; desired_travel_minutes: string; travel_mode: string }>(
      "SELECT max_distance_km, desired_travel_minutes, travel_mode FROM homes_search_subscriptions WHERE id = $1",
      [search.id],
    );
    assert.equal(Number(row?.max_distance_km), 12);
    assert.equal(Number(row?.desired_travel_minutes), 30);
    assert.equal(row?.travel_mode, "driving");
  } finally { await db.close(); }
});

test("MD-06 a travel time without a travel mode is refused", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const search = await seedSearch(db, SEEKER_PHONE);
    await assert.rejects(() => homesSetSearchDistanceFilter(db, {
      tenantId: TENANT,
      actorId: SEEKER_PHONE,
      participantId: search.participantId,
      subscriptionId: search.id,
      conversationIdentity: `homes-primary:${SEEKER_PHONE}`,
      expectedVersion: search.version,
      sourceEventId: "mobile:distance-filter-bad",
      traceId: "trace:distance-filter-bad",
      desiredTravelMinutes: 30,
    }), /travel mode/i);
  } finally { await db.close(); }
});

test("MD-20 an owner pins the property privately and gives a public area label", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListingDraft(db, LISTING_PHONE);
    const scope = {
      tenantId: TENANT,
      actorId: LISTING_PHONE,
      ownerParticipantId: listing.ownerParticipantId,
      listingId: listing.id,
      conversationIdentity: `homes-primary:${LISTING_PHONE}`,
    };
    const result = await homesSetListingPropertyLocation(db, {
      ...scope,
      expectedVersion: listing.version,
      sourceEventId: "mobile:property-location",
      traceId: "trace:property-location",
      areaLabel: "Gwarinpa",
      canonicalPin: { latitude: LISTING_LATITUDE, longitude: LISTING_LONGITUDE, source: "whatsapp_pinned_location" },
      now: "2026-08-03T12:00:00.000Z",
    });
    assert.equal(result.projection.hasPrivateCanonicalPin, true);
    assert.equal(result.projection.areaLabel, "Gwarinpa");
    assert.equal(result.projection.publicSafeViewport.areaLabel, "Gwarinpa");
    assert.equal(result.projection.publicSafeViewport.exactCoordinatesDisclosed, false);
    const reread = await homesListingLocationOwnerProjection(db, scope);
    assert.equal(reread.hasPrivateCanonicalPin, true);
    assert.equal(reread.locationSource, "whatsapp_pinned_location");
  } finally { await db.close(); }
});

test("MD-20 a published listing cannot have its location rewritten", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, LISTING_PHONE);
    await assert.rejects(() => homesSetListingPropertyLocation(db, {
      tenantId: TENANT,
      actorId: LISTING_PHONE,
      ownerParticipantId: listing.ownerParticipantId,
      listingId: listing.id,
      conversationIdentity: `homes-primary:${LISTING_PHONE}`,
      expectedVersion: listing.version,
      sourceEventId: "mobile:property-location-published",
      traceId: "trace:property-location-published",
      areaLabel: "Wuse 2",
    }), /cannot be edited/i);
  } finally { await db.close(); }
});

test("MD-13 the apartment detail shows the type, area, rent, fees, availability and approved media, and withholds the exact address", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, LISTING_PHONE);
    const search = await seedSearch(db, SEEKER_PHONE, SEARCH_LATITUDE, SEARCH_LONGITUDE);
    const match = await createMatch(db, listing.id, search.id);
    await db.execute("UPDATE homes_listings SET matched_media_permission = TRUE WHERE id = $1", [listing.id]);
    const detail = await homesApartmentDetailProjection(db, { tenantId: TENANT, participantId: search.participantId }, match.id, {
      routing: stubRouting,
      amenities: stubAmenities,
    });
    assert.equal(detail.apartmentType, "Two-bedroom flat");
    assert.equal(detail.areaLabel, "Gwarinpa");
    assert.equal(detail.availableFrom, "2026-09-01");
    assert.ok(detail.costs.knownUpfrontMinorUnits > 0);
    assert.match(detail.costNarrative, /₦/);
    assert.equal(detail.publicLocationViewport.areaLabel, "Gwarinpa");
    assert.equal(detail.publicLocationViewport.exactCoordinatesDisclosed, false);
    assert.equal(detail.matchedPhotoPermission, true);
    assert.ok(detail.approvedMedia.length >= 1);
    assert.equal(detail.approvedMedia[0]?.mediaType, "photo");
    assert.equal(detail.distanceComparison.straightLine.evidenceType, "great_circle");
    assert.ok((detail.distanceComparison.straightLine.distanceKm ?? 0) > 0);
    assert.equal(detail.distanceComparison.routesByMode.driving.status, "ok");
    assert.equal(detail.distanceComparison.routesByMode.driving.provider, "stub_osrm");
    assert.equal(detail.distanceComparison.routesByMode.transit.status, "unavailable");
    assert.equal(detail.nearbyAmenities.status, "ok");
    assert.equal(detail.nearbyAmenities.items[0]?.name, "Gwarinpa General Hospital");
    assert.match(detail.nearbyAmenities.attribution, /OpenStreetMap/);
    assert.equal(detail.privacyBoundary.exactCoordinatesWithheld, true);
    assert.equal(detail.privacyBoundary.contactDetailsWithheldUntilMutualConsent, true);

    const serialised = JSON.stringify(detail);
    assert.doesNotMatch(serialised, new RegExp(String(LISTING_LATITUDE)));
    assert.doesNotMatch(serialised, new RegExp(String(LISTING_LONGITUDE)));
    assert.doesNotMatch(serialised, new RegExp(String(SEARCH_LATITUDE)));
    assert.doesNotMatch(serialised, new RegExp(String(SEARCH_LONGITUDE)));
    assert.doesNotMatch(serialised, /polyline|geometry|overview/i);
    assert.doesNotMatch(serialised, /2348000000901/);
  } finally { await db.close(); }
});

test("MD-43 a route distance is never relabelled as a straight-line distance, and a missing provider stays unavailable", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, LISTING_PHONE);
    const search = await seedSearch(db, SEEKER_PHONE, SEARCH_LATITUDE, SEARCH_LONGITUDE);
    const match = await createMatch(db, listing.id, search.id);
    const comparison = await homesDistanceComparison({
      tenantId: TENANT,
      listingId: listing.id,
      subscriptionId: search.id,
      listingLatitude: LISTING_LATITUDE,
      listingLongitude: LISTING_LONGITUDE,
      searchLatitude: SEARCH_LATITUDE,
      searchLongitude: SEARCH_LONGITUDE,
      maxDistanceKm: 25,
      travelMode: "driving",
    }, stubRouting);
    assert.equal(comparison.straightLine.evidenceType, "great_circle");
    assert.equal(comparison.straightLine.withinSearchLimit, true);
    assert.equal(comparison.routesByMode.driving.status, "ok");
    assert.equal(comparison.routesByMode.driving.routeDistanceKm, 4.21);
    assert.equal(comparison.routesByMode.driving.durationMinutes, 9);
    assert.notEqual(comparison.straightLine.distanceKm, comparison.routesByMode.driving.routeDistanceKm);
    assert.equal(comparison.routesByMode.driving.privacyRedacted, true);

    const withoutProvider = await homesDistanceComparison({
      tenantId: TENANT,
      listingId: listing.id,
      subscriptionId: search.id,
      listingLatitude: LISTING_LATITUDE,
      listingLongitude: LISTING_LONGITUDE,
      searchLatitude: SEARCH_LATITUDE,
      searchLongitude: SEARCH_LONGITUDE,
    }, undefined);
    assert.equal(withoutProvider.routesByMode.driving.status, "unavailable");
    assert.match(withoutProvider.routesByMode.driving.reason ?? "", /No routing provider/i);

    const missingCoordinates = await homesDistanceComparison({
      tenantId: TENANT,
      listingId: listing.id,
      subscriptionId: search.id,
    }, stubRouting);
    assert.equal(missingCoordinates.routesByMode.driving.status, "missing_coordinates");
    assert.equal(missingCoordinates.straightLine.distanceKm, null);
    void match;
  } finally { await db.close(); }
});

test("MD-43 fresh provider travel evidence is recorded and the matcher can then use it", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, LISTING_PHONE);
    const search = await seedSearch(db, SEEKER_PHONE, SEARCH_LATITUDE, SEARCH_LONGITUDE, { desiredTravelMinutes: 30, travelMode: "driving" });
    const context = {
      tenantId: TENANT,
      listingId: listing.id,
      subscriptionId: search.id,
      listingLatitude: LISTING_LATITUDE,
      listingLongitude: LISTING_LONGITUDE,
      searchLatitude: SEARCH_LATITUDE,
      searchLongitude: SEARCH_LONGITUDE,
      desiredTravelMinutes: 30,
      travelMode: "driving" as const,
    };
    const beforeEvidence = await evaluateHomesListingMatches(db, {
      tenantId: TENANT, listingId: listing.id, routeId: "homes-primary",
      channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
      sourceEventId: "listing-published-without-evidence", traceId: "trace-no-evidence", now: "2026-08-03T12:00:00.000Z",
    });
    assert.equal(beforeEvidence.eligible.some((match) => match.subscriptionId === search.id), false);

    const refreshed = await homesRefreshSearchTravelEvidence(db, { tenantId: TENANT, participantId: search.participantId, subscriptionId: search.id }, { routing: stubRouting }, { now: "2026-08-03T12:01:00.000Z" });
    assert.equal(refreshed.recorded, 1);
    assert.equal(refreshed.nextListingId, null);
    const evidence = await db.queryOne<{ provider: string; travel_mode: string; duration_minutes: number; evidence_type: string }>(
      "SELECT provider, travel_mode, duration_minutes, evidence_type FROM homes_travel_evidence WHERE listing_id = $1 AND subscription_id = $2",
      [listing.id, search.id],
    );
    assert.equal(evidence?.provider, "stub_osrm");
    assert.equal(evidence?.travel_mode, "driving");
    assert.equal(evidence?.duration_minutes, 9);
    assert.equal(evidence?.evidence_type, "provider_route_time");

    const matched = await evaluateHomesListingMatches(db, {
      tenantId: TENANT, listingId: listing.id, routeId: "homes-primary",
      channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
      sourceEventId: "listing-published-with-evidence", traceId: "trace-evidence", now: "2026-08-03T12:02:00.000Z",
    });
    assert.ok(matched.eligible.some((match) => match.subscriptionId === search.id));

    await db.execute("UPDATE homes_search_subscriptions SET updated_at = $1 WHERE id = $2", ["2026-08-03T12:01:30.000Z", search.id]);
    const staleSearch = await evaluateHomesListingMatches(db, { tenantId: TENANT, listingId: listing.id, subscriptionId: search.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "stale-search-evidence", traceId: "stale-search-evidence", now: "2026-08-03T12:02:00.000Z" });
    assert.equal(staleSearch.eligible.length, 0, "An observation before the search changed must not qualify it");
    await db.execute("UPDATE homes_search_subscriptions SET updated_at = $1 WHERE id = $2", ["2026-08-03T11:03:00.000Z", search.id]);
    await db.execute("UPDATE homes_listings SET updated_at = $1 WHERE id = $2", ["2026-08-03T12:01:30.000Z", listing.id]);
    const staleListing = await evaluateHomesListingMatches(db, { tenantId: TENANT, listingId: listing.id, subscriptionId: search.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "stale-listing-evidence", traceId: "stale-listing-evidence", now: "2026-08-03T12:02:00.000Z" });
    assert.equal(staleListing.eligible.length, 0, "An observation before the listing changed must not qualify it");
  } finally { await db.close(); }
});

test("MD-13 nearby places carry attribution, a category and an observed distance, and never a coordinate", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const result = await homesNearbyAmenities({
      matchId: "match-1",
      listingId: "listing-1",
      areaLabel: "Gwarinpa",
      listingLatitude: LISTING_LATITUDE,
      listingLongitude: LISTING_LONGITUDE,
    }, stubAmenities, { now: "2026-10-21T10:00:00.000Z" });
    assert.equal(result.status, "ok");
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0]?.category, "healthcare");
    assert.ok((result.items[0]?.observedDistanceMeters ?? 0) > 0);
    assert.equal(result.items[0]?.provider, "stub_overpass");
    assert.match(result.attribution, /OpenStreetMap/);
    assert.equal(result.privacyRedacted, true);
    const serialised = JSON.stringify(result);
    assert.doesNotMatch(serialised, /"latitude"/);
    assert.doesNotMatch(serialised, /"longitude"/);
  } finally { await db.close(); }
});

test("MD-13 a listing with no place provider says so instead of inventing places", async () => {
  const result = await homesNearbyAmenities({
    matchId: "match-1",
    listingId: "listing-1",
    areaLabel: "Gwarinpa",
    listingLatitude: LISTING_LATITUDE,
    listingLongitude: LISTING_LONGITUDE,
  }, undefined);
  assert.equal(result.status, "unavailable");
  assert.equal(result.items.length, 0);
  assert.match(result.reason ?? "", /No place provider/i);
});

test("MD-13 the shared renderer cards carry the same safe data as the screen", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, LISTING_PHONE);
    const search = await seedSearch(db, SEEKER_PHONE, SEARCH_LATITUDE, SEARCH_LONGITUDE);
    const match = await createMatch(db, listing.id, search.id);
    const detail = await homesApartmentDetailProjection(db, { tenantId: TENANT, participantId: search.participantId }, match.id, {
      routing: stubRouting,
      amenities: stubAmenities,
    });
    const pinCard = homesMapPinDistanceCard({
      subscriptionId: search.id,
      status: "active",
      version: search.version,
      areaLabel: "Gwarinpa",
      hasPrivateReferencePin: true,
      referenceLocationSource: "whatsapp_pinned_location",
      safeViewport: { areaLabel: "Gwarinpa", approximateCenter: { latitude: 9.11, longitude: 7.405 }, privacyRadiusMeters: 2200, exactCoordinatesDisclosed: false, privacyNotice: "The exact location is withheld." },
      maxDistanceKm: 12,
      desiredTravelMinutes: 30,
      travelMode: "driving",
      mobilityPreferenceConfirmed: true,
      updatedAt: "2026-10-21T10:00:00.000Z",
    });
    assert.equal(pinCard.type, "map_pin_distance_card");
    assert.equal(pinCard.data.maxDistanceKm, 12);
    const routeCard = homesRouteDistanceAmenitiesCard(detail.distanceComparison, detail.nearbyAmenities);
    assert.equal(routeCard.type, "route_distance_amenities_card");
    assert.equal(routeCard.data.amenitiesStatus, "ok");
    assert.doesNotMatch(JSON.stringify(routeCard), /polyline|geometry/i);
  } finally { await db.close(); }
});

test("MD-13 the HTTP surface answers only its own paths and asks for a session", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const listing = await seedListing(db, LISTING_PHONE);
    const search = await seedSearch(db, SEEKER_PHONE, SEARCH_LATITUDE, SEARCH_LONGITUDE);
    const match = await createMatch(db, listing.id, search.id);
    const responses: Array<{ status: number; payload: unknown }> = [];
    const makeContext = (path: string, method: string, body: unknown = undefined) => ({
      req: {} as never,
      res: {} as never,
      url: new URL(`http://127.0.0.1:9093${path}`),
      method,
      pathname: path.split("?")[0]!,
      db,
      requireSession: async () => ({
        tenantId: TENANT,
        participantId: search.participantId,
        canonicalPhone: SEEKER_PHONE,
        conversationIdentity: `whatsapp:${SEEKER_PHONE}`,
        sessionId: "session-1",
      }),
      readJsonBody: async <T,>() => body as T,
      sendJson: (status: number, payload: unknown) => { responses.push({ status, payload }); },
    });

    assert.equal(await homesMobileMapsDetailsHandler(makeContext("/api/homes/maps-details/areas", "GET"), { routing: stubRouting, amenities: stubAmenities, routeFreshnessSeconds: 900, amenityFreshnessSeconds: 3600, amenitySearchRadiusMeters: 1500, amenityResultLimit: 30 }), true);
    assert.equal(responses[0]?.status, 200);
    const areas = (responses[0]?.payload as { areas: Array<{ label: string }> }).areas;
    assert.ok(areas.some((area) => area.label === "Gwarinpa"));

    assert.equal(await homesMobileMapsDetailsHandler(makeContext(`/api/homes/maps-details/apartment?matchId=${match.id}`, "GET"), { routing: stubRouting, amenities: stubAmenities, routeFreshnessSeconds: 900, amenityFreshnessSeconds: 3600, amenitySearchRadiusMeters: 1500, amenityResultLimit: 30 }), true);
    const apartment = (responses[1]?.payload as { apartment: { publicLocationViewport: { exactCoordinatesDisclosed: boolean } } }).apartment;
    assert.equal(apartment.publicLocationViewport.exactCoordinatesDisclosed, false);

    assert.equal(await homesMobileMapsDetailsHandler(makeContext("/api/homes/maps-details/apartment", "GET"), { routing: stubRouting, amenities: stubAmenities, routeFreshnessSeconds: 900, amenityFreshnessSeconds: 3600, amenitySearchRadiusMeters: 1500, amenityResultLimit: 30 }), true);
    assert.equal(responses[2]?.status, 400);

    const testProviders = { routing: stubRouting, amenities: stubAmenities, routeFreshnessSeconds: 900, amenityFreshnessSeconds: 3600, amenitySearchRadiusMeters: 1500, amenityResultLimit: 30 };
    const ownedPath = `/api/homes/maps-details/search-location?subscriptionId=${search.id}`;
    assert.equal(await homesMobileMapsDetailsHandler(makeContext(ownedPath, "GET"), testProviders), true);
    assert.equal((responses.at(-1)?.payload as { location: { version: number } }).location.version, search.version);
    const denied = makeContext(ownedPath, "GET");
    denied.requireSession = async () => ({ tenantId: "other-tenant", participantId: search.participantId, canonicalPhone: SEEKER_PHONE, conversationIdentity: `whatsapp:${SEEKER_PHONE}`, sessionId: "other" });
    await homesMobileMapsDetailsHandler(denied, testProviders);
    assert.equal(responses.at(-1)?.status, 404);
    const malformed = makeContext("/api/homes/maps-details/search-location", "POST", { subscriptionId: search.id, expectedVersion: search.version, referencePin: { latitude: null, longitude: "7.4" } });
    await homesMobileMapsDetailsHandler(malformed, testProviders);
    assert.equal(responses.at(-1)?.status, 400);
    const unauthenticated = makeContext(ownedPath, "GET");
    unauthenticated.requireSession = async () => { throw new Error("test authentication required"); };
    await assert.rejects(() => homesMobileMapsDetailsHandler(unauthenticated, testProviders), /authentication required/);
    assert.equal(await homesMobileMapsDetailsHandler(makeContext("/api/homes/other-lane", "GET"), { routing: stubRouting, amenities: stubAmenities, routeFreshnessSeconds: 900, amenityFreshnessSeconds: 3600, amenitySearchRadiusMeters: 1500, amenityResultLimit: 30 }), false);
  } finally { await db.close(); }
});

async function seedListingDraft(db: AppDatabase, phone: string) {
  const created = await createOrResumeHomesListingDraft(db, {
    tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`,
    sourceRouteId: "homes-primary", sourceEventId: `listing:${phone}`, traceId: `trace:listing:${phone}`, now: "2026-08-03T10:00:00.000Z",
  });
  const scope = { tenantId: TENANT, actorId: phone, ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: `homes-primary:${phone}` };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude: LISTING_LATITUDE, longitude: LISTING_LONGITUDE, source: "whatsapp_shared_location", sourceEventId: `location:${phone}`, traceId: `trace:location:${phone}`, now: "2026-08-03T10:01:00.000Z" });
  listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: "Two-bedroom flat", rentMinorUnits: 3_500_000_00, rentPeriod: "annual", rentPeriodsDueUpfront: 1, feesConfirmed: true, availabilityDate: "2026-09-01", areaLabel: "Gwarinpa", sourceEventId: `details:${phone}`, traceId: `trace:details:${phone}`, now: "2026-08-03T10:02:00.000Z" });
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "interior", provider: "meta", providerMediaId: `inside:${phone}`, providerMessageId: `inside:${phone}`, sourceEventId: `inside:${phone}`, traceId: `trace:inside:${phone}`, file: { contentType: "image/jpeg", fileName: "inside.jpg", data: jpeg }, now: "2026-08-03T10:03:00.000Z" })).listing;
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "exterior", provider: "meta", providerMediaId: `outside:${phone}`, providerMessageId: `outside:${phone}`, sourceEventId: `outside:${phone}`, traceId: `trace:outside:${phone}`, file: { contentType: "image/jpeg", fileName: "outside.jpg", data: jpeg }, now: "2026-08-03T10:04:00.000Z" })).listing;
  return { ...listing, ownerParticipantId: created.participant.id };
}

async function seedListing(db: AppDatabase, phone: string) {
  let draft = await seedListingDraft(db, phone);
  const scope = { tenantId: TENANT, actorId: phone, ownerParticipantId: draft.ownerParticipantId, listingId: draft.id, conversationIdentity: `homes-primary:${phone}` };
  draft = { ...await confirmFixtureRentalCosts(db, scope), ownerParticipantId: draft.ownerParticipantId };
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: draft.version, sourceEventId: `review:${phone}`, traceId: `trace:review:${phone}`, expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
  const published = await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: `publish:${phone}`, traceId: `trace:publish:${phone}`, now: "2026-08-03T10:06:00.000Z" });
  return { ...published, ownerParticipantId: draft.ownerParticipantId };
}

async function seedSearch(
  db: AppDatabase,
  phone: string,
  latitude = 9.0765,
  longitude = 7.3986,
  travel: { desiredTravelMinutes?: number; travelMode?: "driving" | "walking" | "transit"; maxDistanceKm?: number } = {},
) {
  const created = await createOrResumeHomesSearchDraft(db, {
    tenantId: TENANT, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`,
    sourceRouteId: "homes-primary", sourceEventId: `search:${phone}`, traceId: `trace:search:${phone}`, now: "2026-08-03T11:00:00.000Z",
  });
  const scope = { tenantId: TENANT, actorId: phone, participantId: created.participant.id, subscriptionId: created.subscription.id, conversationIdentity: `homes-primary:${phone}` };
  let search = await updateHomesSearch(db, {
    ...scope, expectedVersion: 1, apartmentType: "Two-bedroom flat", areaLabel: "Gwarinpa",
    maxRentMinorUnits: 4_000_000_00, maxRentPeriod: "annual", feeTreatment: "rent_plus_disclosed_fees",
    moveInStart: "2026-09-01", moveInEnd: "2026-09-30", mobilityPreferenceConfirmed: true,
    notificationPreference: "standard", notificationConsent: true, expiresAt: "2026-12-01T00:00:00.000Z",
    ...(travel.desiredTravelMinutes !== undefined && travel.travelMode ? { desiredTravelMinutes: travel.desiredTravelMinutes, travelMode: travel.travelMode } : {}),
    ...(travel.maxDistanceKm !== undefined ? { maxDistanceKm: travel.maxDistanceKm } : {}),
    sourceEventId: `search-details:${phone}`, traceId: `trace:search-details:${phone}`, now: "2026-08-03T11:01:00.000Z",
  });
  search = await setHomesSearchReferenceLocation(db, {
    ...scope, expectedVersion: search.version, latitude, longitude, source: "whatsapp_shared_location",
    sourceEventId: `search-location:${phone}`, traceId: `trace:search-location:${phone}`, now: "2026-08-03T11:01:30.000Z",
  });
  const review = await stageHomesSearchAction(db, { ...scope, action: "activate_search", expectedVersion: search.version, sourceEventId: `search-review:${phone}`, traceId: `trace:search-review:${phone}`, expiresAt: "2026-08-03T11:30:00.000Z", now: "2026-08-03T11:02:00.000Z" });
  const active = await confirmHomesSearchAction(db, { ...scope, action: "activate_search", token: review.token, confirmationEventId: `search-activate:${phone}`, traceId: `trace:search-activate:${phone}`, now: "2026-08-03T11:03:00.000Z" });
  return { ...active, participantId: created.participant.id };
}

async function createMatch(db: AppDatabase, listingId: string, subscriptionId: string) {
  const evaluated = await evaluateHomesListingMatches(db, {
    tenantId: TENANT, listingId, routeId: "homes-primary",
    channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" },
    sourceEventId: "listing-published-match", traceId: "trace-match", now: "2026-08-03T13:00:00.000Z",
  });
  const match = evaluated.eligible.find((entry) => entry.subscriptionId === subscriptionId);
  if (!match) throw new Error("No match was created for the seeded search.");
  const row = await db.queryOne<{ id: string }>("SELECT id FROM homes_matches WHERE listing_id = $1 AND subscription_id = $2", [listingId, subscriptionId]);
  assert.equal(row!.id, match.id);
  return match;
}


test("MD boundaries refuse stale versions and another participant's pins without overwriting records", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const search = await seedSearch(db, SEEKER_PHONE);
    const listing = await seedListingDraft(db, LISTING_PHONE);
    const scope = { tenantId: TENANT, actorId: SEEKER_PHONE, participantId: search.participantId, subscriptionId: search.id, conversationIdentity: `homes-primary:${SEEKER_PHONE}` };
    for (const write of [homesSetSearchLocation, homesSetSearchDistanceFilter]) {
      await assert.rejects(() => write(db, { ...scope, expectedVersion: search.version - 1, sourceEventId: "stale", traceId: "stale", areaLabel: "New area", maxDistanceKm: 10 }), /changed/i);
    }
    await assert.rejects(() => homesSetListingPropertyLocation(db, { tenantId: TENANT, actorId: LISTING_PHONE, ownerParticipantId: listing.ownerParticipantId, listingId: listing.id, conversationIdentity: `homes-primary:${LISTING_PHONE}`, expectedVersion: listing.version - 1, sourceEventId: "stale", traceId: "stale", areaLabel: "New area" }), /changed/i);
    await assert.rejects(() => homesSearchLocationProjection(db, { ...scope, participantId: listing.ownerParticipantId }), /unavailable|not available|not found|belong/i);
    await assert.rejects(() => homesListingLocationOwnerProjection(db, { tenantId: TENANT, actorId: SEEKER_PHONE, ownerParticipantId: search.participantId, listingId: listing.id, conversationIdentity: scope.conversationIdentity }), /unavailable|not available|not found|belong/i);
    assert.equal((await homesSearchLocationProjection(db, scope)).version, search.version);
  } finally { await db.close(); }
});


test("MDP-PRIV-01/02 two hidden property pins in one public cell produce identical public measurements", async () => {
  const base = { tenantId: TENANT, listingId: "private", subscriptionId: "owned-search", searchLatitude: 9.12, searchLongitude: 7.45, listingAreaLabel: "Public area", listingLatitude: 9.11347, listingLongitude: 7.40723 };
  const options = { now: "2026-10-21T10:00:00.000Z" };
  const first = homesClientDistanceContext(base);
  const second = homesClientDistanceContext({ ...base, listingLatitude: 9.11947, listingLongitude: 7.41323 });
  assert.deepEqual(first, second);
  assert.equal(first.distanceBasis, "public_area");
  assert.deepEqual(homesStraightLineSummary(first), homesStraightLineSummary(second));
  assert.deepEqual(await homesDistanceComparison(first, stubRouting, options), await homesDistanceComparison(second, stubRouting, options));
  const amenity = async (context: typeof first) => homesNearbyAmenities({ tenantId: TENANT, matchId: "same-match", listingId: context.listingId, areaLabel: "Public area", listingLatitude: context.listingLatitude, listingLongitude: context.listingLongitude, distanceBasis: context.distanceBasis }, stubAmenities, options);
  assert.deepEqual(await amenity(first), await amenity(second));
  assert.notEqual(homesStraightLineSummary(homesClientDistanceContext(base, true)).distanceKm, homesStraightLineSummary(first).distanceKm);
});


test("MDP-CORR-03 fresh approved WebP and video prepare without a prior WhatsApp media request", { timeout: 120000 }, async () => {
  const db = openTestDatabase(); await runMigrations(db);
  const blobs = new Map<string, Buffer>();
  const mediaStorage: UploadStorage = {
    async get(key) { const data = blobs.get(key); if (!data) throw new Error("Missing QA media"); return data; },
    async put(key, input) { blobs.set(key, input.data); }, async remove(key) { blobs.delete(key); },
  };
  try {
    let draft = await seedListingDraft(db, LISTING_PHONE);
    const scope = { tenantId: TENANT, actorId: LISTING_PHONE, ownerParticipantId: draft.ownerParticipantId, listingId: draft.id, conversationIdentity: `homes-primary:${LISTING_PHONE}` };
    const ids: string[] = [];
    for (const file of [
      { data: readFileSync(new URL("../assets/seed/catalogue/category-10/product-02.webp", import.meta.url)), contentType: "image/webp", fileName: "fresh.webp", classification: "interior" as const },
      { data: readFileSync(new URL("../assets/lab/video-codec-fixture.mp4", import.meta.url)), contentType: "video/mp4", fileName: "fresh.mp4", classification: "walkthrough" as const },
    ]) {
      const added = await addHomesListingMedia(db, mediaStorage, { ...scope, expectedVersion: draft.version, classification: file.classification, provider: "mock", providerMediaId: file.fileName, providerMessageId: file.fileName, sourceEventId: file.fileName, traceId: file.fileName, file, now: "2026-08-03T10:04:00.000Z" });
      draft = { ...added.listing, ownerParticipantId: draft.ownerParticipantId }; ids.push(added.media.id);
    }
    draft = { ...await confirmFixtureRentalCosts(db, scope), ownerParticipantId: draft.ownerParticipantId };
    const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: draft.version, sourceEventId: "media-review", traceId: "media-review", expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
    await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: "media-publish", traceId: "media-publish", now: "2026-08-03T10:06:00.000Z" });
    const search = await seedSearch(db, SEEKER_PHONE); const match = await createMatch(db, draft.id, search.id);
    await db.execute("UPDATE homes_listings SET expires_at = $1, matched_media_permission = TRUE, matched_video_permission = TRUE WHERE id = $2", ["2030-01-01T00:00:00.000Z", draft.id]);
    await db.execute("UPDATE homes_search_subscriptions SET expires_at = $1 WHERE id = $2", ["2030-01-01T00:00:00.000Z", search.id]);
    assert.equal((await db.query("SELECT id FROM homes_media_chapters")).length, 0);
    assert.equal((await db.query("SELECT media_id FROM homes_media_images")).length, 0);
    const secret = "maps-media-test-only-signing-key";
    const env = readEnv({ APP_ENV: "test", APP_URL: "http://127.0.0.1:9093", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL, AUTH_SESSION_SECRET: secret });
    const renter = { tenantId: TENANT, participantId: search.participantId };
    for (const id of ids) {
      const prepared = await homesPrepareApartmentMedia(db, renter, match.id, id, env, mediaStorage);
      assert.ok(prepared.length > 0); assert.ok(prepared.every((item) => item.signedUrl));
      for (const item of prepared) assert.ok(await homesNativeMediaAllowed(db, new URL(item.signedUrl!), secret));
    }
    assert.equal((await db.query("SELECT media_id FROM homes_media_images")).length, 1);
    assert.ok((await db.query("SELECT id FROM homes_media_chapters")).length > 0);
    await db.execute("UPDATE homes_listings SET matched_video_permission = FALSE WHERE id = $1", [draft.id]);
    await assert.rejects(() => homesPrepareApartmentMedia(db, renter, match.id, ids[1]!, env, mediaStorage), /not available/);
  } finally { await db.close(); }
});


/** Pictures with a red, green, blue and white corner (top left, top right, bottom left, bottom right). */
function cornerPhoto(directory: string, name: string, width: number, height: number, pixels: string): Buffer {
  const path = join(directory, name), w = width / 2, h = height / 2;
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", `color=c=red:s=${width}x${height},format=rgb24,drawbox=x=${w}:y=0:w=${w}:h=${h}:c=lime:t=fill,drawbox=x=0:y=${h}:w=${w}:h=${h}:c=blue:t=fill,drawbox=x=${w}:y=${h}:w=${w}:h=${h}:c=white:t=fill,noise=alls=12:allf=u`, "-frames:v", "1", "-pix_fmt", pixels, "-q:v", "2", "-y", path]);
  return readFileSync(path);
}

/** Size and the corner colours in reading order, for example "RGBW". */
function look(directory: string, data: Buffer): { width: number; height: number; corners: string } {
  const path = join(directory, "look.img"); writeFileSync(path, data);
  const [width, height] = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", path]).toString().trim().split(",").map(Number);
  const raw = execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-noautorotate", "-i", path, "-vf", "format=gbrp,scale=2:2:flags=area", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
  const corners = [0, 3, 6, 9].map((at) => { const [r, g, b] = [raw[at]! > 128, raw[at + 1]! > 128, raw[at + 2]! > 128]; return r && g && b ? "W" : r ? "R" : g ? "G" : b ? "B" : "?"; }).join("");
  return { width: width!, height: height!, corners };
}

function withOrientation(photo: Buffer, orientation: number): Buffer {
  const tiff = Buffer.alloc(26 + 24); tiff.write("MM"); tiff.writeUInt16BE(42, 2); tiff.writeUInt32BE(8, 4); tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10); tiff.writeUInt16BE(3, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt16BE(orientation, 18); tiff.write("PRIVATE_GPS_MARKER", 26);
  const exif = Buffer.concat([Buffer.from("Exif\0\0"), tiff]), header = Buffer.from([255, 225, 0, 0]); header.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([photo.subarray(0, 2), header, exif, photo.subarray(2)]);
}

/** A PNG keeps the same tag in its own chunk, before the pixels. The checksum is not read. */
function pngWithOrientation(photo: Buffer, orientation: number): Buffer {
  const tiff = Buffer.alloc(26); tiff.write("MM"); tiff.writeUInt16BE(42, 2); tiff.writeUInt32BE(8, 4); tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10); tiff.writeUInt16BE(3, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt16BE(orientation, 18);
  const start = Buffer.alloc(8); start.writeUInt32BE(tiff.length, 0); start.write("eXIf", 4);
  return Buffer.concat([photo.subarray(0, 33), start, tiff, Buffer.alloc(4), photo.subarray(33)]);
}

/** Counts media processes and can break only the step that makes a copy. */
function watchMediaTools(directory: string) {
  const log = join(directory, "calls.log"), mode = join(directory, "mode"), previous = process.env.PATH;
  writeFileSync(log, ""); writeFileSync(mode, "work");
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const real = execFileSync("/bin/sh", ["-c", `command -v ${tool}`]).toString().trim();
    writeFileSync(join(directory, tool), `#!/bin/sh\necho ${tool} >> "${log}"\ncase "$*" in *force_original_aspect_ratio*) case "$(cat "${mode}")" in fail) exit 1;; hang) exec sleep 60;; esac;; esac\nexec "${real}" "$@"\n`);
    chmodSync(join(directory, tool), 0o755);
  }
  process.env.PATH = `${directory}:${previous}`;
  return {
    calls: () => { const count = readFileSync(log, "utf8").split("\n").length - 1; writeFileSync(log, ""); return count; },
    set: (value: "work" | "fail" | "hang") => writeFileSync(mode, value),
    restore: () => { process.env.PATH = previous; },
  };
}

async function photoFixture(db: AppDatabase, person: string, files: { name: string; type: "image/jpeg" | "image/png"; data: Buffer }[]) {
  const blobs = new Map<string, Buffer>();
  const mediaStorage: UploadStorage = {
    async get(key) { const data = blobs.get(key); if (!data) throw new Error("Missing photo"); return data; },
    async put(key, input) { blobs.set(key, input.data); }, async remove(key) { blobs.delete(key); },
  };
  const lister = `+23480000093${person}`;
  let draft = await seedListingDraft(db, lister);
  const scope = { tenantId: TENANT, actorId: lister, ownerParticipantId: draft.ownerParticipantId, listingId: draft.id, conversationIdentity: `homes-primary:${lister}` };
  const ids: Record<string, string> = {};
  for (const [index, file] of files.entries()) {
    const added = await addHomesListingMedia(db, mediaStorage, { ...scope, expectedVersion: draft.version, classification: index ? "interior" : "exterior", provider: "mock", providerMediaId: `${person}-${file.name}`, providerMessageId: file.name, sourceEventId: file.name, traceId: file.name, file: { data: file.data, contentType: file.type, fileName: file.name }, now: "2026-08-03T10:04:00.000Z" });
    draft = { ...added.listing, ownerParticipantId: draft.ownerParticipantId }; ids[file.name] = added.media.id;
  }
  draft = { ...await confirmFixtureRentalCosts(db, scope), ownerParticipantId: draft.ownerParticipantId };
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: draft.version, sourceEventId: "media-review", traceId: "media-review", expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
  await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: "media-publish", traceId: "media-publish", now: "2026-08-03T10:06:00.000Z" });
  const search = await seedSearch(db, `+23480000094${person}`); const match = await createMatch(db, draft.id, search.id);
  await db.execute("UPDATE homes_listings SET expires_at = $1, matched_media_permission = TRUE WHERE id = $2", ["2030-01-01T00:00:00.000Z", draft.id]);
  await db.execute("UPDATE homes_search_subscriptions SET expires_at = $1 WHERE id = $2", ["2030-01-01T00:00:00.000Z", search.id]);
  const env = { ...readEnv({ APP_ENV: "test", APP_URL: "http://127.0.0.1:9093", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL, AUTH_SESSION_SECRET: "maps-media-test-only-signing-key" }), HOMES_ENABLED: true };
  const prepare = async (name: string, from = mediaStorage) => new URL((await homesPrepareApartmentMedia(db, { tenantId: TENANT, participantId: search.participantId }, match.id, ids[name]!, env, from))[0]!.signedUrl!);
  const open = async (url: URL) => { const response = await homesNativeMediaResponse(db, env, url, mediaStorage); return { ...response, body: response.body as Buffer }; };
  const media = async (name: string) => (await db.queryOne<{ id: string; tenant_id: string; storage_key: string; content_type: string; byte_size: number; content_sha256: string }>("SELECT id, tenant_id, storage_key, content_type, byte_size, content_sha256 FROM homes_listing_media WHERE id = $1", [ids[name]!]))!;
  const copies = async () => await db.query<{ media_id: string; storage_key: string }>("SELECT media_id, storage_key FROM homes_media_images WHERE media_id = ANY($1::text[])", [Object.values(ids)]);
  const copyKeys = () => [...blobs.keys()].filter((key) => key.includes("/native/"));
  return { blobs, mediaStorage, scope, ids, listingId: draft.id, prepare, open, media, copies, copyKeys };
}

test("Renter photos: copies for JPEG and PNG", { timeout: 240_000 }, async (t) => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    await t.test("large JPEG and PNG are sent as one upright 1600 px copy, checked once; others stay as they are", async () => {
      const directory = mkdtempSync(join(tmpdir(), "neo-photo-copies-"));
      let tools: ReturnType<typeof watchMediaTools> | undefined;
      try {
        const large = cornerPhoto(directory, "large.jpg", 2400, 1800, "yuvj420p"), small = cornerPhoto(directory, "small.jpg", 1600, 1200, "yuvj420p");
        execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-i", join(directory, "large.jpg"), "-vf", "scale=1700:1275", "-q:v", "31", "-y", join(directory, "squeezed.jpg")]);
        const squeezed = readFileSync(join(directory, "squeezed.jpg"));
        const files = [
          { name: "squeezed.jpg", type: "image/jpeg" as const, data: squeezed },
          { name: "large.jpg", type: "image/jpeg" as const, data: withOrientation(large, 1) },
          { name: "large.png", type: "image/png" as const, data: cornerPhoto(directory, "large.png", 1800, 1000, "rgb24") },
          { name: "small.jpg", type: "image/jpeg" as const, data: withOrientation(small, 1) },
          { name: "clear.png", type: "image/png" as const, data: cornerPhoto(directory, "clear.png", 1800, 200, "rgba") },
        ];
        const f = await photoFixture(db, "10", files);
        tools = watchMediaTools(directory);
        for (const [name, width, height] of [["large.jpg", 1600, 1200], ["large.png", 1600, 889]] as const) {
          const original = files.find((file) => file.name === name)!.data;
          const url = await f.prepare(name); assert.equal(tools.calls(), 4, "probe and convert, then check the copy");
          const first = await f.open(url);
          assert.equal(first.status, 200); assert.equal(first.contentType, "image/jpeg");
          assert.equal(first.headers?.["Cache-Control"], "private, no-store");
          assert.ok(first.body.length < original.length);
          assert.equal(first.body.includes(Buffer.from("PRIVATE_GPS_MARKER")), false); assert.equal(first.body.includes(Buffer.from("Exif")), false);
          assert.deepEqual(look(directory, first.body), { width, height, corners: "RGBW" }); tools.calls();
          assert.ok((await f.open(await f.prepare(name))).body.equals(first.body));
          assert.equal(tools.calls(), 0, "a checked copy is not decoded again");
          const staff = await preparedPhoto(db, f.mediaStorage, await f.media(name));
          assert.equal(staff.storageKey, (await f.media(name)).storage_key, "inspectors and staff keep the original");
          tools.calls();
        }
        for (const name of ["small.jpg", "clear.png"]) {
          const served = await f.open(await f.prepare(name));
          assert.equal(tools.calls(), 2, "the same two checks as before");
          assert.equal(served.contentType, files.find((file) => file.name === name)!.type);
          assert.ok(served.body.equals(safePhoto(files.find((file) => file.name === name)!.data, served.contentType)), "the same bytes, not encoded again");
          assert.deepEqual(look(directory, served.body).corners, "RGBW"); tools.calls();
          assert.ok((await f.open(await f.prepare(name))).body.equals(served.body));
          assert.equal(tools.calls(), 0, "the same verified original was already probed and decoded");
          const media = await f.media(name);
          const changed = Buffer.from(f.blobs.get(media.storage_key)!);
          changed[100] ^= 1;
          await assert.rejects(f.prepare(name, { ...f.mediaStorage, async get() { return changed; } }), /Photo bytes changed/);
          await preparedPhoto(db, f.mediaStorage, media);
          assert.equal(tools.calls(), 2, "staff still validate the original independently");
        }
        for (const processes of [4, 2, 0]) {
          const served = await f.open(await f.prepare("squeezed.jpg"));
          assert.equal(tools.calls(), processes, "discarding a copy does not validate the original");
          assert.ok(served.body.equals(safePhoto(squeezed, "image/jpeg")));
        }
        assert.equal((await f.copies()).length, 2);
      } finally { tools?.restore(); rmSync(directory, { recursive: true, force: true }); }
    });

    await t.test("every EXIF orientation comes out the right way up", async () => {
      const directory = mkdtempSync(join(tmpdir(), "neo-photo-turns-"));
      try {
        const stored = cornerPhoto(directory, "stored.jpg", 1200, 900, "yuvj420p");
        // How a viewer must show stored corners R G / B W for each tag, from the EXIF definition of row 0 and column 0.
        const upright: Record<number, string> = { 2: "GRWB", 3: "WBGR", 4: "BWRG", 5: "RBGW", 6: "BRWG", 7: "WGBR", 8: "GWRB" };
        const f = await photoFixture(db, "20", Object.keys(upright).map((tag) => ({ name: `turn-${tag}.jpg`, type: "image/jpeg" as const, data: withOrientation(stored, Number(tag)) })));
        for (const [tag, corners] of Object.entries(upright)) {
          const served = await f.open(await f.prepare(`turn-${tag}.jpg`));
          const turned = Number(tag) >= 5;
          assert.deepEqual(look(directory, served.body), { width: turned ? 900 : 1200, height: turned ? 1200 : 900, corners }, `orientation ${tag}`);
        }
        const png = await photoFixture(db, "21", [{ name: "turn.png", type: "image/png", data: pngWithOrientation(cornerPhoto(directory, "turn.png", 1200, 900, "rgb24"), 6) }]);
        assert.deepEqual(look(directory, (await png.open(await png.prepare("turn.png"))).body), { width: 900, height: 1200, corners: upright[6] }, "a PNG is turned too");
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });

    await t.test("a copy that cannot be made or read falls back to the original, and two first views store one copy", async (part) => {
      const directory = mkdtempSync(join(tmpdir(), "neo-photo-faults-"));
      let tools: ReturnType<typeof watchMediaTools> | undefined;
      try {
        const large = cornerPhoto(directory, "large.jpg", 2400, 1800, "yuvj420p");
        const f = await photoFixture(db, "30", [{ name: "large.jpg", type: "image/jpeg", data: large }]);
        tools = watchMediaTools(directory);
        const original = async (from = f.mediaStorage) => {
          const served = await f.open(await f.prepare("large.jpg", from));
          assert.equal(served.status, 200); assert.equal(look(directory, served.body).width, 2400);
          assert.equal((await f.copies()).length, 0);
        };
        part.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        const minutesLater = (minutes: number) => part.mock.timers.setTime(Date.now() + minutes * 60_000 + 1);
        tools.set("fail"); await original();
        minutesLater(10); tools.set("hang"); const started = performance.now(); await original(); assert.ok(performance.now() - started < 30_000, "a conversion that hangs for 60 seconds is stopped after 5");
        minutesLater(9); tools.calls(); await f.prepare("large.jpg"); assert.equal(tools.calls(), 2, "the next view only checks the original, as before copies existed");
        minutesLater(1); tools.set("work");
        let removals = 0, tries = 0;
        const full: UploadStorage = { ...f.mediaStorage, async put() { tries += 1; throw new Error("Storage is full"); }, async remove() { removals += 1; await new Promise(() => undefined); } };
        await original(full); await original(full); assert.equal(tries, 1, "after storage trouble no copy is tried for a minute");
        minutesLater(1); await original(full); assert.equal(tries, 2, "and then it is tried again");
        assert.equal(removals, 0, "a viewer never waits for files to be removed");
        const cleanUp = async () => await drainHomesMediaCleanup(db, f.mediaStorage, 20, 0);
        const registered = async () => Boolean(await db.queryOne("SELECT storage_key FROM homes_media_cleanup WHERE storage_key = $1", [f.copyKeys()[0]!]));
        // The answer is lost, but the file is there.
        minutesLater(1); await original({ ...f.mediaStorage, async put(key, input) { await f.mediaStorage.put(key, input); throw new Error("Connection lost"); } });
        await cleanUp(); assert.equal(f.copyKeys().length, 1); assert.ok(await registered(), "a failed write may still land, so its file stays registered");
        minutesLater(61); await cleanUp(); assert.deepEqual(f.copyKeys(), [], "and is removed within the hour");
        let land: () => Promise<void> = async () => undefined, end: () => void = () => undefined;
        await original({ ...f.mediaStorage, put: (key, input) => new Promise<void>((resolve) => { land = () => f.mediaStorage.put(key, input); end = resolve; }) });
        await cleanUp(); await land(); assert.equal(f.copyKeys().length, 1, "the write landed after a cleanup that came too early");
        await cleanUp(); assert.ok(await registered(), "the file is still registered, also if this process stops now");
        end(); for (let round = 0; round < 50 && f.copyKeys().length; round += 1) { await new Promise((resolve) => setTimeout(resolve, 100)); await cleanUp(); }
        assert.deepEqual(f.copyKeys(), [], "and it is removed soon after the write ends");
        minutesLater(1);
        await Promise.all([f.prepare("large.jpg"), f.prepare("large.jpg")]);
        const [copy, ...others] = await f.copies(); assert.ok(copy); assert.equal(others.length, 0);
        await cleanUp(); assert.deepEqual(f.copyKeys(), [copy.storage_key], "the losing copy is removed by the cleanup job");
        const url = await f.prepare("large.jpg");
        assert.equal(look(directory, (await f.open(url)).body).width, 1600);
        f.blobs.set(copy.storage_key, cornerPhoto(directory, "other.jpg", 1600, 1200, "yuvj420p"));
        assert.equal(look(directory, (await f.open(url)).body).width, 2400, "another valid photo in its place is not served");
        await db.execute("DELETE FROM homes_media_images WHERE media_id = $1", [f.ids["large.jpg"]!]); f.blobs.delete(copy.storage_key);
        let writes = 0;
        const rush = await Promise.all(Array.from({ length: 8 }, () => f.prepare("large.jpg", { ...f.mediaStorage, async put(key, input) { writes += 1; await new Promise((resolve) => setTimeout(resolve, 1_500)); await f.mediaStorage.put(key, input); } })));
        assert.equal(rush.length, 8); assert.ok(writes >= 1 && writes <= 3, `${writes} of 8 viewers made a copy`);
        const [winner, ...rest] = await f.copies(); assert.ok(winner); assert.equal(rest.length, 0);
        // Losers that finish together can skip each other's rows, so a file may wait for the worker, but never unregistered.
        for (const key of f.copyKeys()) if (key !== winner.storage_key) assert.ok(await db.queryOne("SELECT storage_key FROM homes_media_cleanup WHERE storage_key = $1", [key]), "a losing copy waits for the cleanup job");
        await drainHomesMediaCleanup(db, f.mediaStorage, 20, 0);
        const kept = winner.storage_key; assert.deepEqual(f.copyKeys(), [kept], "and the job removes it");
        f.blobs.set(kept, Buffer.from("damaged"));
        assert.equal(look(directory, (await f.open(url)).body).width, 2400, "an open link shows the original meanwhile");
        assert.equal(look(directory, (await f.open(await f.prepare("large.jpg"))).body).width, 1600);
        await cleanUp(); assert.equal(f.copyKeys().length, 1); assert.notEqual(f.copyKeys()[0], kept);
        const damaged = large.subarray(0, large.length / 2);
        f.blobs.set((await f.media("large.jpg")).storage_key, damaged);
        await assert.rejects(() => f.prepare("large.jpg"), /bytes changed/, "a changed original is refused even when a copy exists");
      } finally { tools?.restore(); rmSync(directory, { recursive: true, force: true }); }
    });

    await t.test("withdrawing, hiding, moderation and erasure block the copy, and erasure removes it", async () => {
      const directory = mkdtempSync(join(tmpdir(), "neo-photo-privacy-"));
      try {
        const f = await photoFixture(db, "40", [{ name: "large.jpg", type: "image/jpeg", data: cornerPhoto(directory, "large.jpg", 2400, 1800, "yuvj420p") }]);
        const url = await f.prepare("large.jpg"); assert.equal((await f.open(url)).status, 200);
        const refused = async (reason: string) => {
          const response = await f.open(url); assert.equal(response.status, 404, reason);
          assert.equal(response.headers?.["Cache-Control"], "private, no-store");
          await assert.rejects(() => f.prepare("large.jpg"), Error, reason);
        };
        await db.execute("UPDATE homes_listings SET matched_media_permission = FALSE WHERE id = $1", [f.listingId]); await refused("photo permission withdrawn");
        await db.execute("UPDATE homes_listings SET matched_media_permission = TRUE WHERE id = $1", [f.listingId]); assert.equal((await f.open(url)).status, 200);
        const [copy] = await f.copies();
        for (const status of ["removed", "rejected"]) {
          await db.execute("UPDATE homes_listing_media SET status = $1 WHERE id = $2", [status, f.ids["large.jpg"]!]); await refused(`photo ${status}`);
          await db.execute("UPDATE homes_listing_media SET status = 'approved' WHERE id = $1", [f.ids["large.jpg"]!]);
        }
        const before = await db.queryOne<{ status: string }>("SELECT status FROM homes_listings WHERE id = $1", [f.listingId]);
        for (const [end, name] of [[withdrawHomesListing, "listing withdrawn"], [rejectHomesListing, "listing rejected by staff"]] as const) {
          await end(db, { ...f.scope, sourceEventId: name, traceId: name }); await refused(name);
          await db.execute("UPDATE homes_listings SET status = $1 WHERE id = $2", [before!.status, f.listingId]);
        }
        // Erase the lister while another first view is storing its copy.
        await db.execute("DELETE FROM homes_media_images WHERE media_id = $1", [f.ids["large.jpg"]!]); f.blobs.delete(copy!.storage_key);
        let entered: () => void = () => undefined, release: () => void = () => undefined;
        const writing = new Promise<void>((resolve) => { entered = resolve; }), hold = new Promise<void>((resolve) => { release = resolve; });
        const pending = preparedPhoto(db, { ...f.mediaStorage, async put(key, file) { entered(); await hold; await f.mediaStorage.put(key, file); } }, await f.media("large.jpg"), true);
        await writing;
        await deleteHomesParticipantData(db, { tenantId: TENANT, participantId: f.scope.ownerParticipantId, actorId: f.scope.actorId, sourceEventId: "erase", traceId: "erase", authority: await homesErasureAuthority(db, TENANT, f.scope.ownerParticipantId) });
        release(); await pending;
        await drainHomesMediaCleanup(db, f.mediaStorage, 20, 0);
        assert.equal((await f.copies()).length, 0); assert.deepEqual(f.copyKeys(), []); await refused("lister erased");
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });
  } finally { await db.close(); }
});


test("PN-R01 contact and exact-location switches are independent, owner/staff unchanged, cross-tenant denied", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const listing = await seedListing(db, LISTING_PHONE); const search = await seedSearch(db, SEEKER_PHONE);
    const match = await createMatch(db, listing.id, search.id);
    const viewer = { tenantId: TENANT, participantId: search.participantId };
    const denied = { visible: false, canonicalPhone: null, basis: "not_authorized" };
    assert.deepEqual((await homesListingDisclosure(db, viewer, listing.id)).contact, denied);
    await db.execute("UPDATE homes_matches SET status = 'introduced' WHERE id = $1", [match.id]);
    await db.execute(`INSERT INTO homes_interests (id, tenant_id, match_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, status, review_digest, expressed_at, created_at, updated_at)
      VALUES ('qa-interest', $1, $2, $3, $4, $5, $6, $7, 'expressed', 'qa-digest', $8, $8, $8)`, [TENANT, match.id, listing.id, listing.version, search.id, search.version, search.participantId, "2026-10-21T12:00:00.000Z"]);
    await db.execute(`INSERT INTO homes_introductions (id, tenant_id, match_id, interest_id, listing_id, subscription_id, seeker_participant_id, lister_participant_id, status, introduction_digest, introduced_at, created_at)
      VALUES ('qa-intro', $1, $2, 'qa-interest', $3, $4, $5, $6, 'introduced', 'qa-digest', $7, $7)`, [TENANT, match.id, listing.id, search.id, search.participantId, listing.ownerParticipantId, "2026-10-21T12:00:00.000Z"]);
    // Test fixture for the privacy lane's published 097 table contract.
    await db.execute("CREATE TABLE IF NOT EXISTS homes_mobile_privacy_settings (tenant_id TEXT NOT NULL, participant_id TEXT NOT NULL, exact_location_visible BOOLEAN NOT NULL DEFAULT FALSE, contact_visible_after_introduction BOOLEAN NOT NULL DEFAULT TRUE, updated_at TEXT NOT NULL, PRIMARY KEY (tenant_id, participant_id))");
    const defaults = await homesListingDisclosure(db, viewer, listing.id, match.id);
    assert.equal(defaults.contact.canonicalPhone, LISTING_PHONE); assert.equal(defaults.exactLocationVisible, false);
    await db.execute("INSERT INTO homes_mobile_privacy_settings (tenant_id, participant_id, exact_location_visible, contact_visible_after_introduction, updated_at) VALUES ($1,$2,TRUE,FALSE,$3)", [TENANT, listing.ownerParticipantId, "2026-10-21T12:00:00.000Z"]);
    const hiddenContact = await homesListingDisclosure(db, viewer, listing.id, match.id);
    assert.deepEqual(hiddenContact.contact, denied); assert.equal(hiddenContact.exactLocationVisible, true);
    await db.execute("UPDATE homes_mobile_privacy_settings SET exact_location_visible=FALSE, contact_visible_after_introduction=TRUE WHERE tenant_id=$1 AND participant_id=$2", [TENANT, listing.ownerParticipantId]);
    const hiddenLocation = await homesListingDisclosure(db, viewer, listing.id, match.id);
    assert.equal(hiddenLocation.contact.visible, true); assert.equal(hiddenLocation.exactLocationVisible, false);
    await db.execute("UPDATE homes_mobile_privacy_settings SET contact_visible_after_introduction=FALSE WHERE tenant_id=$1 AND participant_id=$2", [TENANT, listing.ownerParticipantId]);
    assert.deepEqual((await homesListingDisclosure(db, { ...viewer, participantId: "stranger" }, listing.id)).contact, denied);
    for (const ownerOrStaff of [{ tenantId: TENANT, participantId: listing.ownerParticipantId }, { ...viewer, authorizedStaff: true }]) {
      const result = await homesListingDisclosure(db, ownerOrStaff, listing.id); assert.equal(result.contact.visible, true); assert.equal(result.exactLocationVisible, true);
    }
    assert.deepEqual((await homesListingDisclosure(db, { ...viewer, tenantId: "other-tenant", authorizedStaff: true }, listing.id)).contact, denied);
  } finally { await db.close(); }
});
